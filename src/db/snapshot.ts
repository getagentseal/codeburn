import { readIdentities } from './identity.js'
import { originLookup } from './origins.js'
import { readBranchOrigins } from './branch-origins.js'
import { readLive, type LiveSnapshot } from './live.js'
import type { DatabaseSync } from 'node:sqlite'
import { each } from './rows.js'
import { openReadDatabase, assertWriterVersion } from './connection.js'
import { withUsageSnapshot, type UsageSnapshot } from './context.js'
import { readHistory } from './history.js'
import { readProjects } from './projects.js'
import { snapshotKey } from './refresh.js'
import { loadPricing } from '../models.js'
import { openFast } from './fast/index.js'

/** `serving` also offers the readers of the stored sums. Every other caller keeps the existing reader alone. */
export function snapshot(db: DatabaseSync, serving = false): UsageSnapshot {
  const identities = readIdentities(db)
  const fast = serving ? openFast(db) : undefined
  let origins: Map<string, string | null> | undefined
  let live: LiveSnapshot | undefined
  let history: ReturnType<typeof readHistory> | undefined
  return {
    origin: originLookup(db),
    identityLog: () => identities,
    live: () => (live ??= readLive(db)),
    projects: (range, provider, include) => {
      fast?.sessionsLoaded()
      return readProjects(db, range, provider, include)
    },
    ...(fast && { fast }),
    history: () => (history ??= readHistory(db, { lazyProjects: true })),
    branchOrigin(projectId) {
      origins ??= readBranchOrigins(db)
      return origins?.get(projectId) ?? null
    },
    agentDescription(sessionId) {
      const row = db
        .prepare(
          `SELECT s.agent_description FROM sessions s JOIN providers p ON p.id=s.provider_id
        WHERE p.name='claude' AND s.native_id=?`,
        )
        .get(sessionId)
      return String(row?.agent_description ?? '')
    },
    corrections(ids, range) {
      const rows = each(db.prepare(`SELECT session_native_id,model,ts FROM self_corrections
        WHERE ? IS NULL OR at_ms BETWEEN ? AND ?`), range?.start.getTime() ?? null, range?.start.getTime() ?? null, range?.end.getTime() ?? null)
      const seen = new Set<string>()
      const counts = new Map<string, number>()
      for (const row of rows) {
        if (ids && !ids.has(String(row.session_native_id))) continue
        const model = String(row.model)
        const key = model + ':' + row.ts
        if (seen.has(key)) continue
        seen.add(key)
        counts.set(model, (counts.get(model) ?? 0) + 1)
      }
      return counts
    },
  }
}

/** Pin the readiness check and all report queries to the same WAL snapshot. */
export async function withReportDatabase<T>(fn: (db: DatabaseSync) => Promise<T>): Promise<T> {
  const db = openReadDatabase()
  try {
    db.exec('BEGIN')
    assertWriterVersion(db)
    const ready = () => db.prepare("SELECT value FROM state WHERE key='snapshot:ready'").get()?.value === snapshotKey(db)
    // A program that stays open still has the prices of its last report.
    if (!ready()) await loadPricing({ localOnly: true })
    if (!ready()) {
      throw new Error('No complete SQLite snapshot for the current configuration. Run db refresh first.')
    }
    return await fn(db)
  } finally {
    db.close()
  }
}

export function previewReport<T>(fn: () => Promise<T>) {
  return withReportDatabase(db => withUsageSnapshot(snapshot(db), fn))
}
