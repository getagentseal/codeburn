import { hash } from 'node:crypto'
import { isReadShapedBashCommand } from '../bash-utils.js'
import { behavioralCallWeight } from '../behavioral-weight.js'
import { messageSignals } from '../classifier.js'
import { billableOutputTokens } from '../models.js'
import { apiCallToCachedCall, cachedCallToApiCall, readStoredSessions } from '../parser.js'
import { allProviderNames } from '../providers/index.js'
import { computeEnvFingerprint, isCacheStub, loadCache, type CachedCall, type CachedFile } from '../session-cache.js'
import { compress, compression } from './codec.js'
import { redact, redactEmails } from './secrets.js'
import type { ToolCall } from '../types.js'
import { MAX_RECORD_BYTES } from './window.js'
import { billingOf } from './origin.js'
import type { ArchiveAdapter, ArchiveTranslator, Change, ReplaceCalls } from './adapter.js'
import type { FilterMetrics, FrameInput, IndexedLine, KnownSource, RuleDelta } from './schema.js'

export type Captures = Record<'sessions' | 'turns' | 'calls' | 'tool_uses' | 'edits' | 'errors' | 'lines', boolean>
export type ServedAdapter = ArchiveAdapter & { captures: Captures }

export const SERVED_RULES = ['stub-images', 'trim-long-output', 'redact-secrets', 'limit-line-size'] as const
// 3: a stored entry keeps the classifier's reading of a prompt or command that redaction changed.
// 4: the redactor masks only an entry's free text; paths, folders and keys stay as logged.
// 5: a stored entry keeps its shell command names as logged.
// 6: an image file name with a scale suffix (icon@2x.png) stays as logged.
const SERVED_FILTER_VERSION = 6
const SERVED_TRANSLATOR_VERSION = 2
const TRIM_LIMIT = 16 * 1024
const TRIM_END = 8 * 1024

export type ServedRecord = CachedCall & {
  session: string
  turn: string
  served: string
  prRefs?: string[]
}
type Tombstone = { deduplicationKey: string; session: string; tombstone: true }
/// A whole session cache entry, prompts and file facts included, or the note that the cache dropped it.
/// `durable` is the section's own flag: a tool whose entries outlive their sources reads them with no source left.
export type Entry = { entry: string; file: CachedFile; durable?: true } | { entry: string; removed: true }
const ENTRY = ':entry:'
const isEntrySource = (path: string) => path.includes(ENTRY)
type State = { keys: [string, string][]; turns: [string, number][]; anchor: string | null }

const sha = (text: string) => hash('sha256', text).slice(0, 16)

function trimStrings(value: unknown, deltas: Record<string, RuleDelta>): unknown {
  if (typeof value === 'string') {
    if (value.length <= TRIM_LIMIT) return value
    const trimmed = `${value.slice(0, TRIM_END)}\n[trimmed bytes=${Buffer.byteLength(value)} sha256=${hash('sha256', value)}]\n${value.slice(-TRIM_END)}`
    const delta = deltas['trim-long-output'] ??= { lines: 1, bytesIn: 0, bytesKept: 0, bytesDropped: 0 }
    delta.bytesIn += Buffer.byteLength(value)
    delta.bytesKept += Buffer.byteLength(trimmed)
    delta.bytesDropped = delta.bytesIn - delta.bytesKept
    return trimmed
  }
  if (Array.isArray(value)) {
    const items = value.map(item => trimStrings(item, deltas))
    return items.some((item, i) => item !== value[i]) ? items : value
  }
  if (!value || typeof value !== 'object') return value
  let copy: Record<string, unknown> | undefined
  for (const [key, child] of Object.entries(value)) {
    const next = trimStrings(child, deltas)
    if (next !== child) (copy ??= { ...value as Record<string, unknown> })[key] = next
  }
  return copy ?? value
}

/// The redactor over free text only: prompts, titles and command text. Paths, folders, project names, ids
/// and keys stay as logged, since a read names projects and finds entries and calls by them.
function textCleaner(ruleDeltas: Record<string, RuleDelta>, redactions: Record<string, number>) {
  const count = (rule: string, before: string, after: string) => {
    const delta = ruleDeltas[rule] ??= { lines: 1, bytesIn: 0, bytesKept: 0, bytesDropped: 0 }
    delta.bytesIn += Buffer.byteLength(before)
    delta.bytesKept += Buffer.byteLength(after)
    delta.bytesDropped = delta.bytesIn - delta.bytesKept
  }
  const clean = (value: string, key: string) => {
    const result = redact(value, key, redactions)
    if (result !== value) count('redact-secrets', value, result)
    const masked = redactEmails(result, redactions)
    if (masked !== result) count('redact-emails', result, masked)
    return masked
  }
  // A call's command text: its shell commands and each tool step's command.
  // A stored entry keeps its command names as logged, since a read reports them as the logs gave them.
  const call = <T extends { bashCommands?: unknown; toolSequence?: ToolCall[][] }>(value: T, names = false): T => {
    const commands = !names && Array.isArray(value.bashCommands) ? value.bashCommands.map(command => typeof command === 'string' ? clean(command, 'command') : command) : undefined
    const steps = value.toolSequence?.map(step => step.map(tool => typeof tool.command === 'string' ? { ...tool, command: clean(tool.command, 'command') } : tool))
    return { ...value, ...commands ? { bashCommands: commands } : {}, ...steps ? { toolSequence: steps } : {} }
  }
  return { clean, call }
}

// An entry is stored whole and untrimmed: a trimmed prompt or dropped tool list would classify differently.
// Its free text is redacted; a read takes nothing from it beyond the labels kept below.
export function filterEntry(entry: Entry) {
  const raw = Buffer.from(JSON.stringify(entry))
  const ruleDeltas: Record<string, RuleDelta> = {}
  const redactions: Record<string, number> = {}
  let parsed: Entry = entry
  if ('file' in entry) {
    const { clean, call } = textCleaner(ruleDeltas, redactions)
    const { file } = entry
    const turns = file.turns.map(turn => ({ ...turn, userMessage: clean(turn.userMessage, 'userMessage'), calls: turn.calls.map(c => call(c, true)) }))
    const stored: CachedFile = { ...file, turns, ...file.title === undefined ? {} : { title: clean(file.title, 'title') } }
    labelRedacted(file, stored)
    parsed = { ...entry, file: stored }
  }
  return { parsed, serialized: JSON.stringify(parsed), bytesIn: raw.length + 1, ruleDeltas, redactions }
}

/// Where redaction changed how a prompt or a command classifies, the stored turn keeps the reading taken
/// from the text before it, as labels only. True when any label was added.
function labelRedacted(original: CachedFile, stored: CachedFile) {
  let labelled = false
  stored.turns.forEach((turn, t) => {
    const before = original.turns[t]
    if (!before) return
    if (turn.userMessage !== before.userMessage) {
      const signals = messageSignals(before.userMessage)
      if (JSON.stringify(signals) !== JSON.stringify(messageSignals(turn.userMessage))) {
        turn.classifierSignals = signals
        labelled = true
      }
    }
    turn.calls.forEach((call, c) => call.toolSequence?.forEach((step, s) => step.forEach((tool, i) => {
      const command = before.calls[c]?.toolSequence?.[s]?.[i]?.command
      if (command === undefined || tool.command === command) return
      const readShaped = isReadShapedBashCommand(command)
      if (readShaped === (!!tool.command && isReadShapedBashCommand(tool.command))) return
      tool.readShaped = readShaped
      labelled = true
    })))
  })
  return labelled
}

/// Entry sources index one empty line per stored entry; the calls come from the session records.
class EntryTranslator implements ArchiveTranslator {
  serialize() { return '{}' }
  *translate(entries: Entry[]): Iterable<IndexedLine> {
    for (const { entry } of entries) yield { sessionId: entry, turn: 0, anchor: null, timestamp: null }
  }
}

// A served call's command text is redacted and long strings trimmed; its keys, paths and folders stay as logged.
export function filterRecord(record: object) {
  const raw = Buffer.from(JSON.stringify(record))
  const ruleDeltas: Record<string, RuleDelta> = {}
  const redactions: Record<string, number> = {}
  const cleaned = textCleaner(ruleDeltas, redactions).call(record as { bashCommands?: unknown; toolSequence?: ToolCall[][] })
  let parsed = trimStrings(cleaned, ruleDeltas) as Record<string, unknown>
  let serialized = JSON.stringify(parsed)
  if (Buffer.byteLength(serialized) + 1 > MAX_RECORD_BYTES) {
    const before = Buffer.byteLength(serialized)
    parsed = { ...parsed, tools: [], bashCommands: [], skills: [], subagentTypes: [], toolSequence: undefined, toolSteps: undefined, limited: before }
    serialized = JSON.stringify(parsed)
    ruleDeltas['limit-line-size'] = { lines: 1, bytesIn: before, bytesKept: Buffer.byteLength(serialized), bytesDropped: before - Buffer.byteLength(serialized) }
  }
  return { parsed, serialized, bytesIn: raw.length + 1, ruleDeltas, redactions }
}

export class ServedTranslator implements ArchiveTranslator {
  readonly keys: Map<string, string>
  private readonly turns: Map<string, number>
  private anchor: string | null

  constructor(state?: string | null) {
    const saved: State | undefined = state ? JSON.parse(state) : undefined
    this.keys = new Map(saved?.keys)
    this.turns = new Map(saved?.turns)
    this.anchor = saved?.anchor ?? null
  }

  serialize() {
    return JSON.stringify({ keys: [...this.keys], turns: [...this.turns], anchor: this.anchor } satisfies State)
  }

  *translate(records: (ServedRecord | Tombstone)[], replace: ReplaceCalls): Iterable<IndexedLine> {
    for (const record of records) {
      const key = record.deduplicationKey
      const sessionId = record.session
      if ('tombstone' in record) {
        replace(key)
        this.keys.delete(key)
        yield { sessionId, turn: this.turns.size, anchor: this.anchor, timestamp: null, groupId: key }
        continue
      }
      if (this.keys.has(key)) replace(key)
      this.keys.set(key, record.served)
      let turn = this.turns.get(record.turn)
      const opens = turn === undefined
      if (turn === undefined) {
        turn = this.turns.size + 1
        this.turns.set(record.turn, turn)
      }
      this.anchor ??= record.timestamp
      const u = record.usage
      const cost = record.costUSD ?? cachedCallToApiCall(record).costUSD
      const failed = record.failure ? [{ event_id: `${key}:failure`, kind: String(record.failure) }] : []
      yield {
        sessionId, turn, anchor: this.anchor, timestamp: record.timestamp, groupId: key,
        ...(opens ? { promptId: record.turn } : {}),
        cwd: record.cwd ?? record.workingDirectory ?? null,
        calls: [{
          event_id: key, model: record.model, cost,
          input_tokens: u.inputTokens, output_tokens: billableOutputTokens(record.provider, u.outputTokens, u.reasoningTokens),
          cache_read_tokens: u.cacheReadInputTokens, cache_write_tokens: u.cacheCreationInputTokens,
          weight: behavioralCallWeight(record),
          surface: record.provider, ...billingOf(record),
        }],
        tools: record.tools.map((name, i) => ({ event_id: `${key}:tool:${i}`, name, path: null })),
        errors: [
          ...Array.from({ length: record.toolErrors ?? 0 }, (_, i) => ({ event_id: `${key}:tool-error:${i}`, kind: 'tool_error' })),
          ...failed,
        ],
      }
    }
  }
}

type Cursor = { end: number; hash: string }
type Filtered = { parsed: unknown; serialized: string; bytesIn: number; ruleDeltas: Record<string, RuleDelta>; redactions: Record<string, number> }

function framed(start: number, end: number, items: [kind: string, line: Filtered][]): { bytes: number; frame: FrameInput | null } {
  if (!items.length) return { bytes: 0, frame: null }
  const metrics: FilterMetrics = { kinds: {}, rules: {}, redactions: {} }
  const lines: unknown[] = []
  const text: string[] = []
  let bytes = 0
  for (const [kind, line] of items) {
    lines.push(line.parsed)
    text.push(line.serialized)
    bytes += line.bytesIn
    const total = metrics.kinds[kind] ??= { lines: 0, bytesIn: 0, bytesKept: 0, bytesDropped: 0 }
    total.lines++
    total.bytesIn += line.bytesIn
    total.bytesKept += Buffer.byteLength(line.serialized) + 1
    total.bytesDropped = Math.max(0, total.bytesIn - total.bytesKept)
    for (const [rule, delta] of Object.entries(line.ruleDeltas)) {
      const sum = metrics.rules[rule] ??= { lines: 0, bytesIn: 0, bytesKept: 0, bytesDropped: 0 }
      sum.lines += delta.lines
      sum.bytesIn += delta.bytesIn
      sum.bytesKept += delta.bytesKept
      sum.bytesDropped += delta.bytesDropped
    }
    for (const [name, count] of Object.entries(line.redactions)) metrics.redactions[name] = (metrics.redactions[name] ?? 0) + count
  }
  return { bytes, frame: { start, end, compression, data: compress(Buffer.from(text.join('\n') + '\n')), metrics, blobs: new Map(), lines } }
}

async function servedSessions(provider: string) {
  const sessions = new Map<string, { first: string; records: ServedRecord[]; seen: Map<string, number> }>()
  for (const project of await readStoredSessions(provider)) {
    for (const session of project.sessions) {
      const path = `${provider}:session:${session.sessionId}`
      let entry = sessions.get(path)
      if (!entry) sessions.set(path, entry = { first: session.firstTimestamp ?? '', records: [], seen: new Map() })
      if ((session.firstTimestamp ?? '') < entry.first) entry.first = session.firstTimestamp
      const { seen } = entry
      for (const turn of session.turns) {
        const calls = turn.assistantCalls
        calls.forEach((call, i) => {
          const cached: CachedCall = apiCallToCachedCall(call)
          const n = seen.get(call.deduplicationKey) ?? 0
          seen.set(call.deduplicationKey, n + 1)
          if (n) cached.deduplicationKey = `${call.deduplicationKey}#${n}`
          if (cachedCallToApiCall(cached).costUSD !== call.costUSD) cached.costUSD = call.costUSD
          if (call.failure) cached.failure = call.failure
          if (call.requestCount != null) cached.requestCount = call.requestCount
          if (call.supplementaryAccounting) cached.supplementaryAccounting = true
          if (call.cwd) cached.cwd = call.cwd
          cached.project = session.project
          const record = {
            ...cached, session: session.sessionId, turn: calls[0]!.deduplicationKey,
            ...(i === 0 && turn.prRefs?.length ? { prRefs: turn.prRefs } : {}),
          } as Omit<ServedRecord, 'served'>
          entry.records.push({ ...record, served: sha(JSON.stringify(record)) })
        })
      }
    }
  }
  return [...sessions].sort(([a, x], [b, y]) => x.first.localeCompare(y.first) || a.localeCompare(b))
}

async function isStale(provider: string, known: number) {
  const section = (await loadCache(undefined, false, provider)).providers[provider]
  return section ? section.envFingerprint !== computeEnvFingerprint(provider) : known > 0
}

export function servedAdapter(provider: string): ServedAdapter {
  const adapter: ServedAdapter = {
    provider,
    filterVersion: SERVED_FILTER_VERSION,
    translatorVersion: SERVED_TRANSLATOR_VERSION,
    filterRules: SERVED_RULES,
    captures: { sessions: true, turns: true, calls: true, tool_uses: true, errors: true, edits: false, lines: false },
    validCursor: (cursor, end) => (JSON.parse(cursor) as Cursor).end === end,
    extract: parsed => parsed,
    createTranslator: (path, state) => isEntrySource(path) ? new EntryTranslator() : new ServedTranslator(state),
    cachedFiles: (path, lines) => {
      const last = isEntrySource(path) ? lines.at(-1) as Entry | undefined : undefined
      return last && 'file' in last ? { [last.entry]: last.file } : {}
    },
    durableSection: (path, lines) => {
      const last = isEntrySource(path) ? lines.at(-1) as Entry | undefined : undefined
      return !!last && 'file' in last && last.durable === true
    },
    async plan(sources: ReadonlyMap<string, KnownSource>) {
      const served = await servedSessions(provider)
      const section = (await loadCache(undefined, false, provider)).providers[provider]
      if (!served.length && await isStale(provider, sources.size)) {
        const paths = [...sources.values()].sort((a, b) => a.ordinal - b.ordinal).map(source => source.path)
        return { paths, skipped: 0, errors: [`${provider}: stored sessions are out of date; run a report for this provider first`], changes: (async function* () {})() }
      }
      let skipped = 0
      const pending: Change[] = []
      served.forEach(([path, { records }], ordinal) => {
        const source = sources.get(path)
        const reset = !!source?.older
        const translator = new ServedTranslator(reset ? null : source?.translator_state)
        const digest = sha(records.map(record => record.deduplicationKey + '\0' + record.served).join('\n'))
        const previous: Cursor | undefined = source && !reset ? JSON.parse(source.cursor) : undefined
        if (previous?.hash === digest) {
          skipped++
          return
        }
        const present = new Set(records.map(record => record.deduplicationKey))
        const changed: (ServedRecord | Tombstone)[] = records.filter(record => translator.keys.get(record.deduplicationKey) !== record.served)
        const session = records[0]!.session
        for (const key of translator.keys.keys()) if (!present.has(key)) changed.push({ deduplicationKey: key, session, tombstone: true })
        const start = previous?.end ?? 0
        const end = start + changed.length
        const cursor = JSON.stringify({ end, hash: digest } satisfies Cursor)
        const base = { path, ordinal, first: true, last: true, reset, older: reset, translator, cursor }
        if (!changed.length) {
          pending.push({ ...base, bytes: 0, frame: null })
          return
        }
        pending.push({ ...base, ...framed(start, end, changed.map(record => ['tombstone' in record ? 'tombstone' : 'served-call', filterRecord(record)])) })
      })
      // Every session cache entry whole, after the session records: what a read of this tool rebuilds from.
      const entryPaths: string[] = []
      const files = section && section.envFingerprint === computeEnvFingerprint(provider) ? section.files : {}
      const listed = new Set<string>()
      for (const [file, entry] of Object.entries(files)) {
        if (isCacheStub(entry)) continue
        const path = provider + ENTRY + file
        listed.add(path)
        entryPaths.push(path)
        const change = entryChange(path, served.length + entryPaths.length - 1, { entry: file, file: entry, ...section!.durable ? { durable: true as const } : {} })
        if (change) pending.push(change)
        else skipped++
      }
      for (const [path, source] of sources) {
        if (!isEntrySource(path) || listed.has(path)) continue
        entryPaths.push(path)
        const change = entryChange(path, served.length + entryPaths.length - 1, { entry: path.slice(path.indexOf(ENTRY) + ENTRY.length), removed: true })
        if (change && (JSON.parse(source.cursor) as Cursor & { removed?: boolean }).removed !== true) pending.push(change)
        else skipped++
      }
      function entryChange(path: string, ordinal: number, entry: Entry): Change | undefined {
        const source = sources.get(path)
        const line = filterEntry(entry)
        const digest = sha(line.serialized)
        const previous: Cursor | undefined = source && !source.older ? JSON.parse(source.cursor) : undefined
        if (previous?.hash === digest) return
        // The new copy replaces the stored one whole: one live copy per entry, the old one retired for compaction.
        const cursor = JSON.stringify({ end: 1, hash: digest, ...'removed' in entry ? { removed: true } : {} })
        return { path, ordinal, first: true, last: true, reset: !!source, older: !!source?.older, whole: true, translator: new EntryTranslator(), cursor,
          ...framed(0, 1, [['removed' in entry ? 'removed-entry' : 'cache-entry', line]]) }
      }
      async function* changes() { yield* pending }
      return { paths: [...served.map(([path]) => path), ...entryPaths], skipped, errors: [], changes: changes() }
    },
  }
  return adapter
}

export const servedAdapters = (): ServedAdapter[] =>
  allProviderNames().filter(name => name !== 'claude').map(servedAdapter)
