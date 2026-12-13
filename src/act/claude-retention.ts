import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'

import { getClaudeConfigDirs } from '../providers/claude.js'
import { sha256 } from './backup.js'
import type { ActionPlan } from './types.js'

export const CLAUDE_RETENTION_MIN_DAYS = 1
export const CLAUDE_RETENTION_MAX_DAYS = 36500
export const CLAUDE_RETENTION_DEFAULT_DAYS = 30

export type ClaudeRetentionTarget = {
  settingsPath: string
  /// Config dirs that also hold a settings file but were left unchanged.
  skippedPaths: string[]
}

function isWslUncPath(path: string): boolean {
  return /^\\\\wsl(?:\$|\.localhost)\\/i.test(path)
}

async function readSettingsObject(settingsPath: string): Promise<{ settings: Record<string, unknown>; expectedHash: string | null }> {
  let buf: Buffer
  try {
    buf = await readFile(settingsPath)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return { settings: {}, expectedHash: null }
    throw err
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(buf.toString('utf-8'))
  } catch {
    throw new Error(`${settingsPath} is not valid JSON; refusing to overwrite it. Fix the file, then re-run.`)
  }
  if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') {
    throw new Error(`${settingsPath} does not contain a JSON object; refusing to overwrite it.`)
  }
  return { settings: parsed as Record<string, unknown>, expectedHash: sha256(buf) }
}

/// The settings file a retention write targets: the first config dir holding
/// one, else the first dir. WSL homes are never written through their UNC
/// path; dirs past the target that also hold a settings file are reported
/// as skipped so the caller can say so.
export async function resolveClaudeRetentionTarget(
  configDirs?: string[],
): Promise<ClaudeRetentionTarget | null> {
  const dirs = configDirs ?? await getClaudeConfigDirs()
  const writable = dirs.filter(dir => !isWslUncPath(dir))
  if (writable.length === 0) return null
  let target: string | null = null
  const skippedPaths: string[] = []
  for (const dir of writable) {
    const settingsPath = join(dir, 'settings.json')
    // Existence only (metadata): an unreadable file still counts as the
    // target, and the plan builder then refuses it with a clear error
    // instead of silently writing a different config dir.
    const exists = await stat(settingsPath).then(s => s.isFile(), () => false)
    if (!exists) continue
    if (target === null) target = settingsPath
    else skippedPaths.push(settingsPath)
  }
  return { settingsPath: target ?? join(writable[0]!, 'settings.json'), skippedPaths }
}

export function validateRetentionDays(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < CLAUDE_RETENTION_MIN_DAYS || value > CLAUDE_RETENTION_MAX_DAYS) {
    throw new Error(`cleanupPeriodDays must be a whole number of days between ${CLAUDE_RETENTION_MIN_DAYS} and ${CLAUDE_RETENTION_MAX_DAYS}.`)
  }
  return value
}

/// Build the journaled plan that sets cleanupPeriodDays, or removes it when
/// days is null (back to the tool's own default). Every other key in the
/// file is preserved; an unparseable file is refused, never reset.
export async function buildClaudeRetentionPlan(
  days: number | null,
  target: ClaudeRetentionTarget,
  opts: { yes?: boolean } = {},
): Promise<ActionPlan & { shortenedFrom: number | null }> {
  if (days !== null) validateRetentionDays(days)
  const { settings, expectedHash } = await readSettingsObject(target.settingsPath)
  const current = settings['cleanupPeriodDays']
  const currentDays = typeof current === 'number' ? current : CLAUDE_RETENTION_DEFAULT_DAYS
  const nextDays = days ?? CLAUDE_RETENTION_DEFAULT_DAYS
  const shortened = nextDays < currentDays
  if (shortened && !opts.yes) {
    throw new Error(`Retention would drop from ${currentDays} to ${nextDays} days. Claude Code deletes older transcripts at its next start; undo restores the setting but not deleted transcripts.\nRe-run with --yes to apply.`)
  }
  if (days === null) delete settings['cleanupPeriodDays']
  else settings['cleanupPeriodDays'] = days
  return {
    shortenedFrom: shortened ? currentDays : null,
    kind: 'claude-retention',
    findingId: 'claude-retention',
    description: days === null
      ? `Remove cleanupPeriodDays from ${target.settingsPath} (back to the default retention)`
      : `Set cleanupPeriodDays to ${days} in ${target.settingsPath}`,
    changes: [{
      op: 'edit',
      path: target.settingsPath,
      content: JSON.stringify(settings, null, 2) + '\n',
      expectedHash,
    }],
  }
}
