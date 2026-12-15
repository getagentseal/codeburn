import { LARGE_STREAM_LINE_BYTES } from '../fs-utils.js'
import {
  collectSessionMeta, collectToolResultMeta, compactEntry, emptySessionMeta, parseJsonlLine, parseLargeJsonl,
  type SessionMeta, type ToolResultMeta,
} from '../parser.js'
import type { JournalEntry } from '../types.js'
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

export class StatusProjection {
  private records: RecordInput[] | null = []

  add(raw: Buffer, line: FilteredLine) {
    if (!this.records || line.parsed === undefined) return
    if (!line.parsed || typeof line.parsed !== 'object') {
      this.records = null
      return
    }
    // A reduced tool result may shrink below the parser's large-line threshold.
    const large = raw.length > LARGE_STREAM_LINE_BYTES
    const input = large ? largeInput(line.unchanged ? raw : line.serialized!) : project(line.parsed as JournalEntry)
    if (!line.unchanged) {
      const original = large ? largeInput(raw) : project(parseJsonlLine(raw))
      if (JSON.stringify(input) !== JSON.stringify(original)) {
        this.records = null
        return
      }
    }
    if (input) this.records.push(input)
  }

  finish() {
    if (!this.records) return null
    const text = JSON.stringify(this.records)
    return text.length < 2048 ? text : compress(Buffer.from(text))
  }
}

export class StatusInputs {
  readonly entries: JournalEntry[] = []
  readonly sessionMeta = emptySessionMeta()
  readonly toolResultMeta = new Map<string, ToolResultMeta>()

  append(data: string | Uint8Array, codec: FrameInput['compression']) {
    const text = typeof data === 'string' ? data : decompress(data, codec).toString('utf8')
    for (const { entry, results, session } of JSON.parse(text) as RecordInput[]) {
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
  }
}
