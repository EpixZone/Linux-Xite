// Exercise the real guest archive through a disposable host backing store.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const module = new WebAssembly.Module(readFileSync("build/linux.wasm"));
const image = readFileSync("build/Image");
let saved = Buffer.alloc(0);

function run(commands, persistent, requestShutdown) {
  let output = "";
  let pending = Buffer.alloc(0);
  let calls = 0;
  let stopped = false;
  function exchange(req) {
    assert.ok(++calls < 5000, output);
    if (req.op === "program.read") {
      const bytes = image.subarray(req.offset, req.offset + 3000);
      return { ok: true, data_b64: bytes.toString("base64"), bytes: bytes.length };
    }
    if (req.op === "terminal.io") {
      output += Buffer.from(req.output, "hex").toString("utf8");
      let input = "";
      if (req.output && /(root@linux:~# )$/.test(output) && commands.length) {
        input = commands.shift() + "\r";
      } else if (req.wait_ms && !commands.length && requestShutdown) {
        stopped = true;
      }
      return { ok: true, input: Buffer.from(input).toString("hex") };
    }
    assert.equal(req.op, "terminal.storage");
    const op = req.operation;
    if (op.action === "status") return { ok: true, enabled: persistent, shutdown: stopped };
    assert.ok(persistent);
    if (op.action === "read") {
      const bytes = saved.subarray(op.offset, op.offset + 2048);
      return { ok: true, data_b64: bytes.toString("base64"), bytes: bytes.length };
    }
    if (op.action === "begin") pending = Buffer.alloc(0);
    if (op.action === "append") {
      assert.equal(op.offset, pending.length);
      pending = Buffer.concat([pending, Buffer.from(op.data_b64, "base64")]);
    }
    if (op.action === "commit") {
      assert.equal(op.bytes, pending.length);
      saved = pending;
    }
    return { ok: true, bytes: pending.length };
  }
  const instance = new WebAssembly.Instance(module, { evx: {
    call(req, len, out) {
      const memory = Buffer.from(instance.exports.memory.buffer);
      const reply = exchange(JSON.parse(memory.toString("utf8", req, req + len)));
      return Buffer.from(JSON.stringify(reply)).copy(memory, out);
    }
  } });
  assert.equal(instance.exports.run(), 0, output);
  assert.equal(commands.length, 0, output);
  assert.doesNotMatch(output, /Persistent storage could not complete/);
  return output;
}

run(["mkdir notes && printf 'file survived\\n' > notes/proof && chmod 755 notes/proof",
  "ln -s notes/proof linked"], true, true);
assert.ok(saved.includes(Buffer.from("file survived")), "the guest did not save the file");
assert.match(run(["cat linked && test -x notes/proof && echo restored", "poweroff"], true),
  /\r\nfile survived\r\nrestored/);
assert.match(run(["test ! -e notes/proof && echo fresh", "poweroff"], false), /\r\nfresh/);
console.log("Persistent files, modes and symlinks restored after Stop, with a fresh temporary home");
