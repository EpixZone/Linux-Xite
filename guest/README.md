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
| build/linux.wasm | 399b359eb3126660c85a2717132c3be3eaaee5d8ee40a12757204cfa76ca67cf |
| build/Image | 2a4ff99abd53b8d36e5e5376995055f5a9e6314da5d8a7ca45610400818a3c96 |

## How it runs

`machine.c` supplies memory, a timer, serial I/O and two network devices to
the mini-rv32ima RISC-V CPU. The only imported function is `evx.call`.
The signed dependencies, read in order with `program.read`, contain the
kernel and its initramfs. The first reply can set `guest_ram_bytes` from
32 to 128 MiB in whole MiB. The default is 32 MiB. The module grows Wasm
memory to fit the selected RAM and updates the Linux device tree at boot.
Allow at least 1 MiB above the guest RAM for the Wasm stack and data.
Linux reserves part of the guest RAM for the kernel and its own data.
Check available memory with `cat /proc/meminfo`.

The guest starts Linux in machine mode and boots a BusyBox shell on
`/dev/ttyS0`. The shell runs as root inside the emulated machine. The guest
has no MMU and no host filesystem mounts.

`terminal.io` carries serial bytes. The clock advances in simulated time, so
the guest's clock can drift. Idle waits yield to the EVX broker. Stop the
session with `poweroff` or the Xite's stop control. Temporary sessions
discard their files. The storage device saves a bounded archive of `/root`
for approved persistent sessions. The archive includes file metadata and
chunk headers, so allow space for these when choosing the quota.
A guest monitor checks periodically for changes to file names, sizes, modes,
inodes and timestamps. It skips unchanged checkpoints to save EVX calls.
Selecting **Stop** requests a clean poweroff with a final full save.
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

`storage-smoke.mjs` tests the default boot configuration and verifies larger
guest RAM through `/proc/meminfo`. It also checks periodic saves and restores
a 3 MiB file from a 4 MiB mock storage device after a clean shutdown.

## Sources

The licenses and source references are in `licenses/SOURCES.txt`, or
`licenses/guest/SOURCES.txt` inside a packaged Xite. `image.py` describes
the full changes to the prebuilt initramfs and device tree. The kernel
and BusyBox code are unchanged. The pinned image is an older demonstration
build. Keep it inside EVX and use disposable data.
