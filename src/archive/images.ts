import { hash } from 'node:crypto'

const sha256 = (data: string | Buffer) => hash('sha256', data)
const base64Run = /[A-Za-z0-9+/_-]+={0,2}/g
const base64Block = /[A-Za-z0-9+/_-]{1024}/y

// Any run over 4096 characters, even with padding, covers a full aligned block.
function mayContainBinary(value: string) {
  for (let i = 0; i + 1024 <= value.length; i += 1024) {
    base64Block.lastIndex = i
    if (base64Block.test(value)) return true
  }
  return false
}

type BinarySignature = { mediaType: string; matches: (data: Buffer) => boolean }
const signatures: BinarySignature[] = [
  { mediaType: 'image/png', matches: data => data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) },
  { mediaType: 'image/jpeg', matches: data => data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff },
  { mediaType: 'image/gif', matches: data => data.subarray(0, 6).toString() === 'GIF87a' || data.subarray(0, 6).toString() === 'GIF89a' },
  { mediaType: 'image/webp', matches: data => data.subarray(0, 4).toString() === 'RIFF' && data.subarray(8, 12).toString() === 'WEBP' },
  { mediaType: 'image/bmp', matches: data => data.subarray(0, 2).toString() === 'BM' },
  { mediaType: 'image/tiff', matches: data => data.subarray(0, 4).equals(Buffer.from([0x49, 0x49, 0x2a, 0x00])) || data.subarray(0, 4).equals(Buffer.from([0x4d, 0x4d, 0x00, 0x2a])) },
  { mediaType: 'image/avif', matches: data => data.subarray(4, 12).toString() === 'ftypavif' },
  { mediaType: 'image/heic', matches: data => data.subarray(4, 12).toString().startsWith('ftypheic') || data.subarray(4, 12).toString().startsWith('ftypheix') || data.subarray(4, 12).toString().startsWith('ftyphevc') },
  { mediaType: 'application/x-elf', matches: data => data.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) },
  { mediaType: 'application/zstd', matches: data => data.subarray(0, 4).equals(Buffer.from([0x28, 0xb5, 0x2f, 0xfd])) },
  { mediaType: 'image/x-icon', matches: data => data.subarray(0, 4).equals(Buffer.from([0, 0, 1, 0])) },
  { mediaType: 'application/pdf', matches: data => data.subarray(0, 5).toString() === '%PDF-' },
  { mediaType: 'application/zip', matches: data => data[0] === 0x50 && data[1] === 0x4b && ((data[2] === 3 && data[3] === 4) || (data[2] === 5 && data[3] === 6) || (data[2] === 7 && data[3] === 8)) },
  { mediaType: 'application/gzip', matches: data => data[0] === 0x1f && data[1] === 0x8b },
  { mediaType: 'application/x-rar-compressed', matches: data => data.subarray(0, 6).toString() === 'Rar!\x1a\x07' },
  { mediaType: 'application/x-7z-compressed', matches: data => data.subarray(0, 6).equals(Buffer.from('377abcaf271c', 'hex')) },
  { mediaType: 'application/x-bzip2', matches: data => data.subarray(0, 3).toString() === 'BZh' },
  { mediaType: 'application/wasm', matches: data => data.subarray(0, 4).equals(Buffer.from([0, 0x61, 0x73, 0x6d])) },
]

export function image(data: string, mediaType: string) {
  const binary = Buffer.from(data, 'base64')
  return { type: 'image_stub', mediaType, bytes: binary.length, sha256: sha256(binary) }
}

export function stubBinaryRuns(value: string) {
  if (value.length <= 4096 || !mayContainBinary(value)) return value
  base64Run.lastIndex = 0
  let match: RegExpExecArray | null
  let last = 0
  let output: string[] | undefined
  while ((match = base64Run.exec(value))) {
    if (match[0].length <= 4096) continue
    const data = Buffer.from(match[0].slice(0, 32), 'base64')
    const signature = signatures.find(candidate => candidate.matches(data))
    if (!signature) continue
    output ??= []
    output.push(value.slice(last, match.index), JSON.stringify(image(match[0], signature.mediaType)))
    last = match.index + match[0].length
  }
  if (!output) return value
  output.push(value.slice(last))
  return output.join('')
}
