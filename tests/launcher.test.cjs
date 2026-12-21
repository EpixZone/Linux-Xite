"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { legacy, hybrid } = require("./addresses.cjs");

test("the launcher imports, verifies and opens only complete address-named ZIPs", { skip: process.platform === "win32" }, t => {
  const dir = mkdtempSync(join(tmpdir(), "linux-xite-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const server = join(dir, "epix-server");
  writeFileSync(server, '#!/bin/sh\nshift 2\necho "command $*"\n', { mode: 0o700 });
  writeFileSync(join(dir, "evx-worker"), "", { mode: 0o700 });
  function launch(file) {
    const bundle = join(dir, file);
    writeFileSync(bundle, "");
    return spawnSync("bash", [join(__dirname, "../scripts/start.sh"), bundle], {
      encoding: "utf8",
      env: { ...process.env, EPIX_SERVER: server, LINUX_EPIX_PROFILE: dir, LINUX_EPIX_PORT: "42232" }
    });
  }
  for (const address of [legacy, hybrid]) {
    const result = launch(address + ".zip");
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.stdout.trim().split("\n"), [
      "command importBundle " + join(dir, address + ".zip"),
      "command siteVerify " + address,
      "Profile " + dir,
      "Open http://127.0.0.1:42232/" + address + "/",
      "command " + address
    ]);
  }
  for (const file of [hybrid, legacy + "q.zip", hybrid.slice(0, -1) + ".zip", hybrid + "p.zip"]) {
    const result = launch(file);
    assert.equal(result.status, 1, file);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /signed starter ZIP/);
  }
});
