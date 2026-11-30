import { Buffer } from "node:buffer";
import { gunzipSync } from "node:zlib";
import { ioStats } from "./data-disk";
import { BaseDisk } from "unkernel/web";
import chunks from "../.local/build/program.json";

const chunkSize = 1024 * 1024;
const zero = new Uint8Array(chunkSize);
// Downloads in flight while a new tenant fills its cache. Each holds one
// gzipped chunk (~0.45 MB); the guest's 64 MiB is not allocated yet.
const parallel = 6;

/**
 * The read-only Codex volume: 304 gzipped 1 MiB chunks (133 MB) in Static
 * Assets, cached in each tenant's SQLite before Linux starts. Every guest
 * read is then a synchronous local read.
 *
 * Keep it that way. Experiments that returned a Promise from read() for a
 * missing chunk (fetching it on demand, from the boot request or from a
 * session's read() RPC) left the guest stalled on a completed read in
 * workerd, intermittently at boot and reliably within a few seconds of
 * `codex --version`. Linux under unkernel also stops making progress once
 * the request that last woke it has finished, so I/O the kernel waits on
 * must not be owned by any request. See REPORT.md, "Boot time".
 *
 * prepare() downloads the missing chunks `parallel` at a time instead of one
 * by one. needed(), pump() and drive() keep the shape of the session pump
 * interface used by tenant.ts; this volume never needs pumping.
 */
export class ProgramVolume {
	readonly disk: BaseDisk;
	#sql: SqlStorage;
	#cached = new Set<string>();
	#memory = new Map<string, Uint8Array>();

	constructor(private storage: DurableObjectStorage, private assets: Fetcher) {
		const sql = this.#sql = storage.sql;
		sql.exec("CREATE TABLE IF NOT EXISTS program_blocks (digest TEXT PRIMARY KEY, gzip BLOB NOT NULL)");
		const wanted = new Set(chunks.filter((hash): hash is string => hash !== null));
		for (const { digest } of sql.exec<{digest: string}>("SELECT digest FROM program_blocks").toArray()) {
			if (wanted.has(digest)) this.#cached.add(digest);
			else sql.exec("DELETE FROM program_blocks WHERE digest=?", digest);
		}
		this.disk = new BaseDisk({
			size: chunks.length * chunkSize,
			read: (offset, length) => this.#copy(offset, length),
		});
	}

	/** Cache every missing chunk. Interrupted fills resume with what is left. */
	async prepare() {
		const queue = [...new Set(chunks.filter((d): d is string => !!d && !this.#cached.has(d)))];
		if (!queue.length) return 0;
		let next = 0;
		const worker = async () => {
			while (next < queue.length) await this.#fetch(queue[next++]);
		};
		await Promise.all(Array.from({ length: Math.min(parallel, queue.length) }, worker));
		await this.storage.sync();
		return queue.length;
	}

	needed(): Promise<void> { return new Promise(() => {}); }
	async pump() {}
	drive<T>(until: Promise<T>): Promise<T> { return until; }

	#local(index: number): Uint8Array {
		const digest = chunks[index];
		if (!digest) return zero;
		let data = this.#memory.get(digest);
		if (data) this.#memory.delete(digest);
		else {
			if (!this.#cached.has(digest)) throw new Error("Codex image block not cached");
			ioStats.gunzips++;
			data = gunzipSync(this.#sql.exec<{gzip: ArrayBuffer}>("SELECT gzip FROM program_blocks WHERE digest=?", digest).one().gzip);
			if (data.length !== chunkSize) throw new Error("Invalid Codex image block size");
			if (this.#memory.size >= 4) this.#memory.delete(this.#memory.keys().next().value!);
		}
		this.#memory.set(digest, data);
		return data;
	}

	#copy(offset: number, length: number) {
		const data = new Uint8Array(length);
		for (let pos = 0; pos < length;) {
			const at = offset + pos;
			const within = at % chunkSize;
			const n = Math.min(length - pos, chunkSize - within);
			data.set(this.#local(Math.floor(at / chunkSize)).subarray(within, within + n), pos);
			pos += n;
		}
		return data;
	}

	async #fetch(digest: string) {
		for (let attempt = 1; ; attempt++) {
			try {
				const response = await this.assets.fetch(`https://assets.internal/${digest}.bin`);
				if (!response.ok) throw new Error("Missing Codex image block");
				const bytes = await response.arrayBuffer();
				const hash = Buffer.from(await crypto.subtle.digest("SHA-256", bytes)).toString("hex");
				if (hash !== digest) throw new Error("Invalid Codex image block");
				this.#sql.exec("INSERT OR IGNORE INTO program_blocks VALUES (?,?)", digest, bytes);
				this.#cached.add(digest);
				return;
			} catch (error) {
				if (attempt >= 3) throw error;
			}
		}
	}
}
