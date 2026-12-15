import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import type { JsonlAdapter } from './adapter.js'
import type { Window } from './plan.js'

export const MAX_RECORD_BYTES = 64 * 1024 * 1024
export type WindowInput = {
  start: number
  body: Buffer
  dropped?: { kind: string; rule: string; bytes: number }
  skipped?: { offset: number; bytes: number; lines: number }
} | null | { kind: 'retry-locally' }

// A worker finishes encoding one window before it reads the next. Reuse its
// input buffer so old windows don't accumulate between garbage collections.
let workerBuffer: Buffer | undefined

function readAt(fd: number, position: number, length: number, data: Buffer = Buffer.allocUnsafe(length)): Buffer {
  let used = 0
  while (used < length) {
    const n = readSync(fd, data, used, length - used, position + used)
    if (!n) throw new Error('File shrank during read')
    used += n
  }
  return data
}

export function readWindow({ source, start, end }: Window, parallel: boolean, adapter: JsonlAdapter): WindowInput {
  const fd = openSync(source.path, 'r')
  try {
    const file = fstatSync(fd)
    if (`${file.dev}:${file.ino}` !== source.inode || file.size < source.size) {
      throw new Error('File changed during read')
    }
    const base = start === source.offset ? start : start - 1
    const length = end - base
    if (parallel && (!workerBuffer || workerBuffer.length < length)) {
      workerBuffer = Buffer.allocUnsafe(length + 1024 * 1024)
    }
    const storage = parallel ? workerBuffer : undefined
    const input = readAt(fd, base, length, storage?.subarray(0, length))
    const first = base === start ? 0 : input.indexOf(10) + 1
    if (base !== start && first === 0) return null
    const body = input.subarray(first)
    if (!body.length || body[body.length - 1] === 10) return { start: base + first, body }
    const complete = body.lastIndexOf(10) + 1
    const partial = body.subarray(complete)
    const startByte = base + first
    const prefix = body.subarray(0, complete)
    const scratch = Buffer.allocUnsafe(64 * 1024)
    while (end < source.size) {
      const n = readSync(fd, scratch, 0, Math.min(scratch.length, source.size - end), end)
      if (!n) throw new Error('File shrank during read')
      const lf = scratch.subarray(0, n).indexOf(10)
      end += lf < 0 ? n : lf + 1
      if (lf < 0) continue
      const bytes = end - startByte - complete
      if (bytes > 1024 * 1024) {
        const kind = adapter.droppedKind(partial.length >= 80 ? partial : readAt(fd, startByte + complete, 80))
        if (kind) return { start: startByte, body: prefix, dropped: { ...kind, bytes } }
        if (bytes > MAX_RECORD_BYTES) {
          return { start: startByte, body: prefix, skipped: { offset: startByte + complete, bytes, lines: 1 } }
        }
        if (parallel) return { kind: 'retry-locally' }
      }
      const tail = end - startByte - body.length
      if (storage && storage.length >= length + tail) {
        if (tail === lf + 1) scratch.copy(storage, length, 0, tail)
        else readAt(fd, base + length, tail, storage.subarray(length))
        return { start: startByte, body: storage.subarray(first, length + tail) }
      }
      const joined = tail === lf + 1 ? Buffer.concat([body, scratch.subarray(0, tail)]) : readAt(fd, startByte, end - startByte)
      return { start: startByte, body: joined }
    }
    return { start: startByte, body: prefix }
  } finally {
    closeSync(fd)
  }
}
