import { statSync } from 'node:fs'
import type { ArchiveTranslator, Change, JsonlAdapter } from './adapter.js'
import { pipeline } from './pipeline.js'
import { readFrame } from './read.js'
import type { KnownSource } from './schema.js'

export type Source = {
  path: string
  ordinal: number
  inode: string
  size: number
  offset: number
  reset: boolean
  older: boolean
  modified: number
}

type FileCursor = Pick<Source, 'inode' | 'offset' | 'size'>

export function validFileCursor(cursor: string, end: number) {
  try {
    const file: FileCursor = JSON.parse(cursor)
    return typeof file.inode === 'string' && file.offset === end && file.size >= end
  } catch {
    return false
  }
}

export async function planFiles(this: JsonlAdapter, sources: ReadonlyMap<string, KnownSource>) {
  const adapter = this
  const paths = await adapter.discover()
  const errors: string[] = []
  const changed: Source[] = []
  let skipped = 0
  let bytes = 0
  for (const [ordinal, path] of paths.entries()) {
    try {
      const file = statSync(path)
      if (!file.isFile()) throw new Error(`Not a regular file: ${path}`)
      const inode = `${file.dev}:${file.ino}`
      const stored = sources.get(path)
      const previous: FileCursor | undefined = stored && JSON.parse(stored.cursor)
      const older = !!stored?.older
      const reset = !!previous && (previous.inode !== inode || file.size < previous.size || older)
      if (!reset && previous?.size === file.size) {
        skipped++
        continue
      }
      const offset = reset ? 0 : previous?.offset ?? 0
      bytes += file.size - offset
      changed.push({ path, ordinal, inode, size: file.size, reset, offset, older, modified: file.mtimeMs })
    } catch (error) {
      errors.push((error as Error).message)
    }
  }
  // Sources written by an older filter are read again last, newest first, so a time limit keeps new data and recent days.
  changed.sort((a, b) => Number(a.older) - Number(b.older) || (a.older ? b.modified - a.modified : 0))
  async function* readChanges(): AsyncGenerator<Change> {
    let translator: ArchiveTranslator
    let offset = 0
    let failed: string | undefined
    for await (const { window, result } of pipeline(changed, bytes, adapter)) {
      const { source, start, end } = window
      const { path, ordinal, inode } = source
      if (failed === path) continue
      const first = start === source.offset
      const last = end === source.size
      if (first) {
        translator = adapter.createTranslator(path, source.reset ? null : sources.get(path)?.translator_state)
        offset = source.offset
      }
      const change = { path, ordinal, first, last, reset: first && source.reset, older: source.older, bytes: end - start, translator: translator! }
      // Only a dependency on an earlier window invalidates speculative filtering.
      const input = !('error' in result) && result.dependencies.length && adapter.needsContext(translator!, result.dependencies)
        ? readFrame(window, false, adapter, translator!) : result
      if ('error' in input) {
        failed = path
        yield { ...change, error: input.error }
        continue
      }
      offset = input.frame?.end ?? offset
      // An interrupted build must resume even if the stat size never changes.
      const cursor = JSON.stringify({ inode, offset, size: last ? source.size : offset })
      yield { ...change, cursor, frame: input.frame, skipped: input.skipped }
    }
  }
  return { paths, skipped, errors, changes: readChanges() }
}

export type Window = { source: Source; start: number; end: number }

const FRAME_BYTES = 2 * 1024 * 1024
export const RESULT_BYTES = 8 * 1024 * 1024

export function* batches(files: Source[]): Generator<Window[]> {
  let batch: Window[] = []
  let bytes = 0
  for (const source of files) {
    let start = source.offset
    do {
      const end = Math.min(start + FRAME_BYTES, source.size)
      if (batch.length >= 32 || bytes + end - start > FRAME_BYTES) {
        yield batch
        batch = []
        bytes = 0
      }
      batch.push({ source, start, end })
      bytes += end - start
      start = end
    } while (start < source.size)
  }
  if (batch.length) yield batch
}
