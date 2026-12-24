import type { DatabaseSync } from 'node:sqlite'
import type { LiveSessionInput } from '../live-session-model.js'

/** Preserve fractional timestamps and all subagent activity until reduction. */
export function readLiveInputs(db: DatabaseSync): LiveSessionInput[] {
  type LiveRow = Omit<LiveSessionInput, 'subagentActivityMs' | 'claudeConfigSourceId'> & { config_id: string | null }
  const rows = db.prepare(`SELECT id,provider,config_id,project,branch,model,context_tokens AS contextTokens,
    context_window AS contextWindow,started_ms AS startedMs,activity_ms AS lastActivityMs
    FROM report_live ORDER BY position`).all() as LiveRow[]
  const inputs = rows.map<LiveSessionInput>(({ config_id, ...row }) => ({
    ...row, ...(config_id !== null && { claudeConfigSourceId: config_id }), subagentActivityMs: [],
  }))
  for (const row of db.prepare('SELECT parent,activity_ms FROM report_live_agents ORDER BY parent,position').all()) {
    inputs[Number(row.parent)]!.subagentActivityMs.push(Number(row.activity_ms))
  }
  return inputs
}
