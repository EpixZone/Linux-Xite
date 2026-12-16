"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { join } = require("node:path");
const { chromium } = require("playwright");

const address = "epix1" + "q".repeat(38);

async function open(t, { wrapper = "http://localhost", content = wrapper, server = { version: "0.7.1" }, owned = false } = {}) {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  const assets = {
    "vendor/xterm.js": "node_modules/@xterm/xterm/lib/xterm.js",
    "vendor/xterm.css": "node_modules/@xterm/xterm/css/xterm.css",
    "vendor/addon-fit.js": "node_modules/@xterm/addon-fit/lib/addon-fit.js",
  };
  await page.route("**/*", async route => {
    const file = new URL(route.request().url()).pathname.slice(1);
    if (!file) return route.fulfill({ contentType: "text/html", body: "<!doctype html><body style='margin:0'></body>" });
    return route.fulfill({ path: join(__dirname, "..", assets[file] || file) });
  });
  await page.goto(wrapper + "/");
  await page.evaluate(({ address, content, server, owned }) => {
    const frame = document.createElement("iframe");
    frame.style = "height:100vh;width:100%;border:0;display:block";
    frame.sandbox = location.origin === content ? "allow-scripts" : "allow-scripts allow-same-origin";
    frame.src = content + "/index.html?wrapper_nonce=test";
    window.calls = [];
    window.serverInfo = server;
    window.send = data => frame.contentWindow.postMessage(data, "*");
    let booting;
    addEventListener("message", ({ data }) => {
      const { id, cmd, params } = data;
      const respond = result => send({ cmd: "response", to: id, result });
      calls.push(data);
      switch (cmd) {
        case "innerReady": return send({ cmd: "wrapperOpenedWebsocket" });
        case "siteInfo": return respond({ content: { address }, settings: { own: owned }, privatekey: owned });
        case "serverInfo": return respond(window.serverInfo);
        case "evxInspect": return respond({ host: { terminal_options: true } });
        case "evxResumeTerminal": return respond(null);
        case "evxRequest":
          booting = true;
          return respond(window.grant || { granted: false });
        case "evxTerminal": {
          const output = booting ? "Linux.epix\r\nroot@linux:~# " : params.input;
          booting = false;
          const result = window.reply || { done: params.stop, output };
          return setTimeout(() => respond(result), params.stop ? 0 : 30);
        }
      }
    });
    document.body.append(frame);
  }, { address, content, server, owned });
  const frame = page.frameLocator("iframe");
  await frame.locator("#status").filter({ hasText: /Stopped|Offline|Update required/ }).waitFor({ timeout: 5000 });
  const grant = () => page.evaluate(() => { window.grant = { granted: true, terminal: "session", wall_seconds: 300 }; });
  return { page, frame, grant };
}

test("Epix Browser connects the isolated content host to its own approval prompt", async t => {
  const { page, frame } = await open(t, {
    wrapper: `https://${address}.epix`, content: `https://${address}.content.epix`
  });
  assert.equal(await frame.locator("#copy").getAttribute("data-address"), address);
  await frame.locator("#boot").click({ timeout: 3000 });
  await frame.getByText(/Boot cancelled/).waitFor();
  const commands = await page.evaluate(() => calls.map(c => c.cmd));
  assert.deepEqual(commands.filter(cmd => cmd.startsWith("evx")), ["evxResumeTerminal", "evxRequest"]);
});

test("an unrelated Epix host cannot receive the nonce or request a boot", async t => {
  const { page, frame } = await open(t, { wrapper: "https://other.epix", content: "https://linux.content.epix" });
  assert.equal(await frame.locator("#status").innerText(), "Offline");
  assert.ok(await frame.locator("#boot").isDisabled());
  assert.deepEqual(await page.evaluate(() => calls), []);
});

async function reconnect(page, frame, server) {
  await page.evaluate(() => send({ cmd: "wrapperClosedWebsocket" }));
  await frame.getByText("Offline", { exact: true }).waitFor();
  await page.evaluate(value => {
    window.serverInfo = value;
    send({ cmd: "wrapperOpenedWebsocket" });
  }, server);
  await frame.locator("#status").filter({ hasText: /Stopped|Update required/ }).waitFor({ timeout: 5000 });
}

test("older EpixNet shows an upgrade dialog and blocks EVX until the node updates", async t => {
  const { page, frame } = await open(t, { server: { version: "v0.7.0" } });
  const popup = frame.getByRole("dialog", { name: "EpixNet update required" });
  assert.ok(await popup.isVisible());
  assert.match(await popup.innerText(), /won’t run on EpixNet v0\.7\.0\.\s+Upgrade to v0\.7\.1 or later/);
  await popup.getByRole("button", { name: "Close" }).click();
  assert.ok(await popup.isHidden());
  assert.match(await frame.locator("#boot-hint").innerText(), /Upgrade to EpixNet v0\.7\.1/);
  for (const version of ["0.6.12", "0.7.1-rc.1", "0.7.0"]) {
    await reconnect(page, frame, { version });
    assert.ok(await popup.isHidden());
    assert.ok(await frame.locator("#boot").isDisabled());
    assert.ok(await frame.locator("#restart").isDisabled());
  }
  assert.ok(!await page.evaluate(() => calls.some(c => c.cmd.startsWith("evx"))));
  await reconnect(page, frame, { version: "0.7.1" });
  assert.ok(await frame.locator("#boot").isEnabled());
  await frame.locator("#boot").click();
  await frame.getByText(/Boot cancelled/).waitFor();
});

test("newer releases and unknown versions never get a false upgrade popup", async t => {
  const { page, frame } = await open(t);
  for (const version of ["v0.7.1", "0.7.1+build.35", "0.7.10", "0.10.0", "1.0.0"]) {
    await reconnect(page, frame, { version });
    assert.ok(await frame.locator("#boot").isEnabled());
    assert.ok(await frame.locator("#upgrade").isHidden());
    assert.doesNotMatch(await frame.locator("#boot-hint").innerText(), /verify the version/);
  }
  for (const server of [{}, { version: "dev" }, { error: "unavailable" }]) {
    await reconnect(page, frame, server);
    assert.ok(await frame.locator("#upgrade").isHidden());
    assert.match(await frame.locator("#boot-hint").innerText(), /requires EpixNet v0\.7\.1/);
    assert.ok(await frame.locator("#boot").isEnabled());
  }
});

test("boot explains consent, handles denial and leaves cloning to the dashboard", async t => {
  const { page, frame } = await open(t, { owned: true });
  assert.equal(await frame.locator("#headline").innerText(), "Linux on EpixNet");
  assert.equal(await frame.locator("#copy").getAttribute("data-address"), address);
  assert.equal(await frame.getByRole("button", { name: /clone/i }).count(), 0);
  assert.equal(await frame.locator("#boot-hint").innerText(),
    "EpixNet asks for approval when Linux needs new EVX permissions.");
  assert.deepEqual(await page.evaluate(() => calls.filter(c => c.cmd.startsWith("evx") && c.cmd !== "evxResumeTerminal")), []);
  await frame.locator("#guide").click();
  await frame.locator("#network-guide").waitFor();
  assert.equal(await frame.locator("footer").count(), 0);
  assert.ok(await frame.getByRole("button", { name: "Copy this Xite address" }).isVisible());
  const guide = await frame.locator("#network-guide").innerText();
  assert.match(guide, /dashboard.*Actions.*Clone/);
  for (const example of ["ping epix1", "net listen", "net send", "net tcp", "net udp", "net get"]) {
    assert.ok(guide.includes(example));
  }
  await frame.getByRole("button", { name: "Close network guide" }).click();
  await frame.locator("#boot").click();
  await frame.getByText(/Boot cancelled/).waitFor();
  await page.evaluate(() => { window.grant = { error: "Unsupported host" }; });
  await frame.locator("#boot").click();
  await frame.getByText("Unsupported host").waitFor();
  const calls = await page.evaluate(() => window.calls);
  assert.ok(calls.every(c => c.wrapper_nonce === "test"));
  assert.ok(!calls.some(c => c.cmd === "siteClone"));
  assert.ok(!calls.some(c => c.cmd === "evxTerminal" || c.cmd === "evxGrant"));
});

test("terminal transfers ordered input, Ctrl+C, stop and a newly approved restart", async t => {
  const { page, frame, grant } = await open(t);
  await grant();
  await frame.locator("#boot").click();
  const rows = frame.locator(".xterm-rows");
  await rows.getByText(/root@linux/).waitFor();
  assert.equal(await frame.locator("#status").innerText(), "Running");
  assert.ok(await frame.locator("#boot").isDisabled());
  await page.keyboard.type("uname -a");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Control+c");
  await page.waitForFunction(() => calls.map(c => c.params?.input).join("") === "uname -a\r\x03");
  await frame.locator("#stop").click();
  await frame.locator("#restart").waitFor();
  await page.evaluate(() => { window.reply = { done: true, message: "Deadline reached", output: "Goodbye" }; });
  await frame.locator("#restart").click();
  await frame.getByText("Deadline reached").waitFor();
  await rows.getByText("Goodbye").waitFor();
  const requests = await page.evaluate(() => calls.filter(c => c.cmd.startsWith("evx")));
  assert.deepEqual(requests.filter(c => c.cmd === "evxRequest").map(c => c.params), [{ program: "linux", boot_intent: true }, { program: "linux", boot_intent: true }]);
  const io = requests.filter(c => c.cmd === "evxTerminal");
  assert.equal(io.filter(c => c.params.stop).length, 1);
  assert.ok(io.every(c => c.params.terminal === "session"));
});

test("session settings describe the chosen mode and stay locked during boot", async t => {
  const { page, frame } = await open(t);
  const runtime = frame.locator("#runtime");
  const storage = frame.locator("#storage");
  assert.equal(await runtime.inputValue(), "timed");
  assert.equal(await storage.inputValue(), "temporary");
  await runtime.selectOption("infinite");
  await storage.selectOption("persistent");
  assert.match(await frame.locator("#runtime-description").innerText(), /without a time limit/);
  assert.match(await frame.locator("#storage-description").innerText(), /Files in \/root stay/);
  await page.evaluate(() => {
    window.grant = { granted: true, terminal: "session", unlimited_runtime: true, persistent_storage: true };
  });
  await frame.locator("#boot").click();
  await frame.getByText("Running", {exact:true}).waitFor();
  assert.ok(await runtime.isDisabled());
  assert.ok(await storage.isDisabled());
  assert.ok(await frame.locator("#remaining").isHidden());
  const request = await page.evaluate(() => calls.find(c => c.cmd === "evxRequest").params);
  assert.deepEqual(request, {
    program: "linux-persistent",
    boot_intent: true,
    terminal_options: { unlimited_runtime: true, persistent_storage: true }
  });
  await frame.locator("#stop").click();
  await frame.locator("#restart").waitFor();
  assert.ok(await runtime.isEnabled());
  assert.ok(await storage.isEnabled());
  await storage.selectOption("temporary");
  assert.match(await frame.locator("#next-session-description").innerText(), /Files disappear/);
});

test("mobile controls, bounded paste and disconnect without replay", async t => {
  const { page, frame, grant } = await open(t);
  await page.setViewportSize({ width: 360, height: 680 });
  await grant();
  await frame.locator("#boot").click();
  await frame.getByText("Running", { exact: true }).waitFor({ state: "attached" });
  await frame.locator('[data-key="up"]').click();
  await page.keyboard.insertText("x".repeat(600));
  await page.waitForFunction(() => calls.map(c => c.params?.input).join("").length >= 603);
  assert.equal(await page.evaluate(() => calls.map(c => c.params?.input).join("")), "\x1b[A" + "x".repeat(600));
  assert.ok(await page.evaluate(() => calls.every(c => (c.params?.input || "").length <= 256)));
  await page.evaluate(() => send({ cmd: "wrapperClosedWebsocket" }));
  await frame.getByText("Offline", { exact: true }).waitFor();
  await page.evaluate(() => send({ cmd: "wrapperOpenedWebsocket" }));
  await frame.getByText("Stopped", { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => calls.filter(c => c.cmd === "evxRequest").length), 1);
  assert.ok(await frame.locator("#restart").isEnabled());
});
