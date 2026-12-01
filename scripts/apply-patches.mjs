// Apply patches/*.patch to node_modules (idempotent). Runs from npm postinstall
// and before deploy; exits non-zero if a patch neither applies nor is applied.
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
const dir = new URL("../patches/", import.meta.url).pathname;
const root = new URL("../", import.meta.url).pathname;
const ok = args => { try { execFileSync("patch", args, { cwd: root, stdio: "pipe" }); return true; } catch { return false; } };
let failed = false;
for (const f of readdirSync(dir).filter(f => f.endsWith(".patch")).sort()) {
	const p = dir + f;
	if (ok(["-p1", "-R", "--dry-run", "-s", "-f", "-i", p])) { console.log(`patch ${f}: already applied`); continue; }
	if (ok(["-p1", "--dry-run", "-s", "-f", "-i", p]) && ok(["-p1", "-s", "-f", "--no-backup-if-mismatch", "-i", p])) { console.log(`patch ${f}: applied`); continue; }
	console.error(`patch ${f}: does not apply (package version changed?)`); failed = true;
}
process.exit(failed ? 1 : 0);
