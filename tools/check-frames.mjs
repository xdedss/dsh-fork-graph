import assert from 'node:assert/strict'
import { zstdCompressSync, constants } from 'node:zlib'
import { logFrames } from '../session-log.js'

const zstd = (bytes) => zstdCompressSync(Buffer.from(bytes), { params: { [constants.ZSTD_c_checksumFlag]: 1 } })
const header = zstd('{"type":"session","origin":"subagent"}\n')
const large = Buffer.alloc(192 * 1024)
let state = 42
for (let index = 0; index < large.length; index += 1) {
  state = (Math.imul(state, 1664525) + 1013904223) | 0
  large[index] = state >>> 24
}
Buffer.from([0x28, 0xb5, 0x2f, 0xfd]).copy(large, 5000)
const frame = zstd(large)
const input = Buffer.concat([header, frame])
const signal = new AbortController().signal
let bytesRead = 0
const reader = {
  async read(buffer, offset, length, position) {
    const copied = input.copy(buffer, offset, position, Math.min(input.length, position + length))
    bytesRead += copied
    return { bytesRead: copied }
  },
}

for await (const result of logFrames(reader, 0, input.length, signal)) {
  assert.equal(result.text, '{"type":"session","origin":"subagent"}\n')
  assert.equal(result.end, header.length)
  break
}
assert.equal(bytesRead, 64 * 1024, 'classifying the header should have read only the first chunk')
const tail = await Array.fromAsync(logFrames(reader, header.length, input.length, signal))
assert.equal(tail.length, 1)
assert.equal(tail[0].end, input.length)
assert.equal(tail[0].text, large.toString('utf8'))
const torn = await Array.fromAsync(logFrames(reader, 0, input.length - 3, signal))
assert.equal(torn.length, 1)
assert.equal(torn[0].end, header.length)
console.log('FRAME CHECK OK — bounded header read, multi-block frame, checksum and torn tail')
