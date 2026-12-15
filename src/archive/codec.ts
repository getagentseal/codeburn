import zlib from 'node:zlib'
import type { FrameInput } from './schema.js'

const decoder = new TextDecoder('utf-8', { fatal: true })

export const compression = typeof zlib.zstdCompressSync === 'function' ? 'zstd' : 'gzip'

export function compress(data: Buffer): Buffer {
  return compression === 'zstd'
    ? zlib.zstdCompressSync(data, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 1 } })
    : zlib.gzipSync(data, { level: 1 })
}

export function decompress(data: Uint8Array, codec: 'zstd' | 'gzip'): Buffer {
  return codec === 'zstd' ? zlib.zstdDecompressSync(data) : zlib.gunzipSync(data)
}

export class FrameEncoder {
  private lines: (string | Buffer)[] = []
  private bytes = 0

  add(line: string | Buffer) {
    const bytes = Buffer.byteLength(line) + 1
    this.lines.push(line)
    this.bytes += bytes
    return bytes
  }

  finish() {
    if (!this.lines.length) return Buffer.alloc(0)
    const data = Buffer.allocUnsafe(this.bytes)
    let offset = 0
    for (const line of this.lines) {
      offset += typeof line === 'string' ? data.write(line, offset) : line.copy(data, offset)
      data[offset++] = 10
    }
    return compress(data)
  }
}

export function decode({ data, compression }: Pick<FrameInput, 'data' | 'compression'>): string[] {
  if (!data.length) return []
  const raw = decompress(data, compression)
  if (!raw.length) return []
  if (raw.at(-1) !== 10) throw new Error('Unterminated archive frame')
  return decoder.decode(raw.subarray(0, -1)).split('\n')
}
