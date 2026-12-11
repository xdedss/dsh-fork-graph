import { StringDecoder } from 'node:string_decoder'
import { zstdDecompressSync } from 'node:zlib'

const CHUNK_BYTES = 64 * 1024
const MAX_BLOCK_BYTES = 128 * 1024
const FRAME_MAGIC = 0xfd2fb528
const SKIPPABLE_MAGIC = 0x184d2a50
const DICTIONARY_BYTES = [0, 1, 2, 4]
const CONTENT_SIZE_BYTES = [0, 2, 4, 8]

/** A bounded, positional reader. Each returned slice owns its backing chunk. */
class FrameReader {
  constructor(file, start, size, signal) {
    this.file = file
    this.offset = start
    this.size = size
    this.signal = signal
    this.chunk = Buffer.alloc(0)
    this.cursor = 0
  }

  async take(length) {
    if (length > this.size - this.offset) return undefined
    if (length <= this.chunk.length - this.cursor) {
      const start = this.cursor
      this.cursor += length
      this.offset += length
      return this.chunk.subarray(start, this.cursor)
    }

    const parts = []
    let remaining = length
    while (remaining > 0) {
      if (this.cursor === this.chunk.length) {
        this.signal.throwIfAborted()
        const chunk = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, this.size - this.offset))
        const { bytesRead } = await this.file.read(chunk, 0, chunk.length, this.offset)
        if (bytesRead === 0) return undefined
        this.chunk = chunk.subarray(0, bytesRead)
        this.cursor = 0
      }
      const count = Math.min(remaining, this.chunk.length - this.cursor)
      parts.push(this.chunk.subarray(this.cursor, this.cursor + count))
      this.cursor += count
      this.offset += count
      remaining -= count
    }
    return parts.length === 1 ? parts[0] : Buffer.concat(parts, length)
  }

  skip(length) {
    if (length > this.size - this.offset) return false
    this.offset += length
    this.cursor = Math.min(this.chunk.length, this.cursor + length)
    return true
  }
}

/** Walk zstd frame headers and block sizes so payload bytes cannot fake a boundary. */
async function nextFrame(reader) {
  const magicBytes = await reader.take(4)
  if (magicBytes === undefined) return undefined
  const magic = magicBytes.readUInt32LE()
  if (magic >= SKIPPABLE_MAGIC && magic <= SKIPPABLE_MAGIC + 15) {
    const size = await reader.take(4)
    return size !== undefined && reader.skip(size.readUInt32LE()) ? null : undefined
  }
  if (magic !== FRAME_MAGIC) return undefined
  const flags = await reader.take(1)
  if (flags === undefined) return undefined
  const descriptor = flags[0]
  if ((descriptor & 8) !== 0) return undefined
  const singleSegment = (descriptor & 32) !== 0
  const sizeFlag = descriptor >>> 6
  const contentBytes = sizeFlag === 0 && singleSegment ? 1 : CONTENT_SIZE_BYTES[sizeFlag]
  const headerBytes = (singleSegment ? 0 : 1) + DICTIONARY_BYTES[descriptor & 3] + contentBytes
  const header = await reader.take(headerBytes)
  if (header === undefined) return undefined
  const parts = [magicBytes, flags, header]
  while (true) {
    const block = await reader.take(3)
    if (block === undefined) return undefined
    const bits = block.readUIntLE(0, 3)
    const type = (bits >>> 1) & 3
    const size = bits >>> 3
    if (type === 3 || size > MAX_BLOCK_BYTES) return undefined
    const data = await reader.take(type === 1 ? 1 : size)
    if (data === undefined) return undefined
    parts.push(block, data)
    if ((bits & 1) !== 0) break
  }
  if ((descriptor & 4) !== 0) {
    const checksum = await reader.take(4)
    if (checksum === undefined) return undefined
    parts.push(checksum)
  }
  return Buffer.concat(parts)
}

/** Stop at the first incomplete frame and report the end of each complete one. */
export async function* logFrames(file, from, size, signal) {
  const reader = new FrameReader(file, from, size, signal)
  const decoder = new StringDecoder('utf8')
  while (reader.offset < size) {
    signal.throwIfAborted()
    const frame = await nextFrame(reader)
    if (frame === undefined) break
    let text = ''
    let lineBoundary
    if (frame !== null) {
      try {
        const decoded = zstdDecompressSync(frame)
        if (decoded.length > 0) lineBoundary = decoded.at(-1) === 10
        text = decoder.write(decoded)
      } catch {
        break
      }
    }
    yield { text, end: reader.offset, lineBoundary }
  }
}
