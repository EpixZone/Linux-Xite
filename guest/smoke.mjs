// Exercise the built module and Linux image without a running node. The mock
// only implements EVX exchanges. All commands run in the real guest shell.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const module = new WebAssembly.Module(readFileSync('build/linux.wasm'))
const image = readFileSync('build/Image')
assert.deepEqual(WebAssembly.Module.imports(module), [
  { module: 'evx', name: 'call', kind: 'function' },
])

const clone = 'epix1x8g58j92atv2qt8g3akakh6vufu95ps2v9vvfs'
const probes = []
const commands = [
  'cat /proc/version',
  'echo shell-test > /tmp/proof',
  'cat /tmp/proof | grep shell',
  'ping -c 2 example.org',
  'ping ' + clone,
  'ping denied.example || echo failed',
  "ping 'bad/target'",
  'ping -c 999 example.org',
  'sleep 10 && echo complete',
  'poweroff',
]
let output = ''
let offset = 0
let calls = 0
let idle = 0
let queued = false
let interrupted = false

function exchange(req) {
  assert.ok(++calls < 2000, 'unexpected busy loop')
  switch (req.op) {
    case 'program.read': {
      assert.equal(req.offset, offset)
      const chunk = image.subarray(offset, offset + 3000)
      offset += chunk.length
      return { ok: true, data_b64: chunk.toString('base64'), bytes: chunk.length }
    }
    case 'terminal.io': {
      assert.match(req.output, /^(?:[a-f0-9]{2}){0,3000}$/)
      assert.ok(req.wait_ms >= 0 && req.wait_ms <= 250)
      if (req.wait_ms) idle++
      output += Buffer.from(req.output, 'hex').toString('ascii')
      // Queue the first command during UART setup to exercise typeahead.
      let input = ''
      if (!queued) {
        input = 'uname -m\r'
        queued = true
      }
      if (req.wait_ms && !interrupted && output.includes('sleep 10 && echo complete')) {
        input = '\x03'
        interrupted = true
      }
      if (req.output && output.endsWith('root@linux:~# ') &&
          output.includes('\r\nriscv32\r\n') && commands.length) {
        input = commands.shift() + '\r'
      }
      return { input: Buffer.from(input).toString('hex'), ok: true }
    }
    case 'network.ping':
      probes.push(req.host)
      if (req.host === 'denied.example') return { error: 'network denied', ok: false }
      return { micros: 12345, ok: true }
    default:
      assert.fail('Unexpected operation ' + req.op)
  }
}

const instance = new WebAssembly.Instance(module, { evx: {
  call(req, len, out, cap) {
    assert.ok(len > 0 && len <= 8192)
    assert.equal(cap, 4096)
    const memory = Buffer.from(instance.exports.memory.buffer)
    const reply = exchange(JSON.parse(memory.toString('ascii', req, req + len)))
    const bytes = Buffer.from(JSON.stringify(reply))
    assert.ok(bytes.length <= cap)
    return bytes.copy(memory, out)
  },
} })
assert.equal(instance.exports.run(), 0)
assert.equal(offset, image.length)
assert.equal(commands.length, 0)
assert.match(output, /Linux version 6\.1\.14 .*riscv32/)
assert.match(output, /\r\nshell-test\r\n/)
assert.match(output, /reply from example\.org: seq=2 time=12\.345 ms/)
assert.ok(output.includes('reply from ' + clone))
assert.match(output, /ping: network denied\r\n1 transmitted, 0 received\r\nfailed/)
assert.equal(output.match(/Usage: ping/g)?.length, 2)
assert.ok(interrupted)
assert.doesNotMatch(output, /\r\ncomplete\r\n/)
assert.match(output, /Power down/)
assert.deepEqual(probes, ['example.org', 'example.org', clone, 'denied.example'])
assert.ok(idle > 0)
const denied = new WebAssembly.Instance(module, { evx: { call: () => -1 } })
assert.equal(denied.exports.run(), 1)
console.log('Linux boot, shell, pipes, file I/O, ping broker, denial and poweroff passed')
