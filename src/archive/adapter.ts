import { StatusProjection } from './projection.js'
import { FS_SCAN_CONCURRENCY, mapWithConcurrency } from '../fs-utils.js'
import { collectJsonlFiles } from '../parser.js'
import { claude } from '../providers/claude.js'
import { droppedKind, FILTER_RULES, FILTER_VERSION, filterLine } from './filter.js'
import { ClaudeTranslator, TRANSLATOR_VERSION, translateLine } from './translate.js'
import { planFiles, validFileCursor, type Source } from './plan.js'
import type { Coverage } from './coverage.js'
import { servedAdapters } from './served.js'
import type { FilteredLine, FrameInput, IndexedLine, KnownSource, SourceRow } from './schema.js'
import type { CachedFile } from '../session-cache.js'

export type ReplaceCalls = (group: string) => string | null
export type ArchivePlanOptions = { newestFirst?: boolean; maxWorkers?: number }
export interface ArchiveTranslator {
  translate(events: unknown[], replace: ReplaceCalls): Iterable<IndexedLine>
  serialize(): string
}

export type Change = {
  path: string
  ordinal: number
  first: boolean
  last: boolean
  reset: boolean
  older?: boolean
  sameFile?: boolean
  /// The new frames hold the source whole, so the old ones hold nothing a read needs and compaction drops them.
  whole?: boolean
  bytes: number
  translator: ArchiveTranslator
} & ({ error: string } | {
  cursor: string
  frame: FrameInput | null
  skipped?: { offset: number; bytes: number }
  remaining?: Coverage
})

export interface ArchiveAdapter {
  provider: string
  newestFirst?: boolean
  /// A background poll: a step that changes nothing within the same moving day commits nothing.
  background?: boolean
  /// What a tool's copy reads besides the notebook (its stored sessions), kept as the tool's note when the step completes.
  copyNote?: string
  /// A timed step stops only between logs, after at least one, so no log is left half read: a half-read log
  /// leaves an open-ended range that would hold back every day.
  wholeFiles?: boolean
  filterVersion: number
  translatorVersion: number
  filterRules: readonly string[]
  plan(sources: ReadonlyMap<string, KnownSource>, options?: ArchivePlanOptions): Promise<{
    paths: string[]
    skipped: number
    errors: string[]
    sources?: readonly Source[]
    pending?: Map<string, Coverage>
    changes: AsyncIterable<Change>
  }>
  validCursor(cursor: string, end: number): boolean
  extract(parsed: unknown): unknown
  /** The logged record a stored line came from, kept across filter versions. */
  lineIdentity?(parsed: unknown): string | undefined
  createTranslator(path: string, state?: string | null): ArchiveTranslator
  /**
   * The session cache entries one source's stored lines rebuild, by path. A tool
   * other than Claude needs it to fill status rows and to be read from the archive.
   */
  cachedFiles?(path: string, lines: unknown[]): Record<string, CachedFile>
  /** True when the stored lines came from a section whose entries outlive their sources (`ProviderSection.durable`). */
  durableSection?(path: string, lines: unknown[]): boolean
}

export interface JsonlAdapter extends ArchiveAdapter {
  discover(): Promise<string[]>
  droppedKind(raw: Buffer): { kind: string; rule: string } | undefined
  createFilter(translator?: ArchiveTranslator): {
    filter(raw: Buffer): Omit<FilteredLine, 'reads' | 'unresolved'>
    dependencies: string[]
    status?: (dropped: boolean) => FrameInput['status']
  }
  needsContext(translator: ArchiveTranslator, dependencies: string[]): boolean
}

async function discoverClaude(): Promise<string[]> {
  const dirs = (await claude.discoverSessions()).filter(dir => dir.sourceKind !== 'claude-desktop-ledger')
  const files = await mapWithConcurrency(dirs, FS_SCAN_CONCURRENCY, dir => collectJsonlFiles(dir.path))
  return [...new Set(files.flat())]
}

export const defaultAdapter: JsonlAdapter = {
  provider: 'claude',
  discover: discoverClaude,
  filterVersion: FILTER_VERSION,
  translatorVersion: TRANSLATOR_VERSION,
  filterRules: FILTER_RULES,
  plan: planFiles,
  validCursor: validFileCursor,
  droppedKind,
  extract: translateLine,
  lineIdentity: parsed => {
    const uuid = (parsed as { uuid?: unknown } | null)?.uuid
    return typeof uuid === 'string' && uuid ? uuid : undefined
  },
  createTranslator: (path, state) => new ClaudeTranslator(path, state),
  createFilter(translator) {
    const reads = new Map((translator as ClaudeTranslator | undefined)?.reads)
    const dependencies: string[] = []
    const projection = new StatusProjection()
    return {
      dependencies,
      status: dropped => projection.finish(dropped),
      filter(raw) {
        const line = filterLine(raw, reads)
        projection.add(raw, line)
        for (const [id, value] of line.reads) reads.set(id, value)
        if (line.unresolved) dependencies.push(...line.unresolved)
        return line
      },
    }
  },
  needsContext: (translator, ids) => ids.some(id => (translator as ClaudeTranslator).reads.has(id)),
}

export const adapters: readonly ArchiveAdapter[] = [defaultAdapter, ...servedAdapters()]

export function getAdapter(provider: string): ArchiveAdapter {
  const adapter = adapters.find(candidate => candidate.provider === provider)
  if (adapter) return adapter
  throw new Error(`Unsupported archive provider: ${provider}`)
}

export function getJsonlAdapter(provider: string): JsonlAdapter {
  const adapter = getAdapter(provider)
  if ('createFilter' in adapter) return adapter as JsonlAdapter
  throw new Error(`Not a JSONL provider: ${provider}`)
}
