# Linux.epix

Boot a disposable RISC-V Linux machine in an EpixNet Xite. The terminal
connects to the guest's serial port. Linux 6.1.14 runs BusyBox 1.36.0
with 32 MiB of guest RAM by default. The shell has root access inside this machine.

## Start from EpixNet

Linux.epix requires [EpixNet v0.7.3](https://github.com/EpixZone/EpixNet/releases/tag/v0.7.3)
or later. On older versions, an [upgrade prompt](docs/upgrade.png) shows
your installed version and disables boot. Reopen the Xite after upgrading.
If the node can't report a version, Linux.epix shows the requirement
below the boot button and lets you try starting the session.

1. Open the signed Linux.epix starter in Epix Browser. Once
   it connects, choose **Boot Linux**. EpixNet opens the
   [approval prompt](docs/approval.png) when it needs permission.
2. Review the resource limits and wildcard network access. At the bottom
   of the prompt, choose **Allow once** for a single boot or
   **Allow and remember** to remember your permissions.
3. **Booting Linux…** shows the elapsed time while the guest starts.
   You can choose **Stop** during startup.
4. Type `uname -sr` when the shell appears. Use `poweroff` to shut down.

After **Allow and remember**, clicking **Boot Linux** uses your saved grant
and limits. EpixNet asks again for an expanded permission or expired grant.
**Allow once** applies to a single boot. Refreshing the Xite reconnects to
a running shell within 30 seconds. If the browser has lost its reconnect
ticket, choose **Reconnect** and confirm in EpixNet. Use **Stop** to end
the session.

## Configure the next boot

Use the cog beside **Storage** while Linux is stopped. Choose 32 to 128 MiB
of Linux RAM, 1 to 180 seconds of CPU time, a runtime and a storage mode.
CPU time counts active work on one emulated core. **Advanced EVX limits**
also controls Wasm memory, worker memory, instruction fuel, host calls and
the timeout per call. Very low limits can stop Linux before it boots.
Custom settings require a desktop node that supports terminal resources.

Choose **Save settings** to keep these choices in this browser for this Xite
and identity. They apply at the next boot. **Use defaults** resets the form.
Choose **Save settings** to apply the reset. After **Allow and remember**,
reducing a value keeps its previously approved maximum. Restoring it within
that maximum needs no new approval. An increase beyond the maximum shows
the previous and requested values before you decide.

Choose **5 minutes** or **Infinite** under Runtime. Infinite removes the
session clock. EVX still enforces CPU, memory, fuel and broker budgets.
Choose **Temporary** for a fresh filesystem or **Persistent** to keep files
in `/root` on this node. The two selectors lock while Linux is running.
Persistent storage defaults to 2 MiB. Choose 1 to 4 MiB for the snapshot,
including archive metadata. Linux saves changes periodically and during a
clean shutdown. If the saved files exceed a smaller quota at boot, raise it
again to access the files. Put compatible standalone programs under
`/root/bin` and add that directory to your PATH if you want them to
survive a reboot.

To receive pings and peer messages at your own address, find Linux.epix
on the EpixNet dashboard. Open **Actions (⋯)** on its row and choose
**Clone**. Keep the node profile to retain the clone’s signing key. Boot
the clone using the same steps above.

Linux.epix accepts both 43-character legacy Xite addresses and 63-character
hybrid addresses. Use an EpixNet node with hybrid Xite support on both
ends when either peer has a 63-character address. Copy the entire address
for `ping` and `net send`.

See the [clone page](docs/clone.png) and [resource settings](docs/settings.png).

The steps above run inside EpixNet. The launcher below is optional and
uses a separate profile for local development.

## Build and run from source

Use a Linux desktop with EpixNet v0.7.3 or later. If building from source,
check that `epix-server --version` reports a compatible version.
Keep the EpixNet checkout next to this project. Use the matching
`epix-server` and `evx-worker` binaries from the same build.

You need the Rust toolchain for EpixNet, Node.js 20 or newer, npm,
Python 3.10+, Make, Clang and LLD with wasm32 and riscv32 targets.
See the [guest build notes](guest/README.md) for LLVM setup, pinned
inputs and source notices.

Run these commands from the Xite directory. If the server and worker
are already built, start at `npm ci`.

```sh
(
  cd ../EpixNet
  CARGO_PROFILE_DEV_DEBUG=0 cargo build --locked -p epix-server -p evx-worker \
    --no-default-features \
    --features epix-server/desktop,epix-server/evx,epix-server/inbound-seeding,epix-server/local-discovery
)
npm ci
npm run build -- --server ../EpixNet/target/debug/epix-server
./scripts/start.sh
```

Each build signs a fresh starter, imports it into an independent profile
and verifies it. The build discards its temporary signing key. To keep
the key, append `--data-dir /path/to/new-profile` to the build command.
Use a new private directory outside this project. The ZIP contains
only public files. Import that ZIP to get the guest files and terminal
assets when setting up the Xite on another node.

If you have a signed starter and matching binaries, skip the build and
pass its path to `./scripts/start.sh dist/ADDRESS.zip`. Without a path
the launcher selects the only signed starter in `dist/`. If there are
several, choose one explicitly.

The launcher uses a separate profile at `$XDG_DATA_HOME/linux-epix`
or `~/.local/share/linux-epix`. Keep this directory safe if you create
a clone. It holds your clone's signing key. Set `LINUX_EPIX_PROFILE`
for another profile or `LINUX_EPIX_PORT` to change the local UI port
from 42232. The node uses normal peer discovery and seeding settings.
Press Ctrl+C in the launcher window to shut down the node.

## Use the terminal

1. Open the printed URL on the same computer. Choose **Boot Linux**.
2. Review the terminal, wildcard destinations and session limits in the node's
   approval dialog. **Allow once** covers this session. **Allow and remember**
   saves permission for that publisher. **Deny** leaves Linux stopped.
3. Type the commands below at the prompt. Press Ctrl+C to interrupt
   a command. Use **Stop** or `poweroff` to finish.

```sh
uname -a
echo linux > /tmp/test
cat /tmp/test | tr a-z A-Z
ping -c 2 127.0.0.1
ping ::1
ping one.one.one.one
```

Use `poweroff` for a normal guest exit. **Stop** requests a clean shutdown
for persistent sessions and stops temporary sessions immediately. Both
leave saved approval available.

The Xite can read and send terminal text. Keep secrets out of the shell.
EVX does not store a transcript in run history. With Temporary storage,
files disappear on shutdown.
The default session lasts up to five minutes, with 60 CPU seconds, 64 MiB Wasm
memory, 512 MiB worker memory, 300 billion fuel units and 16,000 host
calls of up to five seconds each. An earlier resource limit can stop it.
Refresh can reconnect within about 30 seconds. A tab that stays disconnected
passes that deadline and the node shuts down its guest.

See the [approval prompt](docs/approval.png) and [running terminal](docs/terminal.png).

## Ping a clone

On another node, [clone Linux.epix from the dashboard](#start-from-epixnet),
boot the clone and approve network access. Leave the Xite serving and the guest
running. Open its **Network guide** and choose **Copy this Xite address**.
On the first node type `ping -c 2 ` followed by that address and press Enter.

The caller needs a route to the owner. EpixNet checks known peers and
can look for peers using Epix trackers and the DHT. Discovery can disclose
the target address to those services. The serving node signs a fresh
challenge with its clone key. The guest only receives the elapsed time or
an error. Peers who cached the clone cannot answer for its owner. Stopping
the session or revoking EVX disables replies. Ping never shares a shell.

`ping [-c 1-4] HOST` defaults to one echo. Wildcard access allows echo
to public hosts, the exact loopback literals above and EpixNet addresses.
The broker limits each session to an initial eight requests, then one per
second. It blocks private LAN targets. Public DNS and ICMP can reveal
your IP. Direct ping requires a clear route and OS support for unprivileged
ping sockets. The node's proxy or offline settings can disable direct
ping. Some hosts drop echo.

## Exchange a message between clones

Use two nodes, each running its own serving clone with network access.
On the receiving clone, run `net listen`. Within 30 seconds, run
`net send epix1… "Hello from Linux"` on the sending clone, replacing
`epix1…` with the receiver's full address. The listener echoes the
first message and exits. Both terminals display the message and the
[listener](docs/listener.png) shows the sender's address. Both nodes learn each other's
Xite addresses. A missing reply does not establish whether the other
clone received the message. Keep private data out of test messages.

## Try the Internet commands

The EVX broker handles a limited set of operations. The guest has no
Ethernet adapter. Wildcard approval lets the guest contact public
destinations and can expose your IP. Loopback and private destinations
are blocked for TCP, UDP and HTTP. Each boot has a shared budget of
32 connection attempts and 1 MiB of application data. The broker allows
four open sockets at once. A change to the signed EVX declaration
requires fresh approval.

| Command | Result |
| --- | --- |
| `net get https://example.org/` | Show the HTTP status and a text preview. |
| `net tcp HOST PORT "Hello"` | Send the text once, read one chunk and close. |
| `net udp HOST PORT "Hello"` | Send one datagram and wait for one reply. |

Use a server and port that expect your test message. The socket
commands send the exact text without a newline and wait up to two
seconds for a reply. Each exchange supports up to 2,800 bytes in
each direction, or 1,200 for UDP. The terminal replaces bytes outside
printable ASCII with dots. Run `net` for usage.

## Tests

After building the starter, install Chromium and make sure the `zip`
command is available.

```sh
npx playwright install chromium
npm test
make -C guest test
```

The following Linux test uses two disposable nodes, Chromium and real
EVX workers. It uses the node’s operator socket to create two clones and
add a known loopback peer for encrypted EDX. It checks consent, immediate keyboard
input, returning to the same clone with a saved time limit, IPv4 and
IPv6, peer messages, HTTP, TCP, UDP, LAN refusal, Ctrl+C, revocation
and a fresh boot. It compares the active budget to the approved limits,
checks guest RAM through `/proc/meminfo`, restores a 3 MiB file, checks
a quota reduction and triggers a CPU limit. The test address and ping group change are confined
to the temporary network namespace. The address belongs to the local
test servers for this run. No Internet connection is needed.
Run this on a host that allows unprivileged user and network namespaces.

```sh
bundle=$(find dist -maxdepth 1 -type f -name 'epix1*.zip' -print -quit)
# If you have multiple builds, set bundle to the ZIP you want to test.
unshare -Urn bash -ec '
  ip link set lo up
  ip addr add 93.184.216.34/32 dev lo
  echo "0 0" > /proc/sys/net/ipv4/ping_group_range
  EPIX_ISOLATED_TEST_IP=93.184.216.34 node tests/e2e.cjs "$1"
' bash "$bundle"
```

For the separate [public test](docs/internet.png), use a host that
responds to ICMP. Set `EPIX_HTTPS_TEST=1` to also fetch
`https://example.org/` and verify the result.

```sh
EPIX_PING_HOST=one.one.one.one node tests/e2e.cjs "$bundle"
```

To check the upgrade prompt against an older node, use the same signed
bundle with the v0.7.2 server.

```sh
EPIX_SERVER=/path/to/v0.7.2/epix-server EPIX_EXPECT_UPGRADE=1 node tests/e2e.cjs "$bundle"
```

Set `EPIX_SERVER` to test another server binary. Set `EVIDENCE` to a
directory to save browser screenshots. The test removes its profiles
when it exits.
