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
| build/linux.wasm | 5d1632da2312c22444fb5fbe89732644b32c0901f533fae86d29dec9513d9dea |
| build/Image | 85380f3ecbb72f6c0b66df5aba5083a1dfbc974a24ef82ea5633b1bb4b8fb509 |

## How it runs

`machine.c` supplies memory, a timer, serial I/O and two network devices to
the mini-rv32ima RISC-V CPU. EVX boots the Wasm module with 32 MiB of emulated
RAM. The only imported function is `evx.call`. The signed dependencies, read
in order with `program.read`, contain the kernel and its initramfs. The guest
starts Linux in machine mode with a device tree and boots a BusyBox shell on
`/dev/ttyS0`. The shell runs as root inside the emulated machine. The guest
has no MMU and no host filesystem mounts.

`terminal.io` carries serial bytes. The clock advances in simulated time, so
the guest's clock can drift. Idle waits yield to the EVX broker. Stop the
session with `poweroff` or the Xite's stop control. Temporary sessions
discard their files. The storage device saves a bounded archive of `/root`
for approved persistent sessions. A guest monitor saves periodically and
requests a clean poweroff when the user selects **Stop**.
For wide or narrow terminals, set the guest dimensions with
`stty rows 24 cols 80`, replacing the numbers as needed.

`ping.c` builds into a position-independent RV32 Linux program. It replaces
the BusyBox ping symlink with a bFLT executable. `ping [-c 1-4] HOST` makes
one request per echo through a store to virtual address 0x10001000.
The broker checks the network grant and handles the request. Redirecting
output, pipelines, exit codes and Ctrl+C use normal Linux mechanisms.

`net.c` builds a second bFLT utility. It requests one exchange via a
store to 0x10002000. `network.h` handles the EVX requests for TCP, UDP,
HTTP GET and EpixNet peer messages. The broker enforces the approved
destinations. The guest has no virtual Ethernet adapter. `net listen`
waits for one peer message and echoes its original bytes, while both
terminals display only printable ASCII. Run `net` for command syntax.

`smoke.mjs` starts the compiled module with a test broker. It exercises
boot, typeahead, Linux utilities, files, pipelines, interrupting a process,
TCP, UDP, HTTP, peer messages, ping, denial, invalid arguments and shutdown.
The script supplies test results and never contacts the named targets.

## Sources

The licenses and source references are in `licenses/SOURCES.txt`, or
`licenses/guest/SOURCES.txt` inside a packaged Xite. `image.py` describes
the full changes to the prebuilt initramfs and device tree. The kernel
and BusyBox code are unchanged. The pinned image is an older demonstration
build. Keep it inside EVX and use disposable data.
