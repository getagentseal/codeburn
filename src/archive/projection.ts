import { LARGE_STREAM_LINE_BYTES } from '../fs-utils.js'
import { isReadShapedBashCommand } from '../bash-utils.js'
import { messageSignals } from '../classifier.js'
import { flatSlice } from '../content-utils.js'
import {
  bashCommandsOfEntry, claudePrompt, collectSessionMeta, collectToolResultMeta, compactEntry, emptySessionMeta, parseJsonlLine, parseLargeJsonl,
  type ClaudeFileParse, type SessionMeta, type ToolResultMeta,
} from '../parser.js'
import type { JournalEntry } from '../types.js'
import type { MessageSignals } from '../classifier.js'
import { compress, decompress } from './codec.js'
import type { FilteredLine, FrameInput } from './schema.js'

type RecordInput = {
  entry: JournalEntry
  session?: SessionMeta
  results?: [string, ToolResultMeta][]
}

function project(entry: JournalEntry | null, toolEntry = entry): RecordInput | null {
  if (!entry) return null
  const input: RecordInput = { entry: compactEntry(entry) }
  if (entry.type === 'ai-title' || entry.type === 'pr-link' || entry.isSidechain || 'toolUseResult' in entry) {
    input.session = emptySessionMeta()
    collectSessionMeta(entry, input.session)
  }
  if (toolEntry?.type === 'user') {
    const tools = new Map<string, ToolResultMeta>()
    collectToolResultMeta(toolEntry, tools)
    if (tools.size) input.results = [...tools]
  }
  return input
}

function largeInput(line: Buffer | string) {
  const result: { entry?: JournalEntry } = {}
  const entry = parseLargeJsonl(line, result)
  return project(entry, result.entry)
}

export type SignalledEntry = JournalEntry & { classifierSignals?: MessageSignals }
// The text a cached turn keeps and classifies.
export const turnText = (prompt: string) => flatSlice(prompt, 2000)

// Trimming and redaction change the text a projection keeps, never the counts and
// commit ids the parser takes from the logged line. Keep those from the original and
// the text from the filtered record, so a redacted secret is never stored.
function logged(original: RecordInput, filtered: RecordInput): RecordInput {
  const result: RecordInput = { ...filtered, entry: { ...filtered.entry } }
  const prompt = claudePrompt(original.entry)
  if (prompt !== undefined && prompt !== claudePrompt(filtered.entry)) {
    (result.entry as SignalledEntry).classifierSignals = messageSignals(turnText(prompt))
  }
  readings(original.entry, result.entry)
  // The tool names a deferred-tools line lists are read as logged, as a shared-only line keeps them.
  const added = (original.entry as { attachment?: { type?: string } }).attachment
  if (added?.type === 'deferred_tools_delta') (result.entry as { attachment?: unknown }).attachment = added
  // Shell command names are read from the logged line too: redaction can change a name or split a command.
  const names = bashCommandsOfEntry(original.entry)
  const kept = result.entry.message as { pinnedBashCommands?: string[] } | undefined
  if (names.length && kept && JSON.stringify(names) !== JSON.stringify(kept.pinnedBashCommands ?? bashCommandsOfEntry(result.entry))) {
    result.entry.message = { ...kept, pinnedBashCommands: names } as JournalEntry['message']
  }
  if (original.results) result.results = original.results
  else delete result.results
  const chars = (original.entry.message as { estimatedOutputChars?: number } | undefined)?.estimatedOutputChars
  const message = result.entry.message as { estimatedOutputChars?: number } | undefined
  if (message) {
    const { estimatedOutputChars: _, ...rest } = message
    result.entry.message = (chars === undefined ? rest : { ...rest, estimatedOutputChars: chars }) as JournalEntry['message']
  }
  return result
}

// A shell command whose redaction changes whether it reads as a lookup keeps the reading taken before it.
function readings(original: JournalEntry, filtered: JournalEntry) {
  const before = (original.message as { content?: unknown } | undefined)?.content
  const message = filtered.message as { content?: unknown } | undefined
  if (!Array.isArray(before) || !Array.isArray(message?.content)) return
  const command = (block: unknown) => (block as { type?: string; input?: { command?: unknown } } | undefined)?.type === 'tool_use'
    ? (block as { input?: { command?: unknown } }).input?.command : undefined
  let content: unknown[] | undefined
  message.content.forEach((block, i) => {
    const logged = command(before[i])
    const kept = command(block)
    if (typeof logged !== 'string' || logged === kept) return
    const readShaped = isReadShapedBashCommand(logged)
    if (readShaped === (typeof kept === 'string' && isReadShapedBashCommand(kept))) return
    content ??= [...message.content as unknown[]]
    content[i] = { ...block as object, readShaped }
  })
  if (content) filtered.message = { ...message, content } as JournalEntry['message']
}

/**
 * A status record is the projection of a logged line. When the frame stores that
 * line unchanged, the record is the line's position in the frame instead of a copy.
 */
type StatusRecord = RecordInput | number | null

export function encodeStatus(records: StatusRecord[]) {
  const text = JSON.stringify(records)
  return text.length < 2048 ? text : compress(Buffer.from(text))
}

/** The record a reader rebuilds from a stored line, in the shape a stored copy decodes to. */
export function storedRecord(text: string) {
  return JSON.parse(JSON.stringify(project(JSON.parse(text) as JournalEntry))) as RecordInput | null
}

export class StatusProjection {
  private records: StatusRecord[] | null = []
  private stored = 0

  add(raw: Buffer, line: FilteredLine) {
    const position = this.stored
    if (line.serialized !== undefined) this.stored++
    if (!this.records) return
    if (line.parsed === undefined) {
      // A discarded dump could supply the first cwd or session metadata.
      const sidechain = raw.includes('"isSidechain"') && !raw.includes('"isSidechain":false')
      if (sidechain || raw.includes('"toolUseResult"') || raw.includes('"attachment"')) this.records = null
      else if (raw.includes('"cwd"')) this.records.push(null)
      return
    }
    if (!line.parsed || typeof line.parsed !== 'object') {
      this.records = null
      return
    }
    // A reduced tool result may shrink below the parser's large-line threshold.
    const large = raw.length > LARGE_STREAM_LINE_BYTES
    const sharedOnly = line.blobs.length > 0 && Object.keys(line.ruleDeltas).length === 1
    let input = line.unchanged && !large ? project(line.parsed as JournalEntry)
      : large ? largeInput(raw) : project(parseJsonlLine(raw))
    // The stored line projects to this record when it is the logged line, or when filtering left the projection as logged.
    let stored = line.unchanged && !large
    if (!line.unchanged && !sharedOnly) {
      const filtered = large ? largeInput(line.serialized!) : project(line.parsed as JournalEntry)
      if (!input !== !filtered) {
        this.records = null
        return
      }
      if (input && JSON.stringify(input) !== JSON.stringify(filtered)) input = logged(input, filtered!)
      else stored = !large
    }
    if (input) this.records.push(stored ? position : input)
  }

  finish(dropped: boolean) {
    if (!this.records) return null
    if (dropped) this.records.push(null)
    return encodeStatus(this.records)
  }
}

/** What `StatusInputs` gathered, in a form a worker can post back. */
export type StatusInputsData = { entries: JournalEntry[]; sessionMeta: SessionMeta; toolResultMeta: [string, ToolResultMeta][] }

export class StatusInputs {
  entries: JournalEntry[] = []
  sessionMeta = emptySessionMeta()
  toolResultMeta = new Map<string, ToolResultMeta>()

  /** Inputs another thread gathered from the same frames, as this thread would have. */
  static restore(previous: Omit<ClaudeFileParse, 'turns'> | undefined, data: StatusInputsData) {
    const input = new StatusInputs(previous)
    input.entries = data.entries
    input.sessionMeta = data.sessionMeta
    input.toolResultMeta = new Map(data.toolResultMeta)
    return input
  }

  data(): StatusInputsData {
    return { entries: this.entries, sessionMeta: this.sessionMeta, toolResultMeta: [...this.toolResultMeta] }
  }

  constructor(private readonly previous?: Omit<ClaudeFileParse, 'turns'>) {
    if (!previous) return
    this.sessionMeta = {
      title: previous.title, isSidechain: !!previous.isSidechain, parentSessionId: previous.parentSessionId,
      prLinks: previous.prLinks ?? [], agentSpawnLinks: previous.agentSpawnLinks ?? {},
      ambiguousSpawnAgentIds: previous.ambiguousSpawnAgentIds ?? [],
    }
  }

  append(data: string | Uint8Array, codec: FrameInput['compression'], frameLines?: () => string[]) {
    const text = typeof data === 'string' ? data : decompress(data, codec).toString('utf8')
    let lines: string[] | undefined
    for (const value of JSON.parse(text) as StatusRecord[]) {
      let record = value as RecordInput | null
      if (typeof value === 'number') {
        lines ??= frameLines?.()
        const line = lines?.[value]
        if (line === undefined) throw new Error('A status record points to a line its frame does not hold')
        record = storedRecord(line)
      }
      if (!record) {
        if (!this.previous?.workingDirectory && !this.entries.some(entry => typeof entry.cwd === 'string' && entry.cwd.trim())) return false
        continue
      }
      const { entry, results, session } = record
      this.entries.push(entry)
      if (results) for (const [id, meta] of results) this.toolResultMeta.set(id, meta)
      if (!session) continue
      const meta = this.sessionMeta
      if (session.title) meta.title = session.title
      meta.isSidechain ||= session.isSidechain
      meta.parentSessionId ??= session.parentSessionId
      for (const url of session.prLinks) if (!meta.prLinks.includes(url)) meta.prLinks.push(url)
      for (const [agent, spawn] of Object.entries(session.agentSpawnLinks)) meta.agentSpawnLinks[agent] ??= spawn
      for (const id of session.ambiguousSpawnAgentIds) {
        if (!(id in meta.agentSpawnLinks) && !meta.ambiguousSpawnAgentIds.includes(id)) meta.ambiguousSpawnAgentIds.push(id)
      }
    }
    return true
  }
}
