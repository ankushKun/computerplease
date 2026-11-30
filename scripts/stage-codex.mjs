// Offline installer for Wrangler's local SQLite-backed guest. Run with Node 24
// and --experimental-transform-types to import the Worker's TypeScript driver.
import { createHash } from "node:crypto";
import { closeSync, createReadStream, fstatSync, openSync, readFileSync, readSync, realpathSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { BaseDisk, createKernel } from "unkernel/node";
import { DataDisk } from "../src/data-disk.ts";

const codexHash = "28c24ad7fb3bf29c95cd66a12e72d2219f06170efefae8b02002ceb50e2866b9";
const bwrapHash = "f5065eb8b9ddd9c89cac0ce79ed1aafab5841c7d9c3e73674c94724d6bf8f7c0";
const [database, binary, bwrapFile] = process.argv.slice(2);
if (!database || !binary || !bwrapFile) throw new Error("Usage: stage-codex.mjs <stopped local VM.sqlite> <codex ELF> <bwrap ELF>");
const path = realpathSync(database);
const holders = spawnSync("lsof", ["-t", path], { encoding: "utf8" });
if (holders.error) throw holders.error;
if (holders.status !== 1 || holders.stdout.trim() || holders.stderr.trim()) {
	throw new Error("Stop processes using this local VM database before staging Codex.");
}
const sha = createHash("sha256");
for await (const chunk of createReadStream(binary)) sha.update(chunk);
if (sha.digest("hex") !== codexHash) throw new Error("Unexpected Codex binary SHA-256");
const bwrap = readFileSync(bwrapFile);
if (createHash("sha256").update(bwrap).digest("hex") !== bwrapHash) throw new Error("Unexpected bubblewrap binary SHA-256");

const fd = openSync(binary, "r");
const length = fstatSync(fd).size;
const payload = new BaseDisk({
	size: Math.ceil(length / 4096) * 4096,
	read(offset, count) {
		const bytes = new Uint8Array(count);
		const available = Math.min(count, length - offset);
		for (let pos = 0; pos < available;) {
			const n = readSync(fd, bytes, pos, available - pos, offset + pos);
			if (!n) throw new Error("Unexpected end of release binary");
			pos += n;
		}
		return bytes;
	},
});

// Use the same block driver as the Worker. SQLite commits the installation
// only after the guest has verified the ELF, renamed it and flushed ext4.
const db = new DatabaseSync(path);
const statements = new Map();
const storage = {
	sql: {
		exec(query, ...args) {
			let stmt = statements.get(query);
			if (!stmt) {
				stmt = db.prepare(query);
				statements.set(query, stmt);
			}
			const rows = stmt.all(...args);
			return { toArray: () => rows, [Symbol.iterator]: () => rows.values() };
		},
	},
	transactionSync(fn) {
		db.exec("SAVEPOINT guest_io");
		try {
			const result = fn();
			db.exec("RELEASE guest_io");
			return result;
		} catch (error) {
			db.exec("ROLLBACK TO guest_io; RELEASE guest_io");
			throw error;
		}
	},
	// The outer transaction owns durability for this offline operation.
	async sync() {},
};

let vm;
try {
	db.exec("BEGIN IMMEDIATE");
	if (db.prepare("SELECT version FROM disk_meta WHERE id=1").get()?.version !== 1) {
		throw new Error("Expected an initialized v1 unkernel guest disk");
	}
	const kernel = await WebAssembly.compile(readFileSync(new URL(import.meta.resolve("unkernel/unkernel.wasm"))));
	const disk = await DataDisk.open(storage, kernel);
	vm = await createKernel({
		kernel,
		distro: fileURLToPath(new URL("../../alpine-ssh.erofs", import.meta.url)),
		disks: [disk, payload],
		memoryMiB: 128,
	});
	const result = await vm.exec("sh", ["-ec", `
		grep -qx 'upper=data' /run/kw-base
		test "$(blockdev --getsize64 /dev/wdc)" = ${payload.size}
		stage=$(mktemp -d /usr/bin/.codex-install-XXXXXX)
		trap 'rm -rf "$stage"' EXIT
		cat > "$stage/bwrap"
		head -c ${length} /dev/wdc > "$stage/codex"
		cd "$stage"
		echo "${codexHash}  codex" | sha256sum -c -
		echo "${bwrapHash}  bwrap" | sha256sum -c -
		chmod 0755 codex bwrap
		mkdir -p /usr/bin/codex-resources
		mv -f bwrap /usr/bin/codex-resources/bwrap
		mv -f codex /usr/bin/codex
		cd /
		rmdir "$stage"
		trap - EXIT
		sync
		wc -c /usr/bin/codex
	`], { user: "root", input: bwrap, signal: AbortSignal.timeout(300000) });
	if (result.exitCode !== 0) throw new Error(result.stderr || "Guest staging failed");
	await vm.stop();
	vm = undefined;
	db.exec("COMMIT");
	process.stdout.write(result.stdout);
} finally {
	try {
		if (vm) await vm.stop();
	} finally {
		db.close(); // rolls back an uncommitted transaction
		closeSync(fd);
	}
}
