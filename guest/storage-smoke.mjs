// Exercise the real guest archive through a disposable host backing store.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const module = new WebAssembly.Module(readFileSync("build/linux.wasm"));
const image = readFileSync("build/Image");
const mib = 1024 * 1024;
let saved = Buffer.alloc(0);
let commits = 0;

function run(commands, persistent, requestShutdown, ramMiB, overflow = false) {
  let output = "";
  let pending, size;
  let calls = 0;
  let stopped = false;
  function exchange(req) {
    assert.ok(++calls < 5000, output);
    if (req.op === "program.read") {
      const bytes = image.subarray(req.offset, req.offset + 3000);
      const reply = { ok: true, data_b64: bytes.toString("base64"), bytes: bytes.length };
      if (!req.offset && ramMiB) reply.guest_ram_bytes = ramMiB * mib;
      return reply;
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
    if (op.action === "begin") {
      pending = Buffer.alloc(4 * mib);
      size = 0;
    }
    if (op.action === "append") {
      assert.equal(op.offset, size);
      const data = Buffer.from(op.data_b64, "base64");
      assert.ok(data.length <= 2048);
      if (size + data.length > pending.length) return { ok: false, error: "quota exceeded" };
      size += data.copy(pending, size);
    }
    if (op.action === "commit") {
      assert.equal(op.bytes, size);
      saved = pending.subarray(0, size);
      commits++;
    }
    return { ok: true, bytes: size };
  }
  const instance = new WebAssembly.Instance(module, { evx: {
    call(req, len, out, capacity) {
      const memory = Buffer.from(instance.exports.memory.buffer);
      const reply = exchange(JSON.parse(memory.toString("utf8", req, req + len)));
      const response = Buffer.from(JSON.stringify(reply));
      assert.ok(response.length <= capacity);
      return response.copy(memory, out);
    }
  } });
  const overhead = instance.exports.memory.buffer.byteLength;
  assert.ok(overhead <= mib);
  assert.equal(instance.exports.run(), overflow ? 3 : 0, output);
  assert.equal(instance.exports.memory.buffer.byteLength, overhead + (ramMiB ?? 32) * mib);
  assert.equal(commands.length, 0, output);
  if (!overflow) assert.doesNotMatch(output, /Persistent storage could not complete/);
  return output;
}

run(["mkdir notes && printf 'file survived\\n' > notes/proof && chmod 755 notes/proof",
  "ln -s notes/proof linked"], true, true);
assert.ok(saved.includes(Buffer.from("file survived")), "the guest did not save the file");
assert.match(run(["cat linked && test -x notes/proof && echo restored", "poweroff"], true),
  /\r\nfile survived\r\nrestored/);
assert.match(run(["test ! -e notes/proof && echo fresh", "poweroff"], false), /\r\nfresh/);
console.log("Persistent files, modes and symlinks restored after Stop, with a fresh temporary home");

// An unchanged periodic checkpoint skips the upload, while a changed file
// and the final shutdown each trigger a commit.
commits = 0;
run(["mkdir -p a/b/c/d/e/f/g/h/i/j/k && echo deep > a/b/c/d/e/f/g/h/i/j/k/deep",
  "epix-storage periodic; epix-storage periodic; echo changed > linked; epix-storage periodic",
  "poweroff"], true);
assert.equal(commits, 3);
assert.ok(saved.includes(Buffer.from("changed")));
assert.ok(saved.includes(Buffer.from("a/b/c/d/e/f/g/h/i/j/k/deep")));

function checkRam(output, ramMiB) {
  const totalKiB = Number(/MemTotal:\s+(\d+) kB/.exec(output)?.[1]);
  assert.ok(totalKiB > (ramMiB - 4) * 1024 && totalKiB < ramMiB * 1024, output);
}

checkRam(run(["grep MemTotal /proc/meminfo", "dd if=/dev/zero of=big bs=1024 count=3072"],
  true, true, 64), 64);
assert.ok(saved.length > 3 * mib && saved.length < 4 * mib);
const restored = run(["grep MemTotal /proc/meminfo", "wc -c < big", "poweroff"], true, false, 128);
checkRam(restored, 128);
assert.match(restored, /\r\n3145728\r\n/);
console.log("64 and 128 MiB Linux RAM, periodic checkpoints and 3 MiB file persistence passed");

const prior = saved;
run(["dd if=/dev/zero of=more bs=1024 count=1024"], true, true, 64, true);
assert.equal(saved, prior);
console.log("An oversized shutdown snapshot reports failure and preserves the last save");
