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
const hybrid = 'epix18c9p9yndy6yrnjweq98t7yv7629xvauesc08vg9uykh7eye4adzssg3m5n'
const destinations = [clone, hybrid]
const senders = [clone, hybrid, clone + 'x', hybrid + 'x']
const probes = []
const actions = []
const b64 = text => Buffer.from(text).toString('base64')
const incoming = b64('greeting\x1b[31m\nfrom another clone')
let listening = false
const commands = [
  'cat /proc/version',
  'echo shell-test > /tmp/proof',
  'cat /tmp/proof | grep shell',
  'ping -c 2 example.org',
  'ping ' + clone,
  'ping ' + hybrid,
  'ping denied.example || echo failed',
  "ping 'bad/target'",
  'ping -c 999 example.org',
  'net tcp example.org 1234 "hi there"',
  'net udp example.org 4321 ping',
  'net tcp example.org 1234 fail || echo offline',
  'net get "https://example.org/page?foo=bar"',
  'net send ' + clone + ' "hello peer"',
  'net send ' + hybrid + ' "hello peer"',
  'net listen',
  'net listen',
  'net listen || echo rejected-short',
  'net listen || echo rejected-long',
  'net udp example.org 65536 invalid',
  'net get \'https://example.org/"bad\' || echo blocked',
  'sleep 10 && echo complete',
  'poweroff',
]
let output = ''
let offset = 0
let calls = 0
let idle = 0
let queued = false
let interrupted = false

function terminalExchange(req) {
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

function socketExchange(req) {
  const udp = req.op === 'network.udp'
  const handle = udp ? 2 : 1
  if (req.action === 'open') {
    assert.equal(req.host, 'example.org')
    assert.equal(req.port, udp ? 4321 : 1234)
    return { ok: true, handle }
  }
  assert.equal(req.handle, handle)
  if (req.action === 'close') return { ok: true, bytes: 0 }
  if (req.action === 'send') {
    if (req.data_b64 === b64('fail')) return { ok: false, error: 'send denied' }
    assert.equal(req.data_b64, b64(udp ? 'ping' : 'hi there'))
    return { ok: true, bytes: udp ? 4 : 8 }
  }
  assert.equal(req.action, 'receive')
  assert.equal(req.wait_ms, 2000)
  const text = udp ? 'UDP datagram' : 'TCP response'
  return { ok: true, bytes: text.length, data_b64: b64(text), eof: false }
}

function peerExchange(req) {
  if (req.action === 'request') {
    assert.equal(req.address, destinations.shift())
    assert.equal(req.data_b64, b64('hello peer'))
    return { ok: true, data_b64: b64('peer reply'), bytes: 10 }
  }
  if (req.action === 'receive') {
    assert.equal(req.wait_ms, 1000)
    assert.ok(output.includes('Waiting for one EpixNet message'), 'listener must announce readiness before waiting')
    if (listening) return { ok: true, id: 123, address: senders.shift(), data_b64: incoming }
    listening = true
    return { ok: false, error: 'no message' }
  }
  assert.equal(req.action, 'reply')
  assert.equal(req.id, 123)
  assert.equal(req.data_b64, incoming)
  return { ok: true, bytes: Buffer.from(incoming, 'base64').length }
}

function exchange(req) {
  assert.ok(++calls < 2000, 'unexpected busy loop')
  if (req.action) actions.push(req.op + '.' + req.action)
  switch (req.op) {
    case 'program.read': {
      assert.equal(req.offset, offset)
      const chunk = image.subarray(offset, offset + 3000)
      offset += chunk.length
      return { ok: true, data_b64: chunk.toString('base64'), bytes: chunk.length }
    }
    case 'terminal.io':
      return terminalExchange(req)
    case 'network.ping':
      probes.push(req.host)
      if (req.host === 'denied.example') return { error: 'network denied', ok: false }
      return { micros: 12345, ok: true }
    case 'network.tcp':
    case 'network.udp':
      return socketExchange(req)
    case 'network.http':
      assert.equal(req.url, 'https://example.org/page?foo=bar')
      assert.equal(req.method, 'GET')
      assert.equal(req.data_b64, '')
      return { ok: true, status: 200, data_b64: b64('x'.repeat(2796) + 'body'), truncated: true }
    case 'epix.connect':
      return peerExchange(req)
    case "terminal.storage":
      return { ok: true, enabled: false, shutdown: false };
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
assert.ok(output.includes('reply from ' + hybrid))
assert.match(output, /ping: network denied\r\n1 transmitted, 0 received\r\nfailed/)
assert.equal(output.match(/Usage: ping/g)?.length, 2)
assert.equal(output.match(/Usage: net/g)?.length, 1)
assert.match(output, /\r\nTCP response\r\n/)
assert.match(output, /\r\nUDP datagram\r\n/)
assert.match(output, /net: send denied\r\noffline/)
assert.match(output, /HTTP 200 \(truncated\)\r\nx{2796}body/)
assert.match(output, /\r\nblocked\r\n/)
assert.match(output, /\r\npeer reply\r\n/)
assert.ok(output.includes('Echoed to ' + clone + '\r\ngreeting.[31m.from another clone\r\n'))
assert.ok(output.includes('Echoed to ' + hybrid + '\r\ngreeting.[31m.from another clone\r\n'))
assert.match(output, /net: exchange failed\r\nrejected-short/)
assert.match(output, /net: exchange failed\r\nrejected-long/)
assert.doesNotMatch(output, /\x1b\[31m/)
assert.deepEqual(actions, [
  'network.tcp.open', 'network.tcp.send', 'network.tcp.receive', 'network.tcp.close',
  'network.udp.open', 'network.udp.send', 'network.udp.receive', 'network.udp.close',
  'network.tcp.open', 'network.tcp.send', 'network.tcp.close',
  'epix.connect.request', 'epix.connect.request',
  'epix.connect.receive', 'epix.connect.receive', 'epix.connect.reply',
  'epix.connect.receive', 'epix.connect.reply',
  'epix.connect.receive', 'epix.connect.receive',
])
assert.ok(interrupted)
assert.doesNotMatch(output, /\r\ncomplete\r\n/)
assert.match(output, /Power down/)
assert.deepEqual(probes, ['example.org', 'example.org', clone, hybrid, 'denied.example'])
assert.ok(idle > 0)
// A malformed boot setting must fail before allocating any guest memory.
for (const guest_ram_bytes of [0, (32 << 20) - 1, (64 << 20) + 1, 129 << 20, 2 ** 32 + (32 << 20)]) {
  const invalid = new WebAssembly.Instance(module, { evx: {
    call(req, len, out) {
      const reply = Buffer.from(JSON.stringify({ ok: true, guest_ram_bytes, data_b64: '' }))
      return reply.copy(Buffer.from(invalid.exports.memory.buffer), out)
    },
  } })
  const before = invalid.exports.memory.buffer.byteLength
  assert.equal(invalid.exports.run(), 1)
  assert.equal(invalid.exports.memory.buffer.byteLength, before)
}
const denied = new WebAssembly.Instance(module, { evx: { call: () => -1 } })
assert.equal(denied.exports.run(), 1)
console.log('Linux boot, shell, files, ping, TCP, UDP, HTTP, peer messages, denial and poweroff passed')
