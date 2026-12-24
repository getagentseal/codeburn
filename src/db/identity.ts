import type { DatabaseSync } from 'node:sqlite'
import { identityId, readIdentityLog, type IdentityEntry, type IdentityLog } from '../claude-identity.js'
import { claudeConfigSourceId } from '../providers/claude.js'

export type { IdentityLog }

export async function captureIdentities(): Promise<IdentityLog | null> {
  return readIdentityLog()
}

// Only keep report fields, never an identity log blob or Claude's account file.
// The folder key already used by the selector is sufficient for call attribution.
function display(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 256 || !value) return undefined
  return /[\x00-\x1f\x7f]|\S+@\S+\.\S+|\b(?:sk-|bearer\s+|gh[opusr]_|github_pat_)/i.test(value) ? undefined : value
}

function isHash(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f\d]{12}$/i.test(value)
}

function projection(log: IdentityLog): IdentityLog {
  const entries: IdentityEntry[] = []
  const labels: Record<string, string> = Object.create(null)
  for (const entry of log.entries) {
    const { accountHash, orgHash, observedAt, configDir } = entry
    if (!isHash(accountHash) || (orgHash && !isHash(orgHash))) {
      throw new Error('Invalid Claude identity hash in history')
    }
    const plan = display(entry.plan)
    entries.push({
      accountHash, ...(orgHash && { orgHash }), label: display(entry.label) ?? '',
      ...(plan && { plan }), observedAt: new Date(observedAt).toISOString(),
      configDir: claudeConfigSourceId(configDir),
    })
    for (const key of [identityId(entry), orgHash]) {
      if (!key) continue
      const label = display(log.labels[key])
      if (label) labels[key] = label
    }
  }
  return { version: 1, entries, labels, configKeys: 'source-id' }
}

/** Publish alongside report rows so an account switch never straddles snapshots. */
export function indexIdentities(db: DatabaseSync, log: IdentityLog | null): void {
  db.prepare("INSERT OR REPLACE INTO state(key,value) VALUES ('snapshot:identities',?)")
    .run(JSON.stringify(log && projection(log)))
}

export function readIdentities(db: DatabaseSync): IdentityLog | null {
  const row = db.prepare("SELECT value FROM state WHERE key='snapshot:identities'").get()
  if (!row) return null
  return JSON.parse(String(row.value)) as IdentityLog | null
}
