import { ArchiveWriter } from './writer.js'
import { compression } from './codec.js'
import { archivePath } from './database.js'
import { defaultAdapter, type ArchiveAdapter } from './adapter.js'
import { claudeAccountEmails } from '../claude-identity.js'

export async function buildArchive(maxSeconds = Infinity, adapter: ArchiveAdapter = defaultAdapter) {
  const started = performance.now()
  const expired = () => performance.now() - started >= maxSeconds * 1000
  const emails = await claudeAccountEmails()
  const writer = new ArchiveWriter(archivePath(), adapter)
  try {
    const { paths, changes, skipped, errors } = await adapter.plan(writer.sources)
    const result = {
      filesFound: paths.length,
      filesRead: 0,
      filesSkipped: skipped,
      filesGone: 0,
      bytesRead: 0,
      bytesSkipped: 0,
      oversizedLines: [] as { path: string; offset: number; bytes: number }[],
      bytesKept: 0,
      bytesDropped: Object.assign(Object.create(null), Object.fromEntries(adapter.filterRules.map(rule => [rule, 0]))) as Record<string, number>,
      bytesWrittenCompressed: 0,
      compression,
      sourcesReread: 0,
      olderFormat: { sources: 0, frames: 0 },
      rowsWritten: writer.rowsWritten,
      seconds: 0,
      complete: paths.length === skipped || !expired(),
      errors,
    }
    let endSource: ((ok: boolean) => void) | undefined
    if (result.complete) {
      for await (const input of changes) {
        if (expired()) {
          endSource?.(true)
          result.complete = false
          break
        }
        const { path, first, last } = input
        if ('error' in input) {
          endSource?.(false)
          endSource = undefined
          errors.push(input.error)
          continue
        }
        if (first && !last) {
          const release = writer.beginSource(path, input.translator)
          const before = {
            filesRead: result.filesRead,
            bytesRead: result.bytesRead,
            bytesSkipped: result.bytesSkipped,
            oversizedCount: result.oversizedLines.length,
            bytesKept: result.bytesKept,
            bytesWrittenCompressed: result.bytesWrittenCompressed,
            bytesDropped: Object.assign(Object.create(null), result.bytesDropped),
          }
          endSource = ok => {
            release(ok)
            if (!ok) {
              const { oversizedCount, ...snapshot } = before
              Object.assign(result, snapshot)
              result.oversizedLines.length = oversizedCount
            }
          }
        }
        if (first) result.filesRead++

        result.bytesRead += input.bytes
        const { frame } = input
        if (frame || last || first) writer.commit(input)
        if (last && input.older) result.sourcesReread++
        if (last && endSource) {
          endSource(true)
          endSource = undefined
        }
        if (!frame) continue
        const oversized = input.skipped
        if (oversized) {
          result.bytesSkipped += oversized.bytes
          result.oversizedLines.push({ path, offset: oversized.offset, bytes: oversized.bytes })
        }
        result.bytesWrittenCompressed += frame.data.byteLength
        for (const metric of Object.values(frame.metrics.kinds)) result.bytesKept += metric.bytesKept
        for (const [rule, metric] of Object.entries(frame.metrics.rules)) {
          result.bytesDropped[rule] = (result.bytesDropped[rule] ?? 0) + metric.bytesDropped
        }
      }
    }
    result.complete &&= !errors.length
    result.filesGone = writer.finish(result.complete, paths, emails)
    result.olderFormat = writer.olderFormat()
    result.seconds = (performance.now() - started) / 1000
    return result
  } finally {
    writer.close()
  }
}
