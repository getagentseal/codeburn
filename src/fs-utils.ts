import { readFile, stat } from 'fs/promises'
import { readFileSync, statSync, createReadStream, openSync, readSync, closeSync } from 'fs'
import { pipeline, type Readable } from 'stream'
import zlib from 'zlib'

// Hard cap well below V8's 512 MB string limit. Callers that need line-by-line
// processing should use readSessionLines(), which avoids materializing the
// whole file and can return large lines as Buffers.
export const MAX_SESSION_FILE_BYTES = 128 * 1024 * 1024
export const LARGE_STREAM_LINE_BYTES = 32 * 1024

// Line-by-line streaming has bounded memory (one line at a time) and is not
// constrained by V8's string limit, so it can safely handle multi-GB session
// files. Heavy Codex sessions routinely reach several GB (image-heavy compacted
// turns), so the cap is generous and exists only to guard against truly
// pathological inputs. When a file IS skipped, notice() surfaces it (always on,
// not verbose-gated) so a dropped session never silently understates usage.
export const MAX_STREAM_SESSION_FILE_BYTES = 4 * 1024 * 1024 * 1024

function verbose(): boolean {
  return process.env.CODEBURN_VERBOSE === '1'
}

function warn(msg: string): void {
  if (verbose()) process.stderr.write(`codeburn: ${msg}\n`)
}

// zstd is built into node:zlib from the 22.15 floor.
const MAX_ZSTD_HEAD_DECODED_BYTES = 64 * 1024 * 1024

/** Reads a file's text, decompressing a `.zst` file on the fly. */
export function createTextReadStream(filePath: string, options?: { start?: number; end?: number }): Readable {
  if (!filePath.endsWith('.zst')) return createReadStream(filePath, options)
  const raw = createReadStream(filePath, options)
  // pipeline, not pipe: a read error has to fail the decoder too, or its
  // consumer waits forever.
  return pipeline(raw, zlib.createZstdDecompress(), () => {})
}

/** Up to `maxBytes` of a file's text from its start; for a `.zst` file only the compressed head is read. */
export function readTextHeadSync(filePath: string, maxBytes: number): Buffer {
  const fd = openSync(filePath, 'r')
  let head: Buffer
  try {
    const buf = Buffer.alloc(maxBytes)
    head = buf.subarray(0, readSync(fd, buf, 0, maxBytes, 0))
  } finally {
    closeSync(fd)
  }
  if (!filePath.endsWith('.zst') || head.length === 0) return head
  // ZSTD_e_continue decodes a cut-off frame as far as it goes instead of
  // rejecting it as truncated; a head that inflates past the cap is retried
  // with less input.
  for (;;) {
    try {
      return zlib.zstdDecompressSync(head, {
        finishFlush: zlib.constants.ZSTD_e_continue,
        maxOutputLength: MAX_ZSTD_HEAD_DECODED_BYTES,
      }).subarray(0, maxBytes)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ERR_BUFFER_TOO_LARGE' || head.length < 2) throw err
      head = head.subarray(0, head.length >> 1)
    }
  }
}

// Always surfaced (not verbose-gated): dropping an entire session file silently
// understates reported usage with no signal, so oversize skips use this.
function notice(msg: string): void {
  process.stderr.write(`codeburn: ${msg}\n`)
}

/// A feature that reads session logs straight from disk, not from the notebook,
/// names itself here once per read so a notebook-only run can count it as
/// raw-source:<caller>. Nothing listens until a sink is set (the only-mode
/// tripwire's noteRawSource), and a sink can never break the read.
let rawSourceSink: ((caller: string) => void) | undefined

export function setRawSourceSink(sink: ((caller: string) => void) | undefined): void {
  rawSourceSink = sink
}

export function noteRawSource(caller: string): void {
  if (!rawSourceSink) return
  try { rawSourceSink(caller) } catch { /* counting only */ }
}

export async function readSessionFile(
  filePath: string,
  encoding: BufferEncoding = 'utf-8'
): Promise<string | null> {
  let size: number
  try {
    size = (await stat(filePath)).size
  } catch (err) {
    warn(`stat failed for ${filePath}: ${(err as NodeJS.ErrnoException).code ?? 'unknown'}`)
    return null
  }

  if (size > MAX_SESSION_FILE_BYTES) {
    warn(`skipped oversize file ${filePath} (${size} bytes > cap ${MAX_SESSION_FILE_BYTES})`)
    return null
  }

  try {
    return await readFile(filePath, encoding)
  } catch (err) {
    warn(`read failed for ${filePath}: ${(err as NodeJS.ErrnoException).code ?? 'unknown'}`)
    return null
  }
}

export function readSessionFileSync(filePath: string): string | null {
  let size: number
  try {
    size = statSync(filePath).size
  } catch (err) {
    warn(`stat failed for ${filePath}: ${(err as NodeJS.ErrnoException).code ?? 'unknown'}`)
    return null
  }

  if (size > MAX_SESSION_FILE_BYTES) {
    warn(`skipped oversize file ${filePath} (${size} bytes > cap ${MAX_SESSION_FILE_BYTES})`)
    return null
  }

  try {
    return readFileSync(filePath, 'utf-8')
  } catch (err) {
    warn(`read failed for ${filePath}: ${(err as NodeJS.ErrnoException).code ?? 'unknown'}`)
    return null
  }
}

export type SessionLine = string | Buffer

type ReadSessionLinesOptions = {
  largeLineAsBuffer?: boolean
  largeLineThresholdBytes?: number
  startByteOffset?: number
  // Read no further than this byte (exclusive): a log that is being written is read as it was at a stat.
  endByteOffset?: number
  // unterminatedLineEnd is set to the end of a last line that has no newline
  // yet, just before it is yielded.
  byteOffsetTracker?: { lastCompleteLineOffset: number; unterminatedLineEnd?: number }
  maxBytes?: number
}

export function readSessionLines(
  filePath: string,
  shouldSkipHead?: (head: string) => boolean,
  options?: ReadSessionLinesOptions & { largeLineAsBuffer?: false },
): AsyncGenerator<string>
export function readSessionLines(
  filePath: string,
  shouldSkipHead?: (head: string) => boolean,
  options?: ReadSessionLinesOptions & { largeLineAsBuffer: true },
): AsyncGenerator<SessionLine>
export async function* readSessionLines(
  filePath: string,
  shouldSkipHead?: (head: string) => boolean,
  options: ReadSessionLinesOptions = {},
): AsyncGenerator<SessionLine> {
  let size: number
  try {
    size = (await stat(filePath)).size
  } catch (err) {
    warn(`stat failed for ${filePath}: ${(err as NodeJS.ErrnoException).code ?? 'unknown'}`)
    return
  }

  const maxBytes = options.maxBytes ?? MAX_STREAM_SESSION_FILE_BYTES
  if (size > maxBytes) {
    notice(
      `skipped oversize session ${filePath} (${size} bytes > cap ${maxBytes}); its usage is NOT counted`,
    )
    return
  }

  const stream = createTextReadStream(
    filePath,
    options.startByteOffset !== undefined || options.endByteOffset !== undefined
      ? {
        ...(options.startByteOffset !== undefined ? { start: options.startByteOffset } : {}),
        ...(options.endByteOffset !== undefined ? { end: options.endByteOffset - 1 } : {}),
      }
      : undefined,
  )
  const SKIP_HEAD = 2048
  const largeLineThreshold = options.largeLineThresholdBytes ?? LARGE_STREAM_LINE_BYTES
  const formatLine = (buf: Buffer, lineLen: number, head?: string): SessionLine => {
    if (options.largeLineAsBuffer && lineLen > largeLineThreshold) return buf
    return head !== undefined && lineLen <= SKIP_HEAD ? head : buf.toString('utf-8')
  }
  let parts: Buffer[] = []
  let len = 0
  let skipping = false
  let headChecked = false
  let chunkBase = options.startByteOffset ?? 0
  const tracker = options.byteOffsetTracker

  try {
    for await (const raw of stream) {
      const chunk = raw as Buffer
      let pos = 0

      while (pos < chunk.length) {
        const nl = chunk.indexOf(0x0a, pos)

        if (skipping) {
          if (nl === -1) {
            pos = chunk.length
          } else {
            if (tracker) tracker.lastCompleteLineOffset = chunkBase + nl + 1
            skipping = false
            pos = nl + 1
          }
          continue
        }

        if (nl !== -1) {
          if (pos < nl) {
            parts.push(chunk.subarray(pos, nl))
            len += nl - pos
          }
          pos = nl + 1
          if (tracker) tracker.lastCompleteLineOffset = chunkBase + pos

          if (len === 0) {
            parts = []
            headChecked = false
            continue
          }

          const buf = parts.length === 1 ? parts[0]! : Buffer.concat(parts, len)
          const lineLen = len
          parts = []
          len = 0
          headChecked = false

          if (shouldSkipHead) {
            const head = lineLen > SKIP_HEAD
              ? buf.subarray(0, SKIP_HEAD).toString('utf-8')
              : buf.toString('utf-8')
            if (shouldSkipHead(head)) continue
            yield formatLine(buf, lineLen, head)
          } else {
            yield formatLine(buf, lineLen)
          }
        } else {
          const slice = chunk.subarray(pos)
          parts.push(slice)
          len += slice.length
          pos = chunk.length

          // Mid-line skip: once we have enough bytes to check the head,
          // enter scanning mode — just look for \n without accumulating.
          if (shouldSkipHead && !headChecked && len >= SKIP_HEAD) {
            headChecked = true
            const headBuf = parts.length === 1
              ? parts[0]!.subarray(0, SKIP_HEAD)
              : Buffer.concat(parts, len).subarray(0, SKIP_HEAD)
            if (shouldSkipHead(headBuf.toString('utf-8'))) {
              skipping = true
              parts = []
              len = 0
            }
          }
        }
      }
      chunkBase += chunk.length
    }

    if (!skipping && len > 0) {
      if (tracker) tracker.unterminatedLineEnd = chunkBase
      const buf = parts.length === 1 ? parts[0]! : Buffer.concat(parts, len)
      const lineLen = len
      if (shouldSkipHead) {
        const head = lineLen > SKIP_HEAD
          ? buf.subarray(0, SKIP_HEAD).toString('utf-8')
          : buf.toString('utf-8')
        if (!shouldSkipHead(head)) {
          yield formatLine(buf, lineLen, head)
        }
      } else {
        yield formatLine(buf, lineLen)
      }
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? 'unknown'
    // A truncated .zst decodes up to the damage and would pass for a whole session.
    if (filePath.endsWith('.zst')) notice(`could not fully decompress ${filePath} (${code}); usage after the damaged part is NOT counted`)
    else warn(`stream read failed for ${filePath}: ${code}`)
  } finally {
    stream.destroy()
  }
}

/// Whether a line readSessionLines yielded may be folded, given what it parsed
/// into. A last line still missing its newline is folded only when it parsed
/// into an object or array, which no later bytes can extend into a different
/// valid line, and the tracker's resume offset then moves past it. A bare
/// scalar (`1` can still become `123`) is left to be re-read whole.
export function foldParsedLine(tracker: { lastCompleteLineOffset: number; unterminatedLineEnd?: number }, parsed: unknown): boolean {
  if (tracker.unterminatedLineEnd === undefined) return true
  if (typeof parsed !== 'object' || parsed === null) return false
  tracker.lastCompleteLineOffset = tracker.unterminatedLineEnd
  return true
}

// Metadata syscalls (readdir/stat) issued one-at-a-time leave the OS idle
// between them: on a 21k-file corpus the discovery sweep spent most of its wall
// clock waiting rather than working. Results are returned in input order so
// callers keep their deterministic, order-sensitive downstream processing.
export const FS_SCAN_CONCURRENCY = 32

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length)
  let idx = 0
  const run = async (): Promise<void> => {
    while (idx < items.length) {
      const current = idx++
      out[current] = await worker(items[current]!, current)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run))
  return out
}
