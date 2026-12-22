"use strict";

// Linux desktop acceptance. Two disposable profiles, a real browser, real
// workers, and a loopback EDX route selected through the operator socket.
const { chromium } = require("playwright");
const assert = require("node:assert/strict");
const { execFileSync, spawn } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const dgram = require("node:dgram");
const http = require("node:http");
const { homedir, networkInterfaces } = require("node:os");
const { join, resolve, basename } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { once } = require("node:events");

const server = resolve(process.env.EPIX_SERVER || join(__dirname, "../../EpixNet/target/debug/epix-server"));
const expectUpgrade = process.env.EPIX_EXPECT_UPGRADE === "1";
const dist = resolve(__dirname, "../dist");
if (!process.argv[2]) throw new Error("Supply the signed starter ZIP path");
// The argument selects an existing build. Only regular, address-named
// files from this project's output directory may reach the node CLI.
const requested = resolve(process.argv[2]);
const xiteAddress = /^epix1(?:[a-z0-9]{38}|[a-z0-9]{58})$/;
const selected = fs.readdirSync(dist, { withFileTypes: true }).find(entry =>
  entry.isFile() && entry.name.endsWith(".zip") && xiteAddress.test(basename(entry.name, ".zip")) &&
  join(dist, entry.name) === requested
);
if (!selected) throw new Error("Select a signed epix1 ZIP from dist/");
const bundle = join(dist, selected.name);
const starter = basename(selected.name, ".zip");
const root = fs.mkdtempSync(join(homedir(), ".linux-evx-"));
const children = [];
const listeners = [];
let browser;

async function port() {
  const s = net.createServer().listen(0, "127.0.0.1");
  await once(s, "listening");
  const port = s.address().port;
  s.close();
  return port;
}

function cli(profile, ...args) {
  return execFileSync(server, ["--data-dir", profile, ...args], { encoding: "utf8", timeout: 30000 });
}

function admin(node, address, name, params = {}) {
  return JSON.parse(cli(node.profile, "siteCmd", address, name, JSON.stringify(params)));
}

async function start(name, bundles) {
  const profile = join(root, name);
  const [ui, edx] = await Promise.all([port(), port()]);
  fs.mkdirSync(join(profile, "private"), { recursive: true, mode: 0o700 });
  fs.writeFileSync(join(profile, "private/config.json"), JSON.stringify({
    fileserver_port: process.env.EPIX_PING_HOST ? 0 : edx, trackers: "no-trackers", xid_lc_enabled: false,
    local_discovery: false, i2p: "disable", offline: false, open_browser: false
  }));
  for (const file of bundles) {
    assert.match(cli(profile, "importBundle", file), /Imported epix1/);
    cli(profile, "siteVerify", basename(file, ".zip"));
  }
  const log = fs.openSync(join(root, name + ".log"), "wx", 0o600);
  const child = spawn(server, ["--data-dir", profile, starter], {
    env: { ...process.env, EPIX_HEADLESS: "1", EPIX_TOR: "disable", EPIX_UI_ADDR: "127.0.0.1:" + ui },
    stdio: ["ignore", log, log],
  });
  children.push(child);
  fs.closeSync(log);
  const url = "http://127.0.0.1:" + ui + "/" + starter + "/";
  for (let n = 0; n < 150; n++) {
    if (child.exitCode !== null) throw new Error(name + " did not start");
    if (fs.existsSync(join(profile, "admin.sock")) && await fetch(url).then(r => r.ok || r.status === 403).catch(() => false)) break;
    await delay(200);
  }
  const page = await browser.newPage({ viewport: { width: 1200, height: 850 } });
  page.setDefaultTimeout(16000);
  if (process.env.DEBUG_E2E) page.on("websocket", socket => {
    socket.on("framesent", ({payload}) => {
      const msg = JSON.parse(payload);
      if (msg.cmd === "evxTerminal" && msg.params.input) console.log("input", msg.params.input);
    });
    socket.on("framereceived", ({payload}) => {
      const msg = JSON.parse(payload);
      if (msg.result?.output) console.log("output", JSON.stringify(msg.result.output));
    });
  });
  page.on("pageerror", err => console.error("Browser error", err.message));
  await page.goto(url);
  const frame = page.frameLocator("iframe").first();
  await frame.locator(expectUpgrade ? "#upgrade[open]" : "#boot:enabled").waitFor();
  console.log(name, "ready", ui, edx);
  return { page, frame, profile, ui, edx };
}

async function shot(node, name) {
  if (process.env.EVIDENCE) {
    fs.mkdirSync(process.env.EVIDENCE, {recursive:true});
    await node.page.screenshot({ path: join(process.env.EVIDENCE, name + ".png") });
  }
}

async function boot(node, choice, increases = []) {
  const {page, frame} = node;
  await page.bringToFront();
  await frame.locator("#boot:visible, #restart:visible").click();
  if (choice !== "saved") {
    const button = page.locator(".button-choice-" + choice + ":visible").last();
    await button.waitFor();
    const dialog = page.locator("dialog.evx-approval[open]");
    const prompt = await dialog.innerText();
    assert.match(prompt, /Wildcard network access \(\*\)/);
    assert.ok(await dialog.locator(".button-choice-deny").evaluate(e => e === document.activeElement));
    if (increases.length) {
      assert.match(prompt, /Allow higher limits/);
      const changed = await dialog.locator(".evx-raised").allInnerTexts();
      for (const label of increases) assert.ok(changed.some(t => t.startsWith(label) && t.includes("→")), label);
      if (increases.length === 1) assert.equal(changed.length, 1);
    }
    for (const scope of ["ping", "TCP", "UDP", "HTTP and HTTPS", "EpixNet peer messages"]) {
      assert.ok(prompt.includes(scope), "Missing consent for " + scope);
    }
    if (await frame.locator("#runtime").inputValue() === "infinite") {
      assert.match(prompt, /No wall-clock limit/);
    }
    if (await frame.locator("#storage").inputValue() === "persistent") {
      assert.match(prompt, /[1-4] MiB of persistent terminal storage/);
    }
    // The trusted wrapper blocks accidental approvals for the first 500ms.
    await delay(700);
    if (increases.length) await shot(node, increases.length === 1 ? "cpu-increase" :
      choice === "deny" ? "increase-phone" : "increase");
    else if (choice === "deny") await shot(node, "approval");
    await button.click();
    if (choice === "deny") {
      await frame.getByText(/Boot cancelled/).waitFor();
      return;
    }
  }
  // On a cold start EVX can take over a minute to deliver the first console text.
  await frame.getByText("Running", {exact:true}).waitFor({timeout:120000});
  await frame.locator(".xterm-rows").getByText(/root@linux/).first().waitFor({timeout:30000});
  if (choice === "saved") {
    assert.equal(await page.locator(".button-choice-start:visible, .button-choice-enable:visible").count(), 0);
  }
  console.log(choice, "booted Linux");
}

async function command(node, text, expected) {
  const {page, frame} = node;
  await page.bringToFront();
  await frame.locator("#terminal").click();
  await frame.locator(".xterm-helper-textarea").focus();
  await page.keyboard.type(text);
  await page.keyboard.press("Enter");
  await frame.locator(".xterm-rows").getByText(expected).first().waitFor();
  console.log(text, "passed");
}

async function createClone(node) {
  await node.page.bringToFront();
  // Use the dashboard's clone command without fetching the dashboard in
  // this isolated network. EVX permissions still go through the browser.
  const { address } = admin(node, starter, "siteClone", { address: starter, redirect: false });
  assert.match(address, xiteAddress);
  assert.notEqual(address, starter);
  await node.page.goto("http://127.0.0.1:" + node.ui + "/" + address + "/");
  await node.frame.locator("#boot:enabled").waitFor();
  assert.equal(await node.frame.locator("#copy").getAttribute("data-address"), address);
  assert.equal(await node.frame.locator("#headline").innerText(), "Linux on EpixNet");
  assert.equal(await node.frame.locator("#boot-hint").innerText(),
    "EpixNet asks for approval when Linux needs new EVX permissions.");
  console.log("Created clone", address);
  return address;
}

async function isolatedServices(node, host) {
  // This address only exists on lo inside a fresh Linux network namespace.
  // Refuse this mode on a host with ordinary network interfaces.
  const devices = networkInterfaces();
  assert.ok(net.isIPv4(host), "Expected the test namespace IPv4 address");
  assert.deepEqual(Object.keys(devices), ["lo"]);
  assert.ok(devices.lo.some(entry => entry.address === host));
  const tcp = net.createServer(socket => {
    socket.once("data", data => socket.end("tcp-reply-" + data));
  });
  const udp = dgram.createSocket("udp4");
  udp.on("message", (data, peer) => udp.send("udp-reply-" + data, peer.port, peer.address));
  const web = http.createServer((req, res) => {
    res.setHeader("Content-Type", "text/plain");
    if (req.method === "GET" && req.url === "/green") {
      res.end("http-reply-GET/green");
    } else {
      res.writeHead(404).end("Unexpected request");
    }
  });
  for (const service of [tcp, udp, web]) {
    if (service === udp) udp.bind(0, host);
    else service.listen(0, host);
    await once(service, "listening");
    listeners.push(service);
  }
  await command(node, `net tcp ${host} ${tcp.address().port} red`, /^tcp-reply-red$/);
  await command(node, `net udp ${host} ${udp.address().port} blue`, /^udp-reply-blue$/);
  await command(node, `net get http://${host}:${web.address().port}/green`, /^http-reply-GET\/green$/);
}

async function testResources(node, address) {
  const {page, frame} = node;
  const mib = 1024 * 1024;
  const status = () => admin(node, address, "evxStatus");
  const stop = async () => {
    await frame.locator("#stop").click();
    await frame.locator("#restart:enabled").waitFor();
    assert.ok(await frame.locator("#settings").isEnabled());
    assert.equal(status().running, false);
  };
  const edit = async fields => {
    await frame.locator("#settings").click();
    await frame.locator("#resource-settings[open]").waitFor();
    for (const [name, value] of Object.entries(fields)) {
      const control = frame.locator("#" + name);
      if (name.startsWith("settings-")) await control.selectOption(value);
      else {
        if (!await control.isVisible()) await frame.locator("#advanced-settings summary").click();
        await control.fill(String(value));
      }
    }
    await frame.locator("#save-settings").click();
    await frame.locator("#resource-settings").waitFor({state:"hidden"});
  };
  const reload = async () => {
    await page.reload();
    await frame.locator("#boot:enabled").waitFor();
  };

  await reload();
  await page.setViewportSize({width:390, height:740});
  await frame.locator("#settings").click();
  await shot(node, "settings-phone");
  await frame.locator("#cancel-settings").click();
  await page.setViewportSize({width:1200, height:850});
  await edit({
    "ram-mib": 64, "cpu-seconds": 90, "settings-runtime": "timed", "wall-seconds": 420,
    "settings-storage": "persistent", "storage-mib": 4, "memory-mib": 96,
    "rss-mib": 768, "fuel-billions": 500, "host-calls": 16384, "call-seconds": 10
  });
  const raised = {
    memory_bytes:96*mib, fuel:500e9, host_calls:16384, storage_bytes:4*mib, wall_seconds:420,
    process_cpu_seconds:90, process_rss_bytes:768*mib, host_call_seconds:10
  };
  const old = status().grant;
  await reload();
  assert.equal(await frame.locator("#ram-label").innerText(), "64 MiB RAM");
  assert.match(await frame.locator("#welcome-description").innerText(), /7 minutes/);
  assert.equal(await frame.locator("#storage").inputValue(), "persistent");
  await frame.locator("#settings").click();
  await shot(node, "settings");
  await frame.locator("#advanced-settings summary").click();
  assert.equal(await frame.locator("#fuel-billions").inputValue(), "500");
  await shot(node, "advanced-settings");
  await frame.locator("#cancel-settings").click();

  // A denied increase cannot change the saved grant or discard the user's choices.
  await page.setViewportSize({width:390, height:740});
  await boot(node, "deny", ["Guest RAM", "CPU time", "Runtime", "Storage", "Wasm memory"]);
  assert.deepEqual(status().grant, old);
  await page.setViewportSize({width:1200, height:850});
  await boot(node, "once", ["Guest RAM", "CPU time", "Storage"]);
  assert.deepEqual(status().active_limits, raised);
  assert.deepEqual(status().grant, old);
  await command(node, "grep MemTotal /proc/meminfo", /^MemTotal:\s+6[0-4]\d{3} kB$/);
  await stop();
  await boot(node, "enable", ["Guest RAM", "CPU time", "Storage"]);
  const grant = status().grant;
  assert.deepEqual(grant.limits, raised);
  assert.deepEqual(status().active_limits, raised);
  assert.ok(await frame.locator("#settings").isDisabled());
  assert.match(await frame.locator("#remaining").innerText(), /^(6:\d\d|7:00)$/);
  // Grow the existing stress-test file. The quota also includes archive metadata.
  await command(node, "dd if=/dev/zero of=notes/bytes bs=1024 count=3072 && wc -c < notes/bytes", /^3145728$/);
  await stop();
  await reload();
  await boot(node, "saved");
  assert.deepEqual(status().active_limits, raised);
  await command(node, "wc -c < notes/bytes", /^3145728$/);
  await page.reload();
  await frame.getByText("Running", {exact:true}).waitFor();
  assert.equal(await frame.locator("#ram-label").innerText(), "64 MiB RAM");
  assert.deepEqual(status().active_limits, raised);
  await stop();

  // Refuse to truncate a larger archive when the next boot requests less.
  await edit({"storage-mib":2});
  await frame.locator("#restart").click();
  await frame.getByText(/Saved files exceed this quota/).waitFor();
  assert.equal(status().running, false);
  await edit({"storage-mib":4});
  await boot(node, "saved");
  await command(node, "wc -c < notes/bytes", /^3145728$/);
  await command(node, "dd if=/dev/zero of=more bs=1024 count=1024 && wc -c < more", /^1048576$/);
  await stop();
  assert.match(await frame.locator("#message").innerText(), /previous save is intact/);
  await boot(node, "saved");
  await command(node, "test ! -e more && wc -c < notes/bytes", /^3145728$/);
  await stop();

  await edit({"ram-mib":48, "cpu-seconds":45, "wall-seconds":180, "settings-storage":"temporary",
    "memory-mib":64, "rss-mib":512, "fuel-billions":250, "host-calls":15000, "call-seconds":5});
  const reduced = {
    memory_bytes:64*mib, fuel:250e9, host_calls:15000, storage_bytes:0, wall_seconds:180,
    process_cpu_seconds:45, process_rss_bytes:512*mib, host_call_seconds:5
  };
  await reload();
  await boot(node, "saved");
  assert.deepEqual(status().active_limits, reduced);
  assert.deepEqual(status().grant, grant);
  await command(node, "grep MemTotal /proc/meminfo", /^MemTotal:\s+4[4-8]\d{3} kB$/);
  await command(node, "test ! -e notes/bytes && echo temporary", /^temporary$/);
  await stop();
  await edit({"ram-mib":64, "cpu-seconds":90});
  await boot(node, "saved");
  assert.equal(status().active_limits.process_cpu_seconds, 90);
  assert.deepEqual(status().grant, grant);
  await stop();

  // Only the newly raised field needs approval. Other prior caps survive.
  await edit({"cpu-seconds":105});
  await boot(node, "enable", ["CPU time"]);
  assert.deepEqual(status().active_limits, {...reduced, memory_bytes:65*mib, process_cpu_seconds:105});
  assert.deepEqual(status().grant.limits, {...raised, process_cpu_seconds:105});
  await stop();
  await reload();
  await boot(node, "saved");
  assert.equal(status().active_limits.process_cpu_seconds, 105);
  await stop();

  // Exercise the worker's actual CPU enforcement with a much smaller budget.
  await edit({"cpu-seconds":4});
  await boot(node, "saved");
  assert.equal(status().active_limits.process_cpu_seconds, 4);
  await frame.locator(".xterm-helper-textarea").focus();
  await page.keyboard.type("while true; do :; done");
  await page.keyboard.press("Enter");
  await frame.locator("#restart").waitFor({timeout:30000});
  assert.equal(status().runs[0].status, "resource_limit");
  assert.match(await frame.locator("#message").innerText(), /CPU limit/i);
  assert.equal(status().grant.limits.process_cpu_seconds, 105);
  console.log("PASS. Saved choices, approval deltas, real guest RAM, 3 MiB restore, lower quotas and CPU enforcement.");
}

async function run() {
  browser = await chromium.launch();
  if (expectUpgrade) {
    const client = await start("client", [bundle]);
    const popup = client.frame.getByRole("dialog", { name: "EpixNet update required" });
    assert.match(await popup.innerText(), /Upgrade to v0\.7\.3 or later/);
    await shot(client, "upgrade");
    await popup.getByRole("button", { name: "Close" }).click();
    assert.ok(await popup.isHidden());
    assert.ok(await client.frame.locator("#boot").isDisabled());
    assert.match(await client.frame.locator("#boot-hint").innerText(), /EpixNet v0\.7\.3/);
    console.log("PASS. An older EpixNet node shows the upgrade prompt and keeps Linux stopped.");
    return;
  }
  if (process.env.EPIX_PING_HOST) {
    const host = process.env.EPIX_PING_HOST;
    assert.match(host, /^[a-zA-Z0-9.:-]+$/);
    const client = await start("client", [bundle]);
    await boot(client, "once");
    await command(client, "ping " + host, /1 transmitted, 1 received/);
    if (process.env.EPIX_HTTPS_TEST) {
      await command(client, "net get https://example.org/", /^HTTP 200/);
      await client.frame.locator(".xterm-rows").getByText(/Example Domain/).first().waitFor();
    }
    await shot(client, "internet");
    await client.frame.locator("#stop").click();
    await client.frame.locator("#restart").waitFor();
    console.log(process.env.EPIX_HTTPS_TEST ? "PASS. Public echo and HTTPS from inside Linux." : "PASS. Public echo from inside Linux.");
    return;
  }
  const owner = await start("owner", [bundle]);
  await shot(owner, "welcome");
  const clone = await createClone(owner);
  await shot(owner, "clone");
  const publicZip = join(root, clone + ".zip");
  execFileSync("/usr/bin/zip", ["-qr", publicZip, clone], { cwd: join(owner.profile, "data") });
  const client = await start("client", [bundle, publicZip]);
  admin(client, clone, "peerAdd", { peer: "127.0.0.1:" + owner.edx });
  await boot(client, "deny");
  assert.equal(admin(client, starter, "evxStatus").run_count, 0);
  const sender = await createClone(client);
  assert.notEqual(sender, clone);
  await boot(owner, "enable");
  // A new clone should be ready for typing without a click to focus the shell.
  await owner.page.keyboard.type("uname -sr");
  await owner.page.keyboard.press("Enter");
  await owner.frame.locator(".xterm-rows").getByText(/^Linux 6.1.14$/).first().waitFor();
  await command(owner, "echo before-refresh > /tmp/resume-test && echo terminal-checkpoint", /^terminal-checkpoint$/);
  const beforeRefresh = admin(owner, clone, "evxStatus").run_count;
  // Simulate a browser losing the original tab's storage on reload.
  await owner.page.addInitScript(address => {
    if (window.top === window) sessionStorage.removeItem("evx-terminal:" + address);
  }, clone);
  await owner.page.reload();
  await owner.frame.getByText("Running", {exact:true}).waitFor({timeout:30000});
  await owner.frame.locator(".xterm-rows").getByText(/^terminal-checkpoint$/).first().waitFor();
  await command(owner, "cat /tmp/resume-test", /^before-refresh$/);
  assert.equal(admin(owner, clone, "evxStatus").run_count, beforeRefresh);

  // An open session with no stored ticket offers recovery, never a new boot.
  await owner.page.addInitScript(address => {
    if (window.top === window) localStorage.removeItem("evx-terminal:" + address);
  }, clone);
  await owner.page.reload();
  await owner.frame.getByText("Ready to reconnect", {exact:true}).waitFor();
  assert.equal(await owner.frame.getByRole("button", {name:"Boot Linux", exact:true}).count(), 0);
  await owner.frame.getByRole("button", {name:"Reconnect", exact:true}).click();
  const reconnect = owner.page.locator(".button-choice-reconnect:visible");
  await reconnect.waitFor();
  await delay(700);
  await reconnect.click();
  await owner.frame.getByText("Running", {exact:true}).waitFor();
  await command(owner, "cat /tmp/resume-test", /^before-refresh$/);
  assert.equal(admin(owner, clone, "evxStatus").run_count, beforeRefresh);
  await owner.frame.getByRole("button", { name: "Stop", exact: true }).click();
  await owner.frame.locator("#restart").waitFor();

  // Confirm the operator's saved limit survives a new boot without a prompt.
  const limits = admin(owner, clone, "evxStatus").grant.limits;
  admin(owner, clone, "evxSetLimits", {limits: {...limits, wall_seconds: 125}});
  await owner.page.reload();
  await owner.frame.locator("#boot:enabled").waitFor();
  assert.equal(await owner.frame.locator("#copy").getAttribute("data-address"), clone);
  await boot(owner, "saved");
  assert.equal(admin(owner, clone, "evxStatus").grant.limits.wall_seconds, 125);
  await boot(client, "once");
  assert.equal(admin(client, sender, "evxStatus").grant, null);
  await command(client, "uname -a", /Linux linux 6.1.14/);
  await command(client, "echo linux > /root/evx-test && cat /root/evx-test | tr a-z A-Z", /^LINUX$/);
  await command(client, "ping -c 2 127.0.0.1", /2 transmitted, 2 received/);
  await command(client, "ping ::1", /reply from ::1/);
  await command(client, "ping -c 2 " + clone, new RegExp("reply from " + clone + ": seq=2"));
  await command(owner, "net listen", /Waiting for one EpixNet message/);
  await command(client, "net send " + clone + " hello-peer", /^hello-peer$/);
  const receiver = owner.frame.locator(".xterm-rows");
  await receiver.getByText("Echoed to " + sender, {exact:true}).waitFor();
  await receiver.getByText(/^hello-peer$/).waitFor();
  await shot(owner, "listener");
  if (process.env.EPIX_ISOLATED_TEST_IP) await isolatedServices(client, process.env.EPIX_ISOLATED_TEST_IP);
  await shot(client, "terminal");
  await command(client, "ping 192.168.1.1", /expected a public host/);
  await command(client, "net tcp 127.0.0.1 80 test || echo tcp-blocked", /^tcp-blocked$/);
  await command(client, "net udp 127.0.0.1 53 test || echo udp-blocked", /^udp-blocked$/);
  await command(client, "net get http://127.0.0.1/ || echo http-blocked", /^http-blocked$/);
  await command(client, "sleep 60", /sleep 60/);
  await client.page.keyboard.press("Control+c");
  await command(client, "echo $((6*7))", /^42$/);
  admin(owner, clone, "evxRevoke");
  await owner.frame.locator("#restart").waitFor();
  await command(client, "ping " + clone, /ping: (?:network call timed out|ping timed out|No authenticated reply)/);
  await command(client, "net send " + clone + " after-stop", /no authenticated EpixNet listener|network call timed out|exchange timed out/);
  await client.frame.locator("#stop").click();
  await client.frame.locator("#restart").waitFor();
  assert.equal(admin(client, sender, "evxStatus").running, false);
  await boot(client, "once");
  await command(client, "ls /root/evx-test", /No such file|not found/);
  await command(client, "poweroff", /poweroff/);
  await client.frame.locator("#restart").waitFor();
  assert.ok(await client.frame.locator("#welcome-description").isHidden());
  assert.doesNotMatch(await client.frame.locator(".machine-footer").innerText(), /Boot a BusyBox shell|Files disappear/);
  const status = admin(client, sender, "evxStatus");
  assert.equal(status.running, false);
  assert.equal(status.runs[0].status, "ok");
  assert.ok(!JSON.stringify(status).includes("/root/evx-test"));
  console.log("PASS. Consent, clones, shell, ping, peer messages, local network refusal, revocation and reboot.");

  await client.frame.locator("#runtime").selectOption("infinite");
  await client.frame.locator("#storage").selectOption("persistent");
  await boot(client, "enable");
  assert.ok(await client.frame.locator("#runtime").isDisabled());
  assert.ok(await client.frame.locator("#storage").isDisabled());
  assert.ok(await client.frame.locator("#remaining").isHidden());
  await command(client, "mkdir -p notes && echo saved > notes/proof && cat notes/proof", /^saved$/);
  if (process.env.EPIX_STORAGE_STRESS) {
    await command(client, "dd if=/dev/zero of=notes/bytes bs=1024 count=1024 && wc -c < notes/bytes", /^1048576$/);
  }
  await client.frame.locator("#stop").click();
  await client.frame.locator("#restart").waitFor();
  const savedLimits = admin(client, sender, "evxStatus").grant.limits;
  admin(client, sender, "evxSetLimits", {limits: {...savedLimits, wall_seconds: 2, host_call_seconds: 1}});
  await boot(client, "saved");
  await delay(2600);
  await command(client, "cat notes/proof", /^saved$/);
  if (process.env.EPIX_STORAGE_STRESS) {
    await command(client, "wc -c < notes/bytes", /^1048576$/);
  }
  await command(client, "poweroff", /poweroff/);
  await client.frame.locator("#restart").waitFor();

  await client.frame.locator("#storage").selectOption("temporary");
  await boot(client, "saved");
  await command(client, "test ! -e notes/proof && echo fresh", /^fresh$/);
  await client.frame.locator("#stop").click();
  await client.frame.locator("#restart").waitFor();
  console.log("PASS. Refresh reconnects after losing tab storage, confirmed recovery works without a ticket, and saved approvals and storage still work.");
  admin(client, sender, "evxSetLimits", {limits:savedLimits});
  await testResources(client, sender);
}

run().catch(async error => {
  process.exitCode = 1;
  console.error(error);
  for (const context of browser?.contexts() || []) {
    for (const page of context.pages()) {
      for (const frame of page.frames()) {
        console.error((await frame.locator("body").innerText({timeout:1000}).catch(() => "")).slice(-1600));
      }
    }
  }
  for (const name of ["client","owner"]) {
    const path = join(root, name + ".log");
    if (fs.existsSync(path)) console.error(fs.readFileSync(path,"utf8").slice(-1200));
  }
}).finally(async () => {
  for (const service of listeners) service.close();
  await browser?.close();
  await Promise.all(children.map(async child => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exit = once(child, "exit");
    child.kill("SIGTERM");
    await exit;
  }));
  fs.rmSync(root, { recursive:true, force:true });
});
