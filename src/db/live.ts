import { readLiveInputs } from './live-inputs.js'
import { KEPT_BY_WRITER } from './kept.js'
import { sessionFault } from '../db-writer.js'
import { wholeTokens } from './token-repair.js'
import type { DatabaseSync } from 'node:sqlite'
import { collectLiveSessionInputs, LIVE_WINDOW_SECONDS, type LiveSessionInput } from '../live-sessions.js'
import type { ClaudeConfigOption } from '../menubar-json.js'
import { getAllProviders } from '../providers/index.js'
import type { SessionSource } from '../providers/types.js'
import { discoverConfigOptions } from '../usage-aggregator.js'

export type LiveSnapshot = {
  installed: Set<string>
  /// Place of each tool in the registry, the order reports list installed tools in.
  order?: Map<string, number>
  configs: ClaudeConfigOption[]
  inputs: LiveSessionInput[]
}

/** Reuse the completed parse's discovery. An installed tool can have no
 * billable calls, and a config may be idle in the requested date range. */
export async function captureLive(sources: SessionSource[], now = Date.now()): Promise<LiveSnapshot> {
  const configs = await discoverConfigOptions(sources.filter(source => source.provider === 'claude'))
  return {
    installed: new Set(sources.map(source => source.provider)),
    order: new Map((await getAllProviders()).map((provider, position) => [provider.name, position])),
    configs: [...configs.values()],
    // A running session's context size adds token counts straight from its file. They get the writer's repair.
    inputs: await collectLiveSessionInputs(now, LIVE_WINDOW_SECONDS, undefined, wholeTokens),
  }
}

export function indexLive(db: DatabaseSync, live?: LiveSnapshot): void {
  // A tool or a Claude folder with nothing left but kept sessions stays in the lists.
  const tools = db.prepare(`SELECT DISTINCT p.name FROM sessions s JOIN providers p ON p.id=s.provider_id
    WHERE s.retained_since IS NOT NULL AND ${KEPT_BY_WRITER}`).all().map(row => String(row.name))
  const folders = db.prepare(`SELECT id,label,path, EXISTS (SELECT 1 FROM report_slices r JOIN sessions s ON s.id=r.session_id
      WHERE r.source_key=c.id AND s.retained_since IS NOT NULL) kept
    FROM report_configs c WHERE id IN (SELECT source_key FROM report_slices) ORDER BY rowid`).all() as Array<ClaudeConfigOption & { kept: number }>
  db.exec('DELETE FROM report_installed; DELETE FROM report_configs')
  if (!live) return indexLiveRows(db, [])
  const provider = db.prepare('INSERT INTO report_installed(name, position) VALUES (?, ?)')
  // A tool the registry does not list comes after every tool it does.
  let unlisted = live.order?.size ?? 0
  for (const name of new Set([...live.installed, ...tools])) provider.run(name, live.order?.get(name) ?? unlisted++)
  const config = db.prepare('INSERT INTO report_configs VALUES (?,?,?)')
  for (const option of live.configs) config.run(option.id, option.label, option.path)
  // With one folder left the list is empty, so the last published one gives that folder too.
  const missing = folders.filter(folder => !live.configs.some(option => option.id === folder.id))
  if (missing.some(folder => folder.kept)) for (const option of missing) config.run(option.id, option.label, option.path)
  indexLiveRows(db, live.inputs)
}

/** The running sessions of a pass that read only some logs. The tools and folders are the ones of the last full pass.
 * The folders are listed only for the place of a session that was not running before. */
export async function liveInputs(db: DatabaseSync, known: readonly string[], now = Date.now()): Promise<LiveSessionInput[]> {
  const collect = (listed: boolean) => collectLiveSessionInputs(now, LIVE_WINDOW_SECONDS, known, wholeTokens, listed)
  const inputs = await collect(false)
  const order = new Map(readLiveInputs(db).map(({ id }, i) => [id, i]))
  return inputs.every(({ id }) => order.has(id)) ? inputs.sort((a, b) => order.get(a.id)! - order.get(b.id)!) : collect(true)
}

export function indexLiveRows(db: DatabaseSync, inputs: readonly LiveSessionInput[]): void {
  db.exec('DELETE FROM report_live')
  const session = db.prepare('INSERT INTO report_live VALUES (?,?,?,?,?,?,?,?,?,?,?)')
  const agent = db.prepare('INSERT INTO report_live_agents VALUES (?,?,?)')
  let position = 0
  for (const row of inputs) {
    // A running session is read from its file as it is written. One whose
    // values the table refuses is left off the list. It must not hold back
    // the generation of every other session.
    db.exec('SAVEPOINT live_row')
    try {
      session.run(position, row.id, row.provider, row.claudeConfigSourceId ?? null, row.project, row.branch, row.model,
        row.contextTokens, row.contextWindow, row.startedMs, row.lastActivityMs)
      // Only their number and the latest count, so they stand in the order of time and not of their files.
      for (const [j, ms] of [...row.subagentActivityMs].sort((a, b) => a - b).entries()) agent.run(position, j, ms)
      position++
    } catch (error) {
      if (sessionFault(error) === undefined) throw error
      db.exec('ROLLBACK TO live_row')
    }
    db.exec('RELEASE live_row')
  }
}

/** Liveness changes as a snapshot ages. Restore timestamps and let the normal
 * reducer recompute expiry, subagent folding, and idle seconds on every read. */
export function readLive(db: DatabaseSync): LiveSnapshot {
  const installed = new Set(db.prepare('SELECT name FROM report_installed').all().map(row => String(row.name)))
  const configs = db.prepare('SELECT id,label,path FROM report_configs ORDER BY rowid').all() as ClaudeConfigOption[]
  return { installed, configs, inputs: readLiveInputs(db) }
}
