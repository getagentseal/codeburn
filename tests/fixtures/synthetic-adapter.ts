import { hash } from 'node:crypto'
import type { ArchiveAdapter, ArchiveTranslator, Change } from '../../src/archive/adapter.js'
import { compress, compression } from '../../src/archive/codec.js'
import type { IndexedLine, KnownSource } from '../../src/archive/schema.js'
import { cachedCallToApiCall } from '../../src/parser.js'
import { computeEnvFingerprint, loadCache, type CachedFile } from '../../src/session-cache.js'

// Archives each session cache entry of the synthetic tool whole, one line per
// source, so the entry comes back exactly as the tool's reader wrote it.
type Line = { path: string; file: CachedFile }

// One indexed line per stored entry, holding every call of the entry.
class Translator implements ArchiveTranslator {
  serialize() { return '{}' }
  *translate(lines: unknown[]): Iterable<IndexedLine> {
    for (const { path, file } of lines as Line[]) {
      const calls = file.turns.flatMap(turn => turn.calls)
      yield {
        sessionId: path, turn: 1, anchor: calls[0]?.timestamp ?? null, timestamp: calls[0]?.timestamp ?? null, groupId: path,
        calls: calls.map(call => ({
          event_id: call.deduplicationKey, model: call.model, cost: cachedCallToApiCall(call).costUSD,
          input_tokens: call.usage.inputTokens, output_tokens: call.usage.outputTokens,
          cache_read_tokens: call.usage.cacheReadInputTokens, cache_write_tokens: call.usage.cacheCreationInputTokens,
          weight: 1, surface: call.provider,
        })),
      }
    }
  }
}

const sha = (text: string) => hash('sha256', text).slice(0, 16)

export const syntheticAdapter: ArchiveAdapter = {
  provider: 'synthetic',
  filterVersion: 1,
  translatorVersion: 1,
  filterRules: [],
  validCursor: (cursor, end) => (JSON.parse(cursor) as { end: number }).end === end,
  extract: parsed => parsed,
  createTranslator: () => new Translator(),
  cachedFiles: (path, lines) => {
    const last = lines.at(-1) as Line | undefined
    return last ? { [last.path]: last.file } : {}
  },
  async plan(sources: ReadonlyMap<string, KnownSource>) {
    const section = (await loadCache(undefined, true, 'synthetic')).providers['synthetic']
    const files = section && section.envFingerprint === computeEnvFingerprint('synthetic') ? section.files : {}
    const paths = Object.keys(files).sort()
    let skipped = 0
    const changes: Change[] = []
    paths.forEach((path, ordinal) => {
      const line: Line = { path, file: files[path]! }
      const text = JSON.stringify(line)
      const digest = sha(text)
      const known = sources.get(path)
      if (known && JSON.parse(known.cursor).hash === digest) {
        skipped++
        return
      }
      changes.push({
        path, ordinal, first: true, last: true, reset: !!known, translator: new Translator(), bytes: text.length + 1,
        cursor: JSON.stringify({ end: 1, hash: digest }),
        frame: {
          start: 0, end: 1, compression, data: compress(Buffer.from(text + '\n')), lines: [line], blobs: new Map(),
          metrics: { kinds: { 'cache-entry': { lines: 1, bytesIn: text.length + 1, bytesKept: text.length + 1, bytesDropped: 0 } }, rules: {}, redactions: {} },
        },
      })
    })
    return { paths, skipped, errors: [], changes: (async function* () { yield* changes })() }
  },
}
