# Swap-enabled unkernel

`unkernel-swap.wasm` is the unkernel 3b71fa5 UP kernel rebuilt with
`0001-wasm-kw_defconfig-enable-SWAP-ZSWAP-lz4-ZRAM-lz4-lzo.patch`
(CONFIG_SWAP, ZSWAP, ZSMALLOC, ZRAM, lz4/lzo). It is bundled with the
published 0.2.0-261127-3b71fa5 base initramfs, cmdline and data disk
template (raw cpio, as published). No SMP patch: this worker runs one CPU.

The wasm is a build artifact and is not in this repo (see
[Rebuild the swap-enabled kernel](../README.md#rebuild-the-swap-enabled-kernel)
in the project README). After you build it, place it at
`kernel/unkernel-swap.wasm`. The live kernel’s SHA-256 is
`b167136933ed722b190c41050d6a2a966e4dc8600682f3e3a73c10ed1b45ceed`.

Built on a Debian 13 box: clang/lld 22.1.8 (apt.llvm.org), Zig 0.16.0,
Node 24, `kernel/build.sh toolchain`, `binaryen`, `kernel`, then
`kernel/tools/bundle.mjs vmlinux32.wasm initrd.cpio --no-gzip --cmdline
"console=hvc0 rdinit=/init" --datadisk kwdata.kwsparse.gz`. About 6 min
for the kernel once the patched wasm-ld is built (~15 min).

Runtime config (env vars, see `memoryConfig()` in `src/tenant.ts`):
`SWAP_MODE=none|zram|sqlite|zswap`, `GUEST_MEMORY_MIB`, `SWAP_MIB`, `ZRAM_MIB`,
`ZSWAP_POOL_PERCENT`, `SWAP_CHUNK_PAGES`, `SWAP_ROW_CAP`.
