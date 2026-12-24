import { closeSync, openSync, readSync } from 'fs'

import { LARGE_STREAM_LINE_BYTES } from './fs-utils.js'
import { parseJsonlLine } from './parser.js'
import type { JournalEntry } from './types.js'

// The lines of one Claude Code log for the session view, each parsed once by JSON.parse. The reader of the usage goes over long lines by
// hand to keep memory low, which takes many times as long, and leaves out the output of tools, which is what the view is about.

/** Where a line stands in its log: its first byte and its length. */
export type LinePlace = readonly [start: number, length: number]

const BLOCK_BYTES = 8 * 1024 * 1024
/** Beyond this one line as a string takes more than a string can hold, or close to it. */
const MAX_LINE_BYTES = 64 * 1024 * 1024
const HEAD_BYTES = 320

/// What Claude Code writes beside the conversation: its requests as sent and copies of edited files, half of a long log. Nothing of them
/// is shown. Whose they are and when they were written counts, as with every line, and stands at the start.
const ASIDE = [
  /^\{"type":"(api-request)","sessionId":"([^"\\]*)","id":"[^"\\]*","timestamp":"([^"\\]*)",/,
  /^\{"type":"(api-request-shape)","sessionId":"([^"\\]*)","shapeHash":"[^"\\]*","timestamp":"([^"\\]*)",/,
  /^\{"type":"(api-request-blob)","sessionId":"([^"\\]*)","hash":"[^"\\]*","message":/,
  /^\{"type":"(file-history-snapshot)","messageId":"[^"\\]*","snapshot":/,
]

function aside(head: string): JournalEntry | undefined {
  if (!head.startsWith('{"type":"api-request') && !head.startsWith('{"type":"file-history')) return undefined
  for (const form of ASIDE) {
    const m = form.exec(head)
    if (m) return { type: m[1]!, ...(m[2] !== undefined && { sessionId: m[2] }), ...(m[3] !== undefined && { timestamp: m[3] }) }
  }
  return undefined
}

function parseLine(line: Buffer): JournalEntry | null {
  if (line.length > MAX_LINE_BYTES) return parseJsonlLine(line)
  try { return JSON.parse(line.toString('utf8')) as JournalEntry | null } catch { return null }
}

let idle: Buffer | undefined

/** Every line of a log in order. A line that is no JSON is left out, and so is what cannot be read any more. `counted` is the line as the
 * reader of the usage has it: of a long line he sees no prompt queued with a picture and counts output without usage in his own way. */
export function eachEntry(filePath: string, visit: (entry: JournalEntry, place: LinePlace, counted: JournalEntry) => void): void {
  let fd: number
  try { fd = openSync(filePath, 'r') } catch { return }
  let block = idle ?? Buffer.allocUnsafeSlow(BLOCK_BYTES)
  idle = undefined
  const line = (start: number, end: number, at: number) => {
    if (end === start) return
    const bytes = block.subarray(start, end)
    const entry = aside(bytes.toString('latin1', 0, HEAD_BYTES)) ?? parseLine(bytes)
    if (!entry) return
    const own = bytes.length > LARGE_STREAM_LINE_BYTES && (entry.type === 'assistant' || entry.type === 'attachment')
    visit(entry, [at, bytes.length], own ? parseJsonlLine(bytes) ?? entry : entry)
  }
  try {
    // `held` bytes of a line that goes on stand at the start of the block, which begins at byte `base` of the log.
    let held = 0
    let base = 0
    for (;;) {
      let read = 0
      try { read = readSync(fd, block, held, block.length - held, base + held) } catch { /* the lines up to here */ }
      const end = held + read
      let start = 0
      for (let next = block.indexOf(10, held); next >= 0 && next < end; next = block.indexOf(10, start)) {
        line(start, next, base + start)
        start = next + 1
      }
      if (read === 0) return line(start, end, base + start)
      held = end - start
      base += start
      if (held < block.length) block.copyWithin(0, start, end)
      else block = Buffer.concat([block], block.length * 2)
    }
  } finally {
    if (block.length <= BLOCK_BYTES) idle = block
    closeSync(fd)
  }
}

/** One line of a log again. */
export function entryAt(fd: number, [start, length]: LinePlace): JournalEntry | null {
  const line = Buffer.allocUnsafe(length)
  for (let done = 0; done < length;) {
    const read = readSync(fd, line, done, length - done, start + done)
    if (read === 0) return null
    done += read
  }
  return parseLine(line)
}
