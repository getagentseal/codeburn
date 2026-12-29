import { randomBytes } from 'crypto'
import { open, readFile, rename, stat, unlink } from 'fs/promises'
import { readFileSync, statSync, createReadStream, openSync, readSync, closeSync } from 'fs'
import { pipeline, type Readable } from 'stream'
import zlib from 'zlib'

// Hard cap well below V8's 512 MB string limit. Callers that need line-by-line
// processing should use readSessionLines(), which avoids materializing the
// whole file and can return large lines as Buffers.
export const MAX_SESSION_FILE_BYTES = 128 * 1024 * 1024
export const LARGE_STREAM_LINE_BYTES = 32 * 1024
const READ_BLOCK_BYTES = 1024 * 1024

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

let bytesReadListener: ((bytes: number) => void) | null = null
/** Tells how much of the plain session files this thread reads, block by block. */
export function onBytesRead(listener: typeof bytesReadListener): void { bytesReadListener = listener }

/** A file's bytes from `start` in blocks of up to 1 MB. All blocks share one buffer, so each holds only until the
 * next is asked for. A stream takes new memory and a round trip for every 64 KB, which costs more than the reading. */
async function* readBlocks(filePath: string, start: number, size: number): AsyncGenerator<Buffer> {
  const file = await open(filePath, 'r')
  const read = (buffer: Buffer, position: number): Promise<{ buffer: Buffer; bytesRead: number }> => file.read(buffer, 0, buffer.length, position)
  // The next block is fetched while this one is worked on.
  let ahead: ReturnType<typeof read> | undefined
  try {
    const length = Math.min(READ_BLOCK_BYTES, Math.max(1, size - start))
    let { buffer, bytesRead } = await read(Buffer.allocUnsafeSlow(length), start), spare: Buffer | undefined
    for (let position = start; bytesRead > 0;) {
      position += bytesRead
      bytesReadListener?.(bytesRead)
      ahead = read(spare ?? Buffer.allocUnsafeSlow(position < size ? length : 1), position)
      yield buffer.subarray(0, bytesRead)
      spare = buffer
      ;({ buffer, bytesRead } = await ahead)
    }
  } finally {
    await ahead?.catch(() => {})
    await file.close()
  }
}

/** A line as text, or as bytes when it is large (`largeLineAsBuffer`). The bytes hold only until the next line. */
export type SessionLine = string | Buffer

type ReadSessionLinesOptions = {
  largeLineAsBuffer?: boolean
  largeLineThresholdBytes?: number
  // Lines without these bytes are passed over before they are decoded.
  containing?: Buffer
  startByteOffset?: number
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

  const start = options.startByteOffset ?? 0
  const blocks = filePath.endsWith('.zst') ? createTextReadStream(filePath, { start }) : readBlocks(filePath, start, size)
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
  let chunkBase = start
  const tracker = options.byteOffsetTracker

  try {
    for await (const chunk of blocks as AsyncIterable<Buffer>) {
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
          if (options.containing && !buf.includes(options.containing)) continue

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
          parts.push(Buffer.from(chunk.subarray(pos)))
          len += chunk.length - pos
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
      if (options.containing && !buf.includes(options.containing)) return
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

/** Puts a finished temporary file in the place of `target`. Windows refuses that for a moment while another program reads the old one. */
export async function replaceFile(temp: string, target: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await rename(temp, target)
    } catch (err) {
      const { code } = err as NodeJS.ErrnoException
      if ((code !== 'EPERM' && code !== 'EBUSY') || attempt === 3) throw err
      await new Promise(resolve => { setTimeout(resolve, 10 * attempt) })
    }
  }
}

/** Reads a file that is only ever replaced whole. Undefined when there is none. A refused read is tried again and then thrown: it says nothing about what the file holds. */
export async function readWhole(path: string): Promise<string | undefined> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await readFile(path, 'utf-8')
    } catch (err) {
      const { code } = err as NodeJS.ErrnoException
      if (code === 'ENOENT') return undefined
      if (code === 'EACCES' || attempt === 5) throw err
      await new Promise(resolve => { setTimeout(resolve, 50 * attempt) })
    }
  }
}

/** Writes a file so that it is either the old one or the new one, never a part. `place` puts the finished copy in its place. */
export async function writeWhole(path: string, text: string, place: (temp: string, target: string) => Promise<void> = replaceFile): Promise<void> {
  const temp = `${path}.${randomBytes(8).toString('hex')}.tmp`
  try {
    const handle = await open(temp, 'wx', 0o600)
    try {
      await handle.writeFile(text, 'utf-8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    await place(temp, path)
  } finally {
    await unlink(temp).catch(() => {})
  }
}
