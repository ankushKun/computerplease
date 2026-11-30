import { F_DISCARD, F_FLUSH, F_WRITE_ZEROES, FlushTracker, isZeroBlock, readKwsparse, type BlockDevice } from "unkernel/web";

const pageSize = 4096;

// Boot diagnostics, logged by tenant.ts.
export const ioStats = { reads: 0, writes: 0, flushes: 0, zeroes: 0, gunzips: 0 };

// kwblk passes scatter/gather views into Wasm memory. A view can start or end
// in the middle of a disk page, even if the overall I/O is page-aligned.
function forEachSlice(offset: number, views: Uint8Array[], visit: (page: number, start: number, slice: Uint8Array) => void) {
	for (const view of views) {
		let pos = 0;
		while (pos < view.length) {
			const start = offset % pageSize;
			const length = Math.min(pageSize - start, view.length - pos);
			visit(Math.floor(offset / pageSize), start, view.subarray(pos, pos + length));
			pos += length;
			offset += length;
		}
	}
}

const tenantBytes = 128 * 1024 * 1024;

async function readTenantSeed(seed: ArrayBuffer) {
	const stream = new Blob([seed]).stream().pipeThrough(new DecompressionStream("gzip"));
	const data = new Uint8Array(await new Response(stream).arrayBuffer());
	const stride = pageSize + 4;
	if (!data.length || data.length % stride) throw new Error("Invalid tenant disk seed");
	const indices: number[] = [];
	const view = new DataView(data.buffer);
	for (let offset = 0; offset < data.length; offset += stride) {
		const index = view.getUint32(offset);
		if (index >= tenantBytes / pageSize || index <= (indices.at(-1) ?? -1)) throw new Error("Invalid seed block");
		indices.push(index);
	}
	return { size: tenantBytes, indices, block: (i: number) => data.subarray(i * stride + 4, (i + 1) * stride) };
}

async function readKernelSeed(kernel: WebAssembly.Module) {
	const [section] = WebAssembly.Module.customSections(kernel, "unkernel.datadisk");
	if (!section) throw new Error("Kernel is missing the kwdata disk template");
	const template = await readKwsparse(section);
	if (template.blockSize !== pageSize) throw new Error("Unexpected kwdata template block size");
	return template;
}

/** Sparse ext4 device. SQLite owns the page index and Linux owns the file cache. */
export class DataDisk implements BlockDevice {
	readonly flags = F_FLUSH | F_DISCARD | F_WRITE_ZEROES;
	readonly blockSize = pageSize;
	readonly persistent = true;
	readonly #flushes = new FlushTracker();

	private constructor(private storage: DurableObjectStorage, readonly size: number) {}

	static async open(storage: DurableObjectStorage, kernel: WebAssembly.Module, tenantSeed?: ArrayBuffer) {
		const sql = storage.sql;
		sql.exec("CREATE TABLE IF NOT EXISTS disk_meta (id INTEGER PRIMARY KEY CHECK(id = 1), version INTEGER NOT NULL, size INTEGER NOT NULL)");
		const [meta] = sql.exec<{version: number; size: number}>("SELECT version, size FROM disk_meta WHERE id = 1").toArray();
		if (meta) {
			if (meta.version !== 1) throw new Error("Unsupported saved guest disk format " + meta.version);
			if (tenantSeed && meta.size !== tenantBytes) throw new Error("Unexpected tenant disk size");
			return new DataDisk(storage, meta.size);
		}

		const template = tenantSeed ? await readTenantSeed(tenantSeed) : await readKernelSeed(kernel);
		// Both the initial blocks and their format marker commit together. Future
		// kernel/template versions must open the existing disk without reseeding it.
		storage.transactionSync(() => {
			sql.exec("CREATE TABLE disk_pages (page INTEGER PRIMARY KEY, data BLOB NOT NULL CHECK(length(data) = 4096))");
			for (const [index, page] of template.indices.entries()) {
				sql.exec("INSERT INTO disk_pages (page, data) VALUES (?, ?)", page, template.block(index));
			}
			sql.exec("INSERT INTO disk_meta (id, version, size) VALUES (1, 1, ?)", template.size);
		});
		await storage.sync();
		return new DataDisk(storage, template.size);
	}

	#readPage(page: number) {
		const [row] = this.storage.sql.exec<{data: ArrayBuffer}>("SELECT data FROM disk_pages WHERE page = ?", page).toArray();
		return row ? new Uint8Array(row.data) : new Uint8Array(pageSize);
	}

	read(offset: number, views: Uint8Array[]) {
		ioStats.reads++;
		forEachSlice(offset, views, (page, start, slice) => {
			slice.set(this.#readPage(page).subarray(start, start + slice.length));
		});
	}

	#writeSlice(page: number, start: number, slice: Uint8Array) {
		let data = slice;
		if (slice.length !== pageSize) {
			data = this.#readPage(page);
			data.set(slice, start);
		}
		if (isZeroBlock(data)) {
			this.storage.sql.exec("DELETE FROM disk_pages WHERE page = ?", page);
		} else {
			this.storage.sql.exec("INSERT OR REPLACE INTO disk_pages (page, data) VALUES (?, ?)", page, data);
		}
	}

	write(offset: number, views: Uint8Array[]) {
		ioStats.writes++;
		if (offset < 0 || offset + views.reduce((n, view) => n + view.length, 0) > this.size) throw new RangeError("Write exceeds disk capacity");
		this.storage.transactionSync(() => {
			forEachSlice(offset, views, (page, start, slice) => this.#writeSlice(page, start, slice));
		});
	}

	writeZeroes(offset: number, length: number) {
		ioStats.zeroes++;
		// Linux sends discard and write-zeroes requests aligned to the device's
		// advertised logical block size. A single range delete also handles holes.
		if (offset % pageSize || length % pageSize) throw new RangeError("Unaligned kwdata zero range");
		this.storage.sql.exec("DELETE FROM disk_pages WHERE page >= ? AND page < ?", offset / pageSize, (offset + length) / pageSize);
	}

	discard(offset: number, length: number) {
		this.writeZeroes(offset, length);
	}

	get flushSeq() { return this.#flushes.flushSeq; }
	whenFlushed(after: number) { return this.#flushes.whenFlushed(after); }
	// Each write() above is already an ordered SQLite transaction, and the
	// Durable Object output gate holds every reply (SSH bytes included) until
	// those writes are durable. A crash can therefore lose only a suffix of
	// writes that nobody was told about, which is a valid ext4 crash state.
	// Awaiting storage.sync() per flush serialized a storage round trip on
	// every metadata update of the sync-mounted /data: about 90 on a new
	// tenant's first boot.
	async flush() {
		ioStats.flushes++;
		const seq = this.#flushes.begin();
		this.#flushes.done(seq);
	}
}
