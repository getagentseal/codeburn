import { dateKey } from '../day-aggregator.js'
import type { DiscoveryClaims } from './derive.js'
import type { ArchiveTranslator } from './adapter.js'
import type { Call, DetailTable, Fact, Row, Session, SourceRow } from './schema.js'
import type { prepareSql } from './commit-sql.js'

export class Indexer {
  private readonly owners = new Map<string, string | null>()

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
      owner = (this.sql.sessionOwner.get({ provider, session_id })?.account as string | undefined) ?? null
      this.owners.set(session_id, owner)
    }
    return owner ? { ...call, account: owner, account_source: 'session-owner' } : call
  }

  write(source: SourceRow, frameId: number, filterVersion: number, translator: ArchiveTranslator, events: unknown[]) {
    const previousFrame = this.previousFrame ??= frameId - 1
    const { sql, counts } = this
    const { provider, id: source_id } = source
    const sessions = new Map<string, Session>()
    const lines = translator.translate(events, group_id => {
      if (this.claims && !this.claims.replace(group_id)) return null
      const removed = sql.replaceCalls.all({ provider, source_id, group_id })
      for (const row of removed) if (Number(row.frame_id) > previousFrame) counts.calls--
      for (const [table, facts] of sql.replaceFacts) {
        for (const row of facts.all({ provider, source_id, from: group_id + ':', to: group_id + ';' })) if (Number(row.frame_id) > previousFrame) counts[table]--
      }
      return removed[0]?.timestamp as string | null
    })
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
      if (line.promptId !== undefined) sql.turn({ ...fact, ...line.turn_facts, event_id: line.promptId }, this.claims?.claim('turns', line.promptId))
      if (line.calls?.length) {
        const anchor = timestamp && Number.isFinite(Date.parse(timestamp)) ? timestamp : line.anchor
        const date = anchor && Number.isFinite(Date.parse(anchor)) ? dateKey(anchor) : null
        const groups = this.claims && line.calls.length > 1 ? new Map<string, number>() : undefined
        for (const call of line.calls) {
          const group_id = line.groupId ?? call.event_id
          const counted = group_id === null ? 1 : groups?.get(group_id) ?? this.claims?.claim('calls', group_id)
          if (groups && group_id !== null) groups.set(group_id, counted!)
          sql.call({ ...fact, ...this.owned(provider, session_id, call), group_id, cwd: line.cwd ?? null, date }, counted)
        }
      }
      for (const tool of line.tools ?? []) sql.tool({ ...fact, ...tool }, this.claims?.claim('tool_uses', tool.event_id))
      for (const edit of line.edits ?? []) sql.edit({ ...fact, event_id: edit.event_id, path: edit.path }, this.claims?.claim('edits', edit.event_id))
      for (const error of line.errors ?? []) sql.error({ ...fact, ...error }, this.claims?.claim('errors', error.event_id))
      for (const [table, rows] of Object.entries(line.facts ?? {}) as [DetailTable, Row[]][]) {
        for (const row of rows) sql.detail[table]({ ...fact, ...row }, this.claims?.claim(table, row.event_id))
      }
      for (const update of line.updates ?? []) {
        sql.update(provider, source_id, update)
        if (update.table === 'calls' && update.set.account_source === 'session-owner') this.owners.set(String(update.where.session_id), update.set.account as string)
      }
      if (this.claims?.exhausted) this.claims = undefined
      position++
    }
    if (position !== events.length) throw new Error('Expected one translation per archived line')
    flushRange()
    for (const session of sessions.values()) {
      sql.session.run({ ...session, provider })
      counts.sessions += Number(sql.writtenSession.run({ source_id, session_id: session.session_id }).changes)
    }
  }
}
