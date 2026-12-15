# Linux guest

Run `make test` here with Python 3, GNU Make, Node.js, Clang and LLD.
The compiler needs both wasm32 and riscv32 targets. With a versioned LLVM
installation, put its bin directory first on PATH.

```sh
export PATH=/usr/lib/llvm-21/bin:$PATH
make test
```

The first build fetches the three pinned inputs in `image.py` over HTTPS
and checks their SHA-256 hashes. Later builds reuse them in `build/`.
`make clean` removes both the cache and the outputs. A clean rebuild with
Clang and LLD 21.1.8 produced these checksums.

| File | SHA-256 |
| --- | --- |
| build/linux.wasm | d8bcfd8ae2dd345d1f1d0ea89a80bc5d1e4333bb1c237f3453d0a8be65e26c00 |
| build/Image | fb4e9af7f105182bf8ef870a581b23eeed6875fb2ccfd14178e877f20d795177 |

## How it runs

`machine.c` supplies memory, a timer, serial I/O and a single echo device to
the mini-rv32ima RISC-V CPU. EVX boots the Wasm module with 32 MiB of emulated
RAM. The only imported function is `evx.call`. The signed dependencies, read
in order with `program.read`, contain the kernel and its initramfs. The guest
starts Linux in machine mode with a device tree and boots a BusyBox shell on
`/dev/ttyS0`. The shell runs as root inside the emulated machine. The guest
has no MMU, no persistent disk and no host filesystem mounts.

`terminal.io` carries serial bytes. The clock advances in simulated time, so
the guest's clock can drift. Idle waits yield to the EVX broker. Stop the
session with `poweroff` or the Xite's stop control. All changes are lost.
For wide or narrow terminals, set the guest dimensions with
`stty rows 24 cols 80`, replacing the numbers as needed.

`ping.c` builds into a position-independent RV32 Linux program. It replaces
the BusyBox ping symlink with a bFLT executable. `ping [-c 1-4] HOST` makes
one request per echo through a store to virtual address 0x10001000.
The broker checks the network grant and handles the request. Redirecting
output, pipelines, exit codes and Ctrl+C use normal Linux mechanisms.
The guest has no virtual Ethernet adapter. Other programs cannot open
connections through this device.

`smoke.mjs` starts the compiled module with a test broker. It exercises
boot, typeahead, Linux utilities, files, pipelines, interrupting a process,
ping success and denial, invalid arguments and shutdown. The script supplies
test echo results and never contacts the named targets.

## Sources

The licenses and source references are in `licenses/SOURCES.txt`, or
`licenses/guest/SOURCES.txt` inside a packaged Xite. `image.py` describes
the full changes to the prebuilt initramfs and device tree. The kernel
and BusyBox code are unchanged. The pinned image is an older demonstration
build. Keep it inside EVX and use disposable data.
