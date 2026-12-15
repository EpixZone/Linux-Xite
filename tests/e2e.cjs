"use strict";

// Linux desktop acceptance. Two disposable profiles, a real browser, real
// workers, and a loopback EDX route selected through the operator socket.
const { chromium } = require("playwright");
const assert = require("node:assert/strict");
const { execFileSync, spawn } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const { homedir } = require("node:os");
const { join, resolve, basename } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { once } = require("node:events");

const server = resolve(process.env.EPIX_SERVER || join(__dirname, "../../EpixNet/target/debug/epix-server"));
const dist = resolve(__dirname, "../dist");
if (!process.argv[2]) throw new Error("Supply the signed starter ZIP path");
// The argument selects an existing build. Only regular, address-named
// files from this project's output directory may reach the node CLI.
const requested = resolve(process.argv[2]);
const selected = fs.readdirSync(dist, { withFileTypes: true }).find(entry =>
  entry.isFile() && /^epix1[a-z0-9]{38}\.zip$/.test(entry.name) &&
  join(dist, entry.name) === requested
);
if (!selected) throw new Error("Select a signed epix1 ZIP from dist/");
const bundle = join(dist, selected.name);
const starter = basename(selected.name, ".zip");
const root = fs.mkdtempSync(join(homedir(), ".linux-evx-"));
const children = [];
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
  await frame.locator("#boot:enabled").waitFor();
  console.log(name, "ready", ui, edx);
  return { page, frame, profile, ui, edx };
}

async function shot(node, name) {
  if (process.env.EVIDENCE) {
    fs.mkdirSync(process.env.EVIDENCE, {recursive:true});
    await node.page.screenshot({ path: join(process.env.EVIDENCE, name + ".png") });
  }
}

async function boot(node, choice) {
  const {page, frame} = node;
  await page.bringToFront();
  await frame.locator("#boot:visible, #restart:visible").click();
  const button = page.locator(".button-choice-" + choice + ":visible").last();
  await button.waitFor();
  const prompt = await page.locator("body").innerText();
  assert.match(prompt, /Wildcard network access/);
  if (choice === "start") {
    assert.match(prompt, /125 s of run time/);
    assert.doesNotMatch(prompt, /Enable and start/);
  }
  // The trusted wrapper blocks accidental approvals for the first 500ms.
  await delay(700);
  if (choice === "deny") await shot(node, "approval");
  await button.click();
  if (choice === "deny") {
    await frame.getByText(/Boot cancelled/).waitFor();
    return;
  }
  await frame.getByText("Running", {exact:true}).waitFor({timeout:30000});
  await frame.locator(".xterm-rows").getByText(/root@linux/).first().waitFor({timeout:30000});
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

async function run() {
  browser = await chromium.launch();
  if (process.env.EPIX_PING_HOST) {
    const host = process.env.EPIX_PING_HOST;
    assert.match(host, /^[a-zA-Z0-9.:-]+$/);
    const client = await start("client", [bundle]);
    await boot(client, "once");
    await command(client, "ping " + host, /1 transmitted, 1 received/);
    await shot(client, "internet");
    await client.frame.locator("#stop").click();
    await client.frame.locator("#restart").waitFor();
    console.log("PASS. Public echo from inside Linux.");
    return;
  }
  const owner = await start("owner", [bundle]);
  await shot(owner, "welcome");
  await owner.frame.getByRole("button", { name: /Clone/ }).click();
  await owner.page.getByText("Create xite", {exact:true}).click();
  await owner.page.waitForURL(url => !url.pathname.includes(starter) && /epix1/.test(url.pathname));
  await owner.frame.locator("#boot:enabled").waitFor();
  const clone = await owner.frame.locator("#address").innerText();
  assert.match(clone, /^epix1[a-z0-9]{38}$/);
  assert.notEqual(clone, starter);
  assert.equal(await owner.frame.locator("#label").innerText(), "Your clone address");
  assert.match(await owner.frame.locator("#boot-hint").innerText(), /Bookmark/);
  await shot(owner, "clone");
  console.log("Created clone", clone);
  const publicZip = join(root, clone + ".zip");
  execFileSync("/usr/bin/zip", ["-qr", publicZip, clone], { cwd: join(owner.profile, "data") });
  const client = await start("client", [bundle, publicZip]);
  admin(client, clone, "peerAdd", { peer: "127.0.0.1:" + owner.edx });
  await boot(client, "deny");
  assert.equal(admin(client, starter, "evxStatus").run_count, 0);
  await boot(owner, "enable");
  // A new clone should be ready for typing without a click to focus the shell.
  await owner.page.keyboard.type("uname -sr");
  await owner.page.keyboard.press("Enter");
  await owner.frame.locator(".xterm-rows").getByText(/^Linux 6.1.14$/).first().waitFor();
  await owner.frame.getByRole("button", { name: "Stop", exact: true }).click();
  await owner.frame.locator("#restart").waitFor();

  // Return through the clone's bookmark. Confirm the operator's limit
  // survives the next boot and the existing grant still permits ping.
  const limits = admin(owner, clone, "evxStatus").grant.limits;
  admin(owner, clone, "evxSetLimits", {limits: {...limits, wall_seconds: 125}});
  await owner.page.reload();
  await owner.frame.locator("#boot:enabled").waitFor();
  assert.equal(await owner.frame.locator("#address").innerText(), clone);
  await boot(owner, "start");
  assert.equal(admin(owner, clone, "evxStatus").grant.limits.wall_seconds, 125);
  await boot(client, "once");
  assert.equal(admin(client, starter, "evxStatus").grant, null);
  await command(client, "uname -a", /Linux linux 6.1.14/);
  await command(client, "echo linux > /root/evx-test && cat /root/evx-test | tr a-z A-Z", /^LINUX$/);
  await command(client, "ping -c 2 127.0.0.1", /2 transmitted, 2 received/);
  await command(client, "ping ::1", /reply from ::1/);
  await command(client, "ping -c 2 " + clone, new RegExp("reply from " + clone + ": seq=2"));
  await shot(client, "terminal");
  await command(client, "ping 192.168.1.1", /expected a public host/);
  await command(client, "sleep 60", /sleep 60/);
  await client.page.keyboard.press("Control+c");
  await command(client, "echo $((6*7))", /^42$/);
  admin(owner, clone, "evxRevoke");
  await owner.frame.locator("#restart").waitFor();
  await command(client, "ping " + clone, /ping timed out|No authenticated reply/);
  await client.frame.locator("#stop").click();
  await client.frame.locator("#restart").waitFor();
  assert.equal(admin(client, starter, "evxStatus").running, false);
  await boot(client, "once");
  await command(client, "ls /root/evx-test", /No such file|not found/);
  await command(client, "poweroff", /poweroff/);
  await client.frame.locator("#restart").waitFor();
  const status = admin(client, starter, "evxStatus");
  assert.equal(status.running, false);
  assert.equal(status.runs[0].status, "ok");
  assert.ok(!JSON.stringify(status).includes("/root/evx-test"));
  console.log("PASS. Denial, consent, clone, shell, ICMP, EDX, revocation, stop, reboot, poweroff.");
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
  await browser?.close();
  await Promise.all(children.map(async child => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exit = once(child, "exit");
    child.kill("SIGTERM");
    await exit;
  }));
  fs.rmSync(root, { recursive:true, force:true });
});
