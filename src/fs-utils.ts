import { open, readFile, stat } from 'fs/promises'
import { readFileSync, statSync, createReadStream, openSync, readSync, closeSync } from 'fs'
import { pipeline, type Readable } from 'stream'
import zlib from 'zlib'
import { isMainThread } from 'worker_threads'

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

/** Whether a file is there and cannot be read at this moment. */
export function cannotOpen(filePath: string): boolean {
  try {
    if (statSync(filePath).isDirectory()) return false
    const fd = openSync(filePath, 'r')
    try { readSync(fd, Buffer.alloc(1), 0, 1, 0) } finally { closeSync(fd) }
    return false
  } catch (err) {
    return !['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '')
  }
}

/** Whether a log that is there cannot be opened or holds no JSON object: it is empty or nonsense, whatever it held before. */
export function holdsNoEntry(filePath: string): boolean {
  if (cannotOpen(filePath)) return true
  const isEntry = (text: string): boolean => {
    try { return typeof (JSON.parse(text) ?? undefined) === 'object' } catch { return false }
  }
  try {
    // The first line of a log of lines is enough. A log in one piece is read whole.
    if (isEntry(readTextHeadSync(filePath, 1 << 20).toString('utf8').trimStart().split('\n', 1)[0]!)) return false
    const text = readFileSync(filePath, 'utf8')
    return !isEntry(text) && !text.split('\n').some(isEntry)
  } catch { return true }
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

// New buffers for the pieces of a file and for its long lines left hundreds of MB of freed memory with the process, so
// a file is read into one buffer, a line that goes on in the next piece is put together in another, and the next file
// gets the same two.
const CHUNK_BYTES = 1024 * 1024
const ZSTD_BYTES = 256 * 1024
const LINE_BYTES = 256 * 1024
const MAX_IDLE = 4
const idleChunks: Buffer[] = []
const idleLines: Buffer[] = []

/// The bytes of a file. Each piece is overwritten by the next one.
async function* fileChunks(filePath: string, start: number): AsyncGenerator<Buffer> {
  const file = await open(filePath, 'r')
  const chunk = idleChunks.pop() ?? Buffer.allocUnsafeSlow(CHUNK_BYTES)
  try {
    for (let at = start; ;) {
      // A thread that parses has nothing else to do. Asked for in the background each piece waited for two changes of thread, a third of
      // the time of a large log on a busy machine.
      const bytesRead = isMainThread ? (await file.read(chunk, 0, CHUNK_BYTES, at)).bytesRead : readSync(file.fd, chunk, 0, CHUNK_BYTES, at)
      if (bytesRead === 0) return
      at += bytesRead
      yield chunk.subarray(0, bytesRead)
    }
  } finally {
    if (idleChunks.length < MAX_IDLE) idleChunks.push(chunk)
    await file.close()
  }
}

/// The text of a compressed file. The decoder fills one piece of memory after the other, which would stay until a
/// collection, several GB over all logs. Here each is freed when its last part was read: the decoder is done with it then.
/// transfer(0) frees it at once. Moved into another object it stayed until that one was collected, half a GB in a first run.
async function* zstdChunks(filePath: string, start: number): AsyncGenerator<Buffer> {
  const text = pipeline(createReadStream(filePath, { start }), zlib.createZstdDecompress({ chunkSize: ZSTD_BYTES }), () => {})
  let read: (ArrayBuffer & { transfer(bytes: number): ArrayBuffer }) | undefined
  const free = () => { if (read?.byteLength === ZSTD_BYTES) read.transfer(0) }
  for await (const raw of text) {
    const chunk = raw as Buffer<ArrayBuffer>
    if (read !== chunk.buffer) free()
    read = chunk.buffer as typeof read
    yield chunk
  }
  free()
}

/// A line handed out as a Buffer is only good until the next line is asked for.
export type SessionLine = string | Buffer

type ReadSessionLinesOptions = {
  largeLineAsBuffer?: boolean
  largeLineThresholdBytes?: number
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

  const chunks = (filePath.endsWith('.zst') ? zstdChunks : fileChunks)(filePath, options.startByteOffset ?? 0)
  const SKIP_HEAD = 2048
  const largeLineThreshold = options.largeLineThresholdBytes ?? LARGE_STREAM_LINE_BYTES
  const formatLine = (buf: Buffer, lineLen: number, head?: string): SessionLine => {
    if (options.largeLineAsBuffer && lineLen > largeLineThreshold) return buf
    return head !== undefined && lineLen <= SKIP_HEAD ? head : buf.toString('utf-8')
  }
  // The first `len` bytes hold a line whose end has not been read yet.
  let line = idleLines.pop() ?? Buffer.allocUnsafeSlow(LINE_BYTES)
  let len = 0
  const hold = (piece: Buffer): void => {
    if (len + piece.length > line.length) {
      const larger = Buffer.allocUnsafeSlow(Math.max(line.length * 2, len + piece.length))
      line.copy(larger, 0, 0, len)
      line = larger
    }
    piece.copy(line, len)
    len += piece.length
  }
  let skipping = false
  let headChecked = false
  let chunkBase = options.startByteOffset ?? 0
  const tracker = options.byteOffsetTracker

  try {
    for await (const chunk of chunks) {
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
          let buf = chunk.subarray(pos, nl)
          if (len > 0) {
            hold(buf)
            buf = line.subarray(0, len)
          }
          pos = nl + 1
          if (tracker) tracker.lastCompleteLineOffset = chunkBase + pos
          const lineLen = buf.length
          len = 0
          headChecked = false
          if (lineLen === 0) continue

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
          hold(chunk.subarray(pos))
          pos = chunk.length

          // Mid-line skip: once we have enough bytes to check the head,
          // enter scanning mode — just look for \n without accumulating.
          if (shouldSkipHead && !headChecked && len >= SKIP_HEAD) {
            headChecked = true
            if (shouldSkipHead(line.subarray(0, SKIP_HEAD).toString('utf-8'))) {
              skipping = true
              len = 0
            }
          }
        }
      }
      chunkBase += chunk.length
    }

    if (!skipping && len > 0) {
      if (tracker) tracker.unterminatedLineEnd = chunkBase
      const buf = line.subarray(0, len)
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
    if (idleLines.length < MAX_IDLE && line.length <= 16 * CHUNK_BYTES) idleLines.push(line)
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
