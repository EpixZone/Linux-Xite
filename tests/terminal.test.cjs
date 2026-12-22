"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { join } = require("node:path");
const { chromium } = require("playwright");

const { legacy: address, hybrid } = require("./addresses.cjs");

async function open(t, { wrapper = "http://localhost", content = wrapper, server = { version: "0.7.3" }, owned = false, xite = address } = {}) {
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
        case "wrapperGetLocalStorage": return respond(window.preferences || null);
        case "wrapperSetLocalStorage":
          window.preferences = params;
          return respond(null);
        case "evxInspect": return respond({ host: { terminal_options: true, terminal_resources: !window.legacy } });
        case "evxResumeTerminal": return respond(window.resume || null);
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
  }, { address: xite, content, server, owned });
  const frame = page.frameLocator("iframe");
  await frame.locator("#status").filter({ hasText: /Stopped|Offline|Update required/ }).waitFor({ timeout: 5000 });
  const grant = () => page.evaluate(() => { window.grant = { granted: true, terminal: "session", wall_seconds: 300 }; });
  return { page, frame, grant };
}

for (const xite of [address, hybrid]) {
  const local = xite === hybrid ? xite : "epix-" + xite;
  const native = `https://${xite}.content.epix`;
  for (const [mode, wrapper, content] of [
    ["Epix Browser", `https://${xite}.epix`, native],
    ["bare address", `https://${xite}`, native],
    ["local node", "http://127.0.0.1:42222", `http://${local}.localhost:42222`]
  ]) {
    test(`${mode} connects the ${xite.length}-character Xite to its own approval prompt`, async t => {
      const { page, frame } = await open(t, { xite, wrapper, content });
      assert.equal(await frame.locator("#copy").getAttribute("data-address"), xite);
      await frame.locator("#boot").click({ timeout: 3000 });
      await frame.getByText(/Boot cancelled/).waitFor();
      const commands = await page.evaluate(() => calls.map(c => c.cmd));
      assert.deepEqual(commands.filter(cmd => cmd.startsWith("evx")), ["evxResumeTerminal", "evxRequest"]);
    });
  }
}

test("a hybrid Xite rejects a local wrapper on a different port", async t => {
  const { page, frame } = await open(t, {
    wrapper: "http://localhost:42223", content: `http://${hybrid}.localhost:42222`, xite: hybrid
  });
  assert.equal(await frame.locator("#status").innerText(), "Offline");
  assert.deepEqual(await page.evaluate(() => calls), []);
});

test("an invalid hybrid checksum cannot reach EVX", async t => {
  const { page, frame } = await open(t, { xite: hybrid.slice(0, -1) + "q" });
  assert.equal(await frame.locator("#status").innerText(), "Offline");
  assert.ok(await frame.locator("#boot").isDisabled());
  assert.ok(!await page.evaluate(() => calls.some(c => c.cmd.startsWith("evx"))));
  const invalid = [
    address.slice(0, -1) + "q", hybrid.toUpperCase(), hybrid.slice(0, -1), hybrid + "p",
    "epix1qyqszqgpqyqszqgpqyqszqgpqyqszqgpjyl809", // 20-byte Bech32m
    "epix18c9p9yndy6yrnjweq98t7yv7629xvauesc08vg9uykh7eye4adz3d79wfp" // nonzero padding
  ];
  assert.ok(!await frame.locator("body").evaluate((_, values) => values.some(isXiteAddress), invalid));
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
  const { page, frame } = await open(t, { server: { version: "v0.7.2" } });
  const popup = frame.getByRole("dialog", { name: "EpixNet update required" });
  assert.ok(await popup.isVisible());
  assert.match(await popup.innerText(), /won’t run on EpixNet v0\.7\.2\.\s+Upgrade to v0\.7\.3 or later/);
  await popup.getByRole("button", { name: "Close" }).click();
  assert.ok(await popup.isHidden());
  assert.match(await frame.locator("#boot-hint").innerText(), /Upgrade to EpixNet v0\.7\.3/);
  for (const version of ["0.6.12", "0.7.0", "0.7.1", "0.7.2", "0.7.3-rc.1"]) {
    await reconnect(page, frame, { version });
    assert.ok(await popup.isHidden());
    assert.ok(await frame.locator("#boot").isDisabled());
    assert.ok(await frame.locator("#restart").isDisabled());
  }
  assert.ok(!await page.evaluate(() => calls.some(c => c.cmd.startsWith("evx"))));
  await reconnect(page, frame, { version: "0.7.3" });
  assert.ok(await frame.locator("#boot").isEnabled());
  await frame.locator("#boot").click();
  await frame.getByText(/Boot cancelled/).waitFor();
});

test("newer releases and unknown versions never get a false upgrade popup", async t => {
  const { page, frame } = await open(t);
  for (const version of ["v0.7.3", "0.7.3+build.35", "0.7.4", "0.7.10", "0.10.0", "1.0.0"]) {
    await reconnect(page, frame, { version });
    assert.ok(await frame.locator("#boot").isEnabled());
    assert.ok(await frame.locator("#upgrade").isHidden());
    assert.doesNotMatch(await frame.locator("#boot-hint").innerText(), /verify the version/);
  }
  for (const server of [{}, { version: "dev" }, { error: "unavailable" }]) {
    await reconnect(page, frame, server);
    assert.ok(await frame.locator("#upgrade").isHidden());
    assert.match(await frame.locator("#boot-hint").innerText(), /requires EpixNet v0\.7\.3/);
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

test("a quiet boot shows elapsed time until the terminal has output and takes focus", async t => {
  const { page, frame, grant } = await open(t);
  await grant();
  await page.evaluate(() => { window.reply = { output: "\r\n" }; });
  await frame.locator("#boot").click();
  const splash = frame.locator("#booting");
  await splash.waitFor();
  assert.equal(await frame.locator("#status").innerText(), "Booting");
  assert.ok(await frame.getByRole("heading", { name: "Booting Linux…" }).isVisible());
  assert.ok(await frame.locator("#boot-note").isHidden());
  assert.ok(await frame.locator("#stop").isEnabled());
  assert.ok(await frame.locator("#settings").isDisabled());
  assert.ok(await frame.locator("#keys").isHidden());
  assert.equal(await frame.locator(".xterm").count(), 0);
  await frame.locator("#elapsed").filter({ hasNotText: "0:00" }).waitFor({ timeout: 5000 });
  assert.notEqual(await frame.locator("#remaining").innerText(), "5:00");

  await page.evaluate(() => { window.reply = { output: "Linux.epix\r\nroot@linux:~# " }; });
  await frame.locator(".xterm-rows").getByText(/root@linux/).first().waitFor();
  await page.evaluate(() => { window.reply = null; });
  assert.ok(await splash.isHidden());
  assert.equal(await frame.locator("#status").innerText(), "Running");
  await page.keyboard.type("uname");
  await page.waitForFunction(() => calls.map(c => c.params?.input).join("") === "uname");
});

test("a slow unlimited boot remains visible and stoppable on small screens", async t => {
  const { page, frame } = await open(t);
  await page.setViewportSize({ width: 320, height: 500 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await frame.locator("#runtime").selectOption("infinite");
  await page.evaluate(() => {
    window.grant = { granted: true, terminal: "long", unlimited_runtime: true };
    window.reply = { output: "" };
  });
  await frame.locator("#boot").click();
  await frame.locator("#booting").waitFor();
  assert.ok(await frame.locator("#remaining").isHidden());
  assert.equal(await frame.locator(".boot-track").evaluate(e => getComputedStyle(e, "::before").animationName), "none");
  await frame.locator("#elapsed").filter({ hasNotText: "0:00" }).waitFor({ timeout: 5000 });
  await frame.locator("#expand").click();
  assert.ok(await frame.locator("#boot-title").isVisible());
  await frame.locator("#stop").click();
  await frame.locator("#boot:enabled").waitFor();
  assert.ok(await frame.locator("#booting").isHidden());
  assert.equal(await frame.locator("#status").innerText(), "Stopped");
  assert.equal(await page.evaluate(() => calls.filter(c => c.cmd === "evxTerminal" && c.params.stop).length), 1);
});

test("startup failure leaves an actionable error and a resumed terminal skips the boot screen", async t => {
  const { page, frame, grant } = await open(t);
  await grant();
  await page.evaluate(() => { window.reply = { output: "" }; });
  await frame.locator("#boot").click();
  await frame.locator("#booting").waitFor();
  await page.evaluate(() => { window.reply = { done: true, message: "Worker unavailable" }; });
  await frame.getByText("Worker unavailable").waitFor();
  assert.ok(await frame.locator("#booting").isHidden());
  assert.ok(await frame.locator("#boot").isEnabled());

  await page.evaluate(() => send({ cmd: "wrapperClosedWebsocket" }));
  await frame.getByText("Offline", { exact: true }).waitFor();
  await page.evaluate(() => {
    window.reply = { output: "" };
    window.resume = { terminal: "restored", wall_seconds: 81, output: "previous output" };
    send({ cmd: "wrapperOpenedWebsocket" });
  });
  await frame.locator(".xterm-rows").getByText("previous output").waitFor();
  assert.ok(await frame.locator("#booting").isHidden());
  assert.equal(await frame.locator("#status").innerText(), "Running");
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
  assert.ok(await frame.getByText("Boot a BusyBox shell for up to 5 minutes.", {exact:true}).isVisible());
  assert.ok(await frame.getByText("Files disappear when the session ends.", {exact:true}).isVisible());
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
  await runtime.selectOption("timed");
  await storage.selectOption("temporary");
  assert.ok(await frame.locator("#welcome-description").isHidden());
  assert.doesNotMatch(await frame.locator(".machine-footer").innerText(), /Boot a BusyBox shell|Files disappear/);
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

test("the resource dialog saves validated limits for next boot and never changes a running guest", async t => {
  const { page, frame } = await open(t);
  const settings = frame.getByRole("button", { name: "Resource settings" });
  const dialog = frame.getByRole("dialog", { name: "Resource settings" });
  await settings.click();
  await dialog.getByLabel("Linux RAM").fill("130");
  await frame.locator("#save-settings").click();
  assert.ok(await dialog.isVisible());
  await dialog.getByLabel("Linux RAM").fill("96");
  await frame.locator("#cpu-seconds").fill("120");
  await frame.locator("#wall-seconds").fill("420");
  assert.ok(await frame.locator("#storage-mib").isDisabled());
  await frame.locator("#settings-storage").selectOption("persistent");
  await frame.locator("#storage-mib").fill("4");
  await frame.locator("#advanced-settings summary").click();
  assert.equal(await frame.locator("#memory-mib").inputValue(), "97");
  await frame.locator("#memory-mib").fill("128");
  await frame.locator("#rss-mib").fill("768");
  await frame.locator("#host-calls").fill("16384");
  await frame.locator("#call-seconds").fill("10");
  await frame.locator("#fuel-billions").fill("600");
  await frame.locator("#save-settings").click();
  assert.ok(await dialog.isHidden());
  await page.waitForFunction(() => window.preferences?.linuxSettings?.resources);
  await reconnect(page, frame, { version: "0.7.3" });
  assert.equal(await frame.locator("#ram-label").innerText(), "96 MiB RAM");
  assert.match(await frame.locator("#welcome-description").innerText(), /7 minutes/);
  assert.equal(await frame.locator("#storage").inputValue(), "persistent");
  await settings.click();
  await frame.locator("#reset-settings").click();
  await frame.locator("#cancel-settings").click();
  const mib = 1024 * 1024;
  const options = {
    unlimited_runtime: false, persistent_storage: true, guest_ram_bytes: 96 * mib,
    resource_limits: {
      memory_bytes: 128 * mib, fuel: 600_000_000_000, host_calls: 16384, storage_bytes: 4 * mib,
      wall_seconds: 420, host_call_seconds: 10, process_cpu_seconds: 120, process_rss_bytes: 768 * mib
    }
  };
  await page.evaluate(options => {
    window.grant = { granted: true, terminal: "session", wall_seconds: 420, ...options };
  }, options);
  await frame.locator("#boot").click();
  await frame.getByText("Running", { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => calls.find(c => c.cmd === "evxRequest").params.terminal_options), options);
  assert.ok(await settings.isDisabled());
  await frame.locator("#stop").click();
  await frame.locator("#restart").waitFor();
  await settings.click();
  await frame.locator("#reset-settings").click();
  await frame.locator("#save-settings").click();
  await page.evaluate(() => { window.grant = null; });
  await frame.locator("#restart").click();
  await frame.getByText(/Boot cancelled/).waitFor();
  const defaults = await page.evaluate(() => calls.filter(c => c.cmd === "evxRequest").at(-1).params.terminal_options);
  assert.equal(defaults.guest_ram_bytes, 32 * mib);
  assert.equal(defaults.resource_limits.memory_bytes, 64 * mib);
  assert.equal(defaults.resource_limits.storage_bytes, 0);
  assert.equal(defaults.resource_limits.wall_seconds, 300);
});

test("settings stay usable on narrow screens and require a compatible node", async t => {
  const { page, frame } = await open(t);
  await page.setViewportSize({ width: 320, height: 500 });
  await frame.locator("#runtime").selectOption("infinite");
  await frame.locator("#storage").selectOption("persistent");
  await reconnect(page, frame, { version: "0.7.3" });
  await frame.locator("#settings").click();
  assert.ok(await frame.locator("#wall-seconds").isDisabled());
  assert.ok(await frame.locator("#storage-mib").isEnabled());
  await frame.locator("#advanced-settings summary").click();
  for (const selector of ["#session-settings", "#resource-settings", ".settings-body", ".settings-actions"]) {
    assert.ok(await frame.locator(selector).evaluate(e => e.scrollWidth <= e.clientWidth), selector);
  }
  await frame.locator("#ram-mib").fill("48");
  await frame.locator("#save-settings").click();
  await page.evaluate(() => { window.legacy = true; });
  await frame.locator("#boot").click();
  await frame.getByText(/Update EpixNet to use custom resource settings/).waitFor();
  assert.equal(await page.evaluate(() => calls.filter(c => c.cmd === "evxRequest").length), 0);
  await frame.locator("#settings").click();
  await frame.locator("#reset-settings").click();
  await frame.locator("#save-settings").click();
  await frame.locator("#boot").click();
  await frame.getByText(/Boot cancelled/).waitFor();
  assert.deepEqual(await page.evaluate(() => calls.find(c => c.cmd === "evxRequest").params),
    { program: "linux", boot_intent: true });
});

test("a node cannot silently replace the chosen resources at boot", async t => {
  const { page, frame, grant } = await open(t);
  await frame.locator("#settings").click();
  await frame.locator("#ram-mib").fill("64");
  await frame.locator("#save-settings").click();
  await grant();
  await frame.locator("#boot").click();
  await frame.getByText("EpixNet did not start Linux with the selected settings.").waitFor();
  assert.deepEqual(await page.evaluate(() => calls.filter(c => c.cmd === "evxTerminal").map(c => c.params)),
    [{ terminal: "session", input: "", stop: true }]);
  assert.ok(await frame.locator("#settings").isEnabled());
  assert.ok(await frame.locator("#welcome").isVisible());
});

test("invalid drafts cannot leak into hidden limits or overwrite other Xite preferences", async t => {
  const { page, frame } = await open(t);
  await page.evaluate(() => {
    window.preferences = { theme: "dark", linuxSettings: { resources: { "ram-mib": 999 } } };
  });
  await reconnect(page, frame, { version: "0.7.3" });
  await frame.locator("#settings").click();
  assert.equal(await frame.locator("#ram-mib").inputValue(), "32");
  await frame.locator("#wall-seconds").fill("");
  await frame.locator("#settings-runtime").selectOption("infinite");
  await frame.locator("#settings-storage").selectOption("persistent");
  await frame.locator("#storage-mib").fill("999");
  await frame.locator("#settings-storage").selectOption("temporary");
  await frame.locator("#save-settings").click();
  await frame.locator("#resource-settings").waitFor({ state: "hidden" });
  await page.waitForFunction(() => calls.some(c => c.cmd === "wrapperSetLocalStorage"));
  const saved = await page.evaluate(() => window.preferences);
  assert.equal(saved.theme, "dark");
  assert.equal(saved.linuxSettings.resources["storage-mib"], 2);
  assert.equal(saved.linuxSettings.resources["wall-seconds"], 300);
  await frame.locator("#boot").click();
  await frame.getByText(/Boot cancelled/).waitFor();
  const options = await page.evaluate(() => calls.find(c => c.cmd === "evxRequest").params.terminal_options);
  assert.equal(options.resource_limits.wall_seconds, 300);
  assert.equal(options.unlimited_runtime, true);
  assert.equal(options.resource_limits.storage_bytes, 0);
});
