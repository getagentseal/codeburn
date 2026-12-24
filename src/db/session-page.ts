// The page of one Claude Code session in a resident server. The main log is read, because which of its lines are prompts stands only there.
// Its helpers are rows here: thousands of logs that need not be opened. A row counts only while its log is the file it was read from.
import { existsSync, statSync, type BigIntStats } from 'node:fs'
import { basename } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { isBackgroundKey } from '../claude-background.js'
import { findClaudeSession } from '../context-tree.js'
import { costByModel, helperFiles, openPrompt, openPrWork, openSession, redact, sumParts, type OpenSession, type SessionFacts, type StoredHelper, type StoredSide } from '../session-why.js'
import { each } from './rows.js'
import { SAYS } from './fast/pr-commands.js'
import { callReader } from './projects.js'
import { deletedSession } from './session-page-deleted.js'

/** What the desktop app asks of a session: its page, one prompt of it, its pull requests, or the stored figures of one with a very long log. */
export type PageQuestion = { prompt?: number; prWork?: boolean; stored?: boolean }

type Row = Record<string, unknown>

/** `of`: only the helpers with these logs. */
function claudeSide(db: DatabaseSync, provider: number, file: string, of?: string[]): StoredSide {
  const rows = <T>(sql: string, ...args: Array<string | number>) => db.prepare(sql).all(...args) as T[]
  const unchanged = (path: string, row: { size_bytes: number; mtime_ms: number }) => {
    const now = statSync(path, { throwIfNoEntry: false })
    return now?.size === row.size_bytes && Math.floor(now.mtimeMs) === row.mtime_ms
  }
  const callsOf = callReader(db)
  const under = file.replace(/\.jsonl$/, '/subagents/')
  /** One log each. A helper that has two is counted for both together. */
  const logs = rows<{ session: number; native: string; path: string; size_bytes: number; mtime_ms: number }>(
    `SELECT s.id session, s.native_id native, r.path, r.size_bytes, r.mtime_ms FROM sessions s CROSS JOIN sources r ON r.id = s.source_id
     WHERE s.provider_id = ? AND ${of ? 'r.path IN (SELECT value FROM json_each(?))' : 'r.path >= ? AND r.path < ?'} AND (SELECT count(*) FROM session_records x WHERE x.session_id = s.id) = 1`,
    provider, ...of ? [JSON.stringify(of)] : [under, under.slice(0, -1) + '0'])
  const helpers = new Map<string, StoredHelper>()
  const byId = new Map<number, StoredHelper>()
  for (const { session, native, path, ...stamp } of logs) {
    if (native !== basename(path, '.jsonl') || !unchanged(path, stamp)) continue
    const helper: StoredHelper = { models: [], calls: 0, cost: 0, startTs: Infinity, spawnIds: [], callList: () => callsOf(session), commands: () => commands().get(session) ?? [] }
    helpers.set(path, helper)
    byId.set(session, helper)
  }
  const ids = JSON.stringify([...byId.keys()])
  for (const row of rows<{ session: number; model: string; calls: number; cost: number; ts: number }>(
    `SELECT d.session_id session, m.name model, sum(d.calls) calls, sum(d.cost_usd) cost, min(d.first_ts) ts FROM json_each(?) x
     CROSS JOIN session_day d INDEXED BY session_day_session ON d.session_id = x.value CROSS JOIN models m ON m.id = d.model_id GROUP BY 1, 2 ORDER BY min(d.first_ts), min(d.first_call_id)`, ids)) {
    const helper = byId.get(row.session)!
    helper.models.push(row.model)
    helper.calls += row.calls
    helper.cost += row.cost
    helper.startTs = Math.min(helper.startTs, row.ts)
  }
  for (const row of rows<{ session: number; tool: string }>(`SELECT c.session_id session, a.spawn_tool_use_id tool FROM json_each(?) x CROSS JOIN calls c INDEXED BY calls_session ON c.session_id = x.value
    CROSS JOIN call_subagents a ON a.call_id = c.id WHERE c.has_agent_spawn = 1 AND a.spawn_tool_use_id IS NOT NULL
    UNION SELECT l.parent_session_id, l.tool_use_id FROM json_each(?) x CROSS JOIN agent_spawn_links l ON l.parent_session_id = x.value WHERE l.tool_use_id IS NOT NULL`, ids, ids)) byId.get(row.session)!.spawnIds.push(row.tool)

  let said: Map<number, ReturnType<StoredHelper['commands']>> | undefined
  /** Only what can speak of a pull request: one command in fifteen. By time: a log that was read in pieces has its rows in another order. */
  function commands() {
    if (said) return said
    said = new Map()
    for (const row of each(db.prepare(`SELECT c.session_id session, c.ts_text, c.ts, tc.command FROM json_each(?) x CROSS JOIN calls c INDEXED BY calls_session ON c.session_id = x.value
      CROSS JOIN tool_calls tc ON tc.call_id = c.id WHERE c.counted = 1 AND ${SAYS} ORDER BY c.ts, c.id, tc.step, tc.position`), ids) as Iterable<Row>) {
      const id = row['session'] as number
      if (!said.has(id)) said.set(id, [])
      said.get(id)!.push({ timestamp: (row['ts_text'] as string | null) ?? new Date(row['ts'] as number).toISOString(), toolSequence: [[{ tool: 'Bash', command: row['command'] as string }]] })
    }
    return said
  }

  return {
    helper: path => helpers.get(path),
    background(upTo) {
      const [main] = rows<{ session: number; read: number }>(`SELECT s.id session, r.size_bytes read FROM sources r CROSS JOIN sessions s ON s.provider_id = r.provider_id AND s.native_id = ?
        WHERE r.provider_id = ? AND r.path = ?`, basename(file, '.jsonl'), provider, file)
      return main && main.read >= upTo ? callsOf(main.session).filter(call => isBackgroundKey(call.deduplicationKey)) : undefined
    },
  }
}

/** The sessions somebody looks at, without their text. A prompt opened after that needs only its own lines. */
const KEPT = 3
const KEPT_MS = 10 * 60_000
const kept = new Map<string, { log: BigIntStats; open: OpenSession; timer: NodeJS.Timeout }>()

function keep(file: string, log: BigIntStats, open: OpenSession): void {
  clearTimeout(kept.get(file)?.timer)
  kept.delete(file)
  kept.set(file, { log, open, timer: setTimeout(() => kept.delete(file), KEPT_MS).unref() })
  for (const [oldest, { timer }] of kept) {
    if (kept.size <= KEPT) break
    clearTimeout(timer)
    kept.delete(oldest)
  }
}

export type StoredSession = { id: number; native: string; title: string | null; project: string | null; last: number; provider: number }

/** To read a log of this size can take most of a second. */
const VERY_LONG = 200n * 1024n * 1024n

async function facts(db: DatabaseSync, { id, native, title, project, last, provider }: StoredSession, path: string | undefined): Promise<SessionFacts> {
  const calls = callReader(db)(id)
  const background = calls.filter(call => isBackgroundKey(call.deduplicationKey)).reduce((sum, call) => sum + call.costUSD, 0)
  const under = path?.replace(/\.jsonl$/, '/subagents/')
  const [helpers, args] = under === undefined ? ['sessions s WHERE s.parent_session_id = ? AND s.is_sidechain = 1', [id]]
    : ['sessions s CROSS JOIN sources r ON r.id = s.source_id WHERE s.provider_id = ? AND r.path >= ? AND r.path < ?', [provider, under, under.slice(0, -1) + '0']]
  const { cost, count } = db.prepare(`SELECT coalesce(sum((SELECT sum(d.cost_usd) FROM session_day d INDEXED BY session_day_session WHERE d.session_id = s.id)), 0) cost, count(*) count FROM ${helpers}`)
    .get(...args as Array<string | number>) as { cost: number; count: number }
  const { first } = db.prepare('SELECT min(ts) first FROM turns WHERE session_id = ?').get(id) as { first: number }
  return {
    sessionId: native, title: redact(title ?? ''), project: project ?? '', startedAt: new Date(first).toISOString(), endedAt: new Date(last).toISOString(),
    cost: calls.reduce((sum, call) => sum + call.costUSD, 0), ...(background > 0 && { backgroundCost: background }), calls: calls.filter(call => !call.supplementaryAccounting).length,
    ...sumParts(calls), models: costByModel(calls), helperCost: cost, helperCount: path === undefined ? count : (await helperFiles(path)).length,
  }
}

/** The answer as the app reads it, or undefined for a session this cannot open: another tool's, or one that is not stored. */
export async function sessionPage(db: DatabaseSync, id: string, { prompt, prWork, stored }: PageQuestion): Promise<unknown> {
  const found = db.prepare(`SELECT s.id, s.native_id native, s.title, s.working_directory project, s.last_ts last, r.path, s.provider_id provider FROM sessions s JOIN providers p ON p.id = s.provider_id
    JOIN sources r ON r.id = s.source_id WHERE p.name = 'claude' AND s.native_id = ? AND s.is_sidechain = 0`).get(id) as StoredSession & { path: string } | undefined
  if (!found) return undefined
  // A session two logs tell of can name the one of a helper.
  const isOwn = (path: string) => basename(path) === `${id}.jsonl`
  const path = isOwn(found.path) && existsSync(found.path) ? found.path : (await findClaudeSession(id))?.filePath
  if (path !== undefined && !isOwn(path)) return undefined
  if (path === undefined) return stored ? facts(db, found, path) : deletedSession(db, found)
  const now = statSync(path, { throwIfNoEntry: false, bigint: true })
  if (!now) return undefined
  if (stored) return now.size > VERY_LONG ? facts(db, found, path) : null
  const side = (of?: string[]) => claudeSide(db, found.provider, path, of)
  // A log that only grew has its lines where they were. A prompt is opened as the page that shows it was read, also while the session goes on.
  const before = kept.get(path)
  const { log, open, page } = before && (prompt !== undefined || prWork) && before.log.dev === now.dev && before.log.ino === now.ino && before.log.size <= now.size
    ? { ...before, page: undefined } : { log: now, ...await openSession(path, side()) }
  keep(path, log, open)
  if (prompt === undefined && !prWork) return page
  return prWork ? openPrWork(open, side()) : openPrompt(open, prompt!, side(open.helpers[prompt! - 1]?.map(h => h.file) ?? []))
}
