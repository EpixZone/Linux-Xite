"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { join } = require("node:path");
const { chromium } = require("playwright");

const address = "epix1" + "q".repeat(38);

async function open(t, wrapper = "http://localhost", content = wrapper) {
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
  await page.evaluate(({ address, content }) => {
    const frame = document.createElement("iframe");
    frame.style = "height:100vh;width:100%;border:0;display:block";
    frame.sandbox = location.origin === content ? "allow-scripts" : "allow-scripts allow-same-origin";
    frame.src = content + "/index.html?wrapper_nonce=test";
    window.calls = [];
    window.send = data => frame.contentWindow.postMessage(data, "*");
    let booting;
    addEventListener("message", ({ data }) => {
      const { id, cmd, params } = data;
      const respond = result => send({ cmd: "response", to: id, result });
      calls.push(data);
      switch (cmd) {
        case "innerReady": return send({ cmd: "wrapperOpenedWebsocket" });
        case "siteInfo": return respond({ content: { address } });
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
  }, { address, content });
  const frame = page.frameLocator("iframe");
  await frame.locator("#status").filter({ hasText: /Stopped|Offline/ }).waitFor({ timeout: 5000 });
  const grant = () => page.evaluate(() => { window.grant = { granted: true, terminal: "session", wall_seconds: 300 }; });
  return { page, frame, grant };
}

test("Epix Browser connects the isolated content host to its own approval prompt", async t => {
  const { page, frame } = await open(t, `https://${address}.epix`, `https://${address}.content.epix`);
  assert.equal(await frame.locator("#address").innerText(), address);
  await frame.locator("#boot").click({ timeout: 3000 });
  await frame.getByText(/Boot cancelled/).waitFor();
  const commands = await page.evaluate(() => calls.map(c => c.cmd));
  assert.deepEqual(commands.filter(cmd => cmd.startsWith("evx")), ["evxRequest"]);
});

test("an unrelated Epix host cannot receive the nonce or request a boot", async t => {
  const { page, frame } = await open(t, "https://other.epix", "https://linux.content.epix");
  assert.equal(await frame.locator("#status").innerText(), "Offline");
  assert.ok(await frame.locator("#boot").isDisabled());
  assert.deepEqual(await page.evaluate(() => calls), []);
});

test("boot explains consent, handles denial and leaves cloning to the dashboard", async t => {
  const { page, frame } = await open(t);
  assert.equal(await frame.locator("#address").innerText(), address);
  assert.equal(await frame.getByRole("button", { name: /clone/i }).count(), 0);
  assert.match(await frame.locator("#boot-hint").innerText(), /Boot Linux opens EpixNet.*approval prompt.*wildcard network access/);
  assert.deepEqual(await page.evaluate(() => calls.filter(c => c.cmd.startsWith("evx"))), []);
  await frame.locator("#guide").click();
  await frame.locator("dialog").waitFor();
  const guide = await frame.locator("dialog").innerText();
  assert.match(guide, /dashboard.*Actions.*Clone/);
  for (const example of ["ping epix1", "net listen", "net send", "net tcp", "net udp", "net get"]) {
    assert.ok(guide.includes(example));
  }
  await page.keyboard.press("Escape");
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
  assert.deepEqual(requests.filter(c => c.cmd === "evxRequest").map(c => c.params), [{ program: "linux" }, { program: "linux" }]);
  const io = requests.filter(c => c.cmd === "evxTerminal");
  assert.equal(io.filter(c => c.params.stop).length, 1);
  assert.ok(io.every(c => c.params.terminal === "session"));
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
