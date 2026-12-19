import { dateKey } from '../day-aggregator.js'
import type { DiscoveryClaims } from './derive.js'
import type { ArchiveTranslator } from './adapter.js'
import type { SQLInputValue } from 'node:sqlite'
import type { Call, DetailTable, Fact, Row, Session, SourceRow, Update } from './schema.js'
import type { FactWriter, prepareSql } from './commit-sql.js'

type Held = { fact: FactWriter; values: SQLInputValue[]; gone?: true }
/** What a source made in this step has in the database: groups (and `<group>:` prefixes), and tool and edit IDs. */
type Stored = { groups: Set<string>; events: Set<string> }

function prefixes(id: string, add: (prefix: string) => void) {
  for (let at = id.indexOf(':'); at >= 0; at = id.indexOf(':', at + 1)) add(id.slice(0, at))
}

/**
 * A frame's facts for a source made in this step, held until the frame ends. A streamed message is logged once per
 * content block and each copy replaces the last; a tool result updates its tool use. Both are done here on rows that
 * never reached the database, so only the last copy, already updated, is inserted. Whatever might touch a row in the
 * database writes the held rows first and goes through SQL.
 */
class Hold {
  private rows: Held[] = []
  private readonly calls = new Map<string, Held[]>()
  private readonly events = new Map<string, Held[]>()
  private readonly prefixed = new Map<string, Held[]>()

  constructor(private readonly stored: Stored) {}

  private index(map: Map<string, Held[]>, key: string, held: Held) {
    const list = map.get(key)
    if (list) list.push(held)
    else map.set(key, [held])
  }

  add(fact: FactWriter, row: object, counted?: number) {
    const held: Held = { fact, values: fact.valuesOf(row, counted) }
    this.rows.push(held)
    const { table } = fact
    const id = (row as Record<string, unknown>)[table === 'calls' ? 'group_id' : 'event_id']
    if (typeof id !== 'string') return
    if (table === 'calls') this.index(this.calls, id, held)
    if (table === 'tool_uses' || table === 'edits') this.index(this.events, table + '\0' + id, held)
    if (table === 'tool_uses' || table === 'errors') prefixes(id, prefix => this.index(this.prefixed, prefix, held))
  }

  /** Replaces a group none of whose rows reached the database; the timestamp of its first held copy, as SQL returns. */
  replace(group: string) {
    const drop = (list: Held[] | undefined) => {
      let first: Held | undefined
      for (const held of list ?? []) {
        if (held.gone) continue
        held.gone = true
        held.fact.dropped(held.values)
        first ??= held
      }
      return first
    }
    const first = drop(this.calls.get(group))
    this.calls.delete(group)
    drop(this.prefixed.get(group))
    this.prefixed.delete(group)
    return first?.values[first.fact.keys.indexOf('timestamp')] as string | null | undefined
  }

  /** Updates held tool uses or edits by ID when none of that ID reached the database; false: SQL must do it. */
  update({ table, where, set, anySource }: Update) {
    if (anySource || (table !== 'tool_uses' && table !== 'edits')) return false
    const keys = Object.keys(where)
    const id = where.event_id
    if (keys.length !== 1 || typeof id !== 'string' || this.stored.events.has(table + '\0' + id)) return false
    const list = this.events.get(table + '\0' + id)
    if (!list) return true
    const columns = Object.keys(set).map(column => list[0]!.fact.keys.indexOf(column))
    if (columns.some(at => at < 0)) return false
    const values = Object.values(set) as SQLInputValue[]
    // As SQL would, the update fails on a value it cannot bind, before changing any row.
    if (values.some(value => value === undefined)) return false
    for (const held of list) {
      if (held.gone) continue
      columns.forEach((at, index) => { held.values[at] = values[index]! })
    }
    return true
  }

  flush() {
    const rows = this.rows
    this.rows = []
    this.calls.clear()
    this.events.clear()
    this.prefixed.clear()
    for (const held of rows) {
      if (held.gone) continue
      const { fact, values } = held
      fact.put(values)
      const id = values[fact.keys.indexOf(fact.table === 'calls' ? 'group_id' : 'event_id')]
      if (typeof id !== 'string') continue
      if (fact.table === 'calls') this.stored.groups.add(id)
      if (fact.table === 'tool_uses' || fact.table === 'edits') this.stored.events.add(fact.table + '\0' + id)
      if (fact.table === 'tool_uses' || fact.table === 'errors') prefixes(id, prefix => this.stored.groups.add(prefix))
    }
  }

  /** True when the database may hold rows of the group. */
  stores(group: string) {
    return this.stored.groups.has(group)
  }
}

export class Indexer {
  private readonly owners = new Map<string, string | null>()
  /** Per source created in this step: what of it is in the database. */
  private readonly newSources = new Map<number, Stored>()
  private hold: Hold | undefined

  constructor(
    private readonly sql: ReturnType<typeof prepareSql>,
    private readonly counts: Record<string, number>,
    private readonly version: number,
    private previousFrame: number | undefined,
    public claims?: DiscoveryClaims,
  ) {}

  // A session's owner line can sit in another source, such as the main log of a subagent's file.
  private owned(provider: string, session_id: string, call: Call): Call {
    if (call.account_source === undefined || call.account_source === 'session-owner') return call
    let owner = this.owners.get(session_id)
    if (owner === undefined) {
      this.hold?.flush()
      owner = (this.sql.sessionOwner.get({ provider, session_id })?.account as string | undefined) ?? null
      this.owners.set(session_id, owner)
    }
    return owner ? { ...call, account: owner, account_source: 'session-owner' } : call
  }

  /** A source made in this step holds no facts yet, so a group it has not written has nothing to replace. */
  startNewSource(source_id: number) {
    this.newSources.set(source_id, { groups: new Set(), events: new Set() })
  }

  /** A replay's last frame per source: past it the source is never written again, and what it stored is let go. */
  lastFrames?: Map<number, number>

  write(source: SourceRow, frameId: number, filterVersion: number, translator: ArchiveTranslator, events: unknown[]) {
    const previousFrame = this.previousFrame ??= frameId - 1
    const { sql, counts } = this
    const { provider, id: source_id } = source
    const sessions = new Map<string, Session>()
    const stored = this.newSources.get(source_id)
    const hold = this.hold = stored && new Hold(stored)
    const lines = translator.translate(events, group_id => {
      if (this.claims && !this.claims.replace(group_id)) return null
      if (hold && !hold.stores(group_id)) return hold.replace(group_id) ?? null
      hold?.flush()
      const removed = sql.replaceCalls.all({ provider, source_id, group_id })
      for (const row of removed) if (Number(row.frame_id) > previousFrame) counts.calls--
      for (const [table, facts] of sql.replaceFacts) {
        for (const row of facts.all({ provider, source_id, from: group_id + ':', to: group_id + ';' })) if (Number(row.frame_id) > previousFrame) counts[table]--
      }
      return removed[0]?.timestamp as string | null
    })
    const put = (fact: unknown, row: object, counted?: number) => {
      if (hold) hold.add(fact as FactWriter, row, counted)
      else (fact as FactWriter)(row, counted)
    }
    let start = 0
    let position = 0
    let current: Session | undefined
    function flushRange() {
      if (!current) return
      sql.range.run({ provider, frame_id: frameId, position: start, length: position - start,
        session_id: current.session_id, turn_number: current.turn_number })
      counts.line_ranges++
      start = position
    }
    for (const line of lines) {
      const { sessionId: session_id, turn: turn_number, timestamp } = line
      if (current?.session_id !== session_id || current.turn_number !== turn_number) {
        flushRange()
        current = { source_id, session_id, turn_number, anchor: line.anchor }
        sessions.set(session_id, current)
      }
      current.anchor = line.anchor
      const fact: Fact = { provider, source_id, session_id, turn_number, frame_id: frameId, position,
        filter_version: filterVersion, translator_version: this.version, timestamp, event_id: null }
      if (line.promptId !== undefined) put(sql.turn, { ...fact, ...line.turn_facts, event_id: line.promptId }, this.claims?.claim('turns', line.promptId))
      if (line.calls?.length) {
        const anchor = timestamp && Number.isFinite(Date.parse(timestamp)) ? timestamp : line.anchor
        const date = anchor && Number.isFinite(Date.parse(anchor)) ? dateKey(anchor) : null
        const groups = this.claims && line.calls.length > 1 ? new Map<string, number>() : undefined
        for (const call of line.calls) {
          const group_id = line.groupId ?? call.event_id
          const counted = group_id === null ? 1 : groups?.get(group_id) ?? this.claims?.claim('calls', group_id)
          if (groups && group_id !== null) groups.set(group_id, counted!)
          put(sql.call, { ...fact, ...this.owned(provider, session_id, call), group_id, cwd: line.cwd ?? null, date }, counted)
        }
      }
      for (const tool of line.tools ?? []) put(sql.tool, { ...fact, ...tool }, this.claims?.claim('tool_uses', tool.event_id))
      for (const edit of line.edits ?? []) put(sql.edit, { ...fact, event_id: edit.event_id, path: edit.path }, this.claims?.claim('edits', edit.event_id))
      for (const error of line.errors ?? []) put(sql.error, { ...fact, ...error }, this.claims?.claim('errors', error.event_id))
      for (const [table, rows] of Object.entries(line.facts ?? {}) as [DetailTable, Row[]][]) {
        for (const row of rows) put(sql.detail[table], { ...fact, ...row }, this.claims?.claim(table, row.event_id))
      }
      for (const update of line.updates ?? []) {
        if (!hold?.update(update)) {
          hold?.flush()
          sql.update(provider, source_id, update)
        }
        if (update.table === 'calls' && update.set.account_source === 'session-owner') this.owners.set(String(update.where.session_id), update.set.account as string)
      }
      if (this.claims?.exhausted) this.claims = undefined
      position++
    }
    if (position !== events.length) throw new Error('Expected one translation per archived line')
    hold?.flush()
    this.hold = undefined
    if (this.lastFrames?.get(source_id) === frameId) this.newSources.delete(source_id)
    flushRange()
    for (const session of sessions.values()) {
      sql.session.run({ ...session, provider })
      counts.sessions += Number(sql.writtenSession.run({ source_id, session_id: session.session_id }).changes)
    }
  }
}
