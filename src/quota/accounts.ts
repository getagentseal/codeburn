import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { currentClaudeMarker, identityId, readIdentityLog, type IdentityLog } from '../claude-identity.js'
import { readConfig, saveConfig, type CodeburnConfig } from '../config.js'
import { discoverClaudeConfigSources, resolveClaudeConfigDir, type ClaudeConfigSource } from '../providers/claude.js'
import { CLAUDE_ACCOUNT_KEY, MAX_READING_AGE_MS, loadLastReadings, lockLastReadings, saveLastReadings, type LastReading } from './last-reading.js'
import { cleanLabel, cleanText } from './security.js'

export { cleanLabel, cleanText }

/** The shortest start of `marker`, at least four characters, that no other known marker shares. */
export function markerPrefix(marker: string, known: Iterable<string>): string {
  const others = [...known].filter(id => id !== marker)
  for (let n = 4; n < marker.length; n++) {
    const prefix = marker.slice(0, n)
    if (!others.some(id => id.startsWith(prefix))) return prefix
  }
  return marker
}

/** A hand-edited config can hold anything under a label's key; only text counts as a label. */
function labelText(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** The person's own name for an account: one typed through claude-accounts, else the identity label
 *  (`codeburn identity-label`) for the account or its organization. */
export function accountName(labels: Record<string, string> | undefined, log: IdentityLog | null, marker: string): string | undefined {
  const org = log?.entries.find(entry => identityId(entry) === marker)?.orgHash
  return cleanLabel(labelText(labels?.[marker])) || cleanLabel(labelText(log?.labels[marker])) || cleanLabel(labelText(org && log?.labels[org])) || undefined
}

export function accountLabel(labels: Record<string, string> | undefined, log: IdentityLog | null, marker: string, known: Iterable<string>): string {
  return accountName(labels, log, marker) ?? `account ${markerPrefix(marker, known)}`
}

export type RememberedAccount = { id: string; label: string; lastReading: LastReading }

export async function rememberedClaudeAccounts(): Promise<RememberedAccount[]> {
  const [{ readings }, config, log] = await Promise.all([loadLastReadings(), readConfig(), readIdentityLog().catch(() => null)])
  const ids = Object.keys(readings).filter(key => key.startsWith(CLAUDE_ACCOUNT_KEY)).map(key => key.slice(CLAUDE_ACCOUNT_KEY.length))
  return ids.map(id => ({ id, label: accountLabel(config.claudeConfigLabels, log, id, ids), lastReading: readings[CLAUDE_ACCOUNT_KEY + id]! }))
}

/** Every Claude config folder the tool reads, with the person's own label where one is set. */
export async function claudeAccounts(): Promise<ClaudeConfigSource[]> {
  const [sources, config] = await Promise.all([discoverClaudeConfigSources(), readConfig()])
  const labels = config.claudeConfigLabels ?? {}
  return sources.map(source => ({ ...source, label: cleanLabel(labelText(labels[source.path])) || cleanLabel(source.label) || 'folder' }))
}

async function choices(): Promise<string> {
  const [folders, accounts] = await Promise.all([claudeAccounts(), rememberedClaudeAccounts()])
  return [
    ...folders.map(source => `    ${source.label}  ${cleanText(source.path)}`),
    ...accounts.map(account => `    ${account.label}  account ${account.id}`),
  ].join('\n')
}

/** What `claude-accounts list` prints under its heading. */
export async function claudeAccountsListing(): Promise<string> {
  const [folders, accounts] = await Promise.all([claudeAccounts(), rememberedClaudeAccounts()])
  return [
    ...folders.map(source => `    ${source.label}  ${cleanText(source.path)}`),
    ...accounts.map(account => `    ${account.label}  remembered account ${account.id}, last read ${new Date(account.lastReading.at).toLocaleString()}`),
  ].join('\n')
}

export async function signedInMarker(folder: string): Promise<string | undefined> {
  return currentClaudeMarker(folder).catch(() => undefined)
}

/** What `claude-accounts list --format json` prints: the folders and accounts `quota` would show, without
 *  reading a login. A folder's `account` is the one signed in there now; `rename` takes its id. */
export async function claudeAccountsReport(now = new Date()): Promise<{ claudeProfiles: (ClaudeConfigSource & { account?: { id: string; label: string; named?: true } })[]; claudeAccounts: RememberedAccount[] }> {
  const [folders, remembered, config, log] = await Promise.all([claudeAccounts(), rememberedClaudeAccounts(), readConfig(), readIdentityLog().catch(() => null)])
  const signedIn = new Set<string>()
  const claudeProfiles = await Promise.all(folders.filter(folder => existsSync(folder.path)).map(async folder => {
    const marker = await signedInMarker(folder.path)
    if (!marker) return folder
    signedIn.add(marker)
    const named = accountName(config.claudeConfigLabels, log, marker) ? { named: true as const } : {}
    const label = accountLabel(config.claudeConfigLabels, log, marker, remembered.map(({ id }) => id))
    return { ...folder, account: { id: marker, label, ...named } }
  }))
  const recent = (at: string) => now.getTime() - Date.parse(at) <= MAX_READING_AGE_MS
  return { claudeProfiles, claudeAccounts: remembered.filter(({ id, lastReading }) => !signedIn.has(id) && recent(lastReading.at)) }
}

/** A remembered account named by any start of its marker that fits only one; else the folder the value names. */
async function target(value: string): Promise<{ marker: string } | { dir: string }> {
  if (/^[0-9a-f]+$/i.test(value)) {
    const accounts = await rememberedClaudeAccounts()
    const hits = accounts.filter(account => account.id.startsWith(value.toLowerCase()))
    if (hits.length === 1) return { marker: hits[0]!.id }
    if (hits.length > 1) {
      throw new Error(`"${cleanText(value)}" fits more than one remembered account. Type more of it:\n${hits.map(a => `    ${a.label}  account ${a.id}`).join('\n')}`)
    }
  }
  return { dir: resolveClaudeConfigDir(value) }
}

/** The listed folders as the person wrote them, `~` and all. */
function listedDirs(config: CodeburnConfig): string[] {
  return Array.isArray(config.claudeConfigDirs) ? config.claudeConfigDirs.filter(d => typeof d === 'string' && d.trim().length > 0) : []
}

function names(dir: string): string[] {
  try { return readdirSync(dir) } catch { return [] }
}

function isDir(path: string): boolean {
  try { return statSync(path).isDirectory() } catch { return false }
}

/** Sessions the usage reports count in one config folder: the transcripts directly under each project folder. */
export function claudeSessionCount(dir: string): number {
  const projects = join(dir, 'projects')
  return names(projects).filter(name => isDir(join(projects, name)))
    .reduce((sum, name) => sum + names(join(projects, name)).filter(file => file.endsWith('.jsonl')).length, 0)
}

function sessions(count: number): string {
  return count === 1 ? '1 session' : `${count} sessions`
}

/** A folder under the home folder written from `~`; on Windows the home folder matches in any letter case. */
export function tilde(dir: string): string {
  const home = homedir()
  const fold = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path
  const [d, h] = [fold(dir), fold(home)]
  return d === h || d.startsWith(h + '/') || d.startsWith(h + '\\') ? '~' + dir.slice(home.length) : dir
}

function realDir(dir: string): string {
  try { return realpathSync(dir) } catch { return dir }
}

/** Whether a listed entry names `dir`, through any spelling or link. */
function namesDir(entry: string, dir: string): boolean {
  return realDir(resolveClaudeConfigDir(entry)) === realDir(dir)
}

async function noMatch(value: string): Promise<Error> {
  return new Error(`No listed folder or remembered account matches "${cleanText(value)}". The choices are:\n${await choices()}`)
}

/** Adds the folder and says what `claude-accounts add` prints. */
export async function addClaudeAccount(folder: string, label?: string): Promise<string> {
  const dir = resolveClaudeConfigDir(folder)
  if (!existsSync(dir)) throw new Error(`No such folder: ${cleanText(dir)}`)
  if (!statSync(dir).isDirectory()) throw new Error(`Not a folder: ${cleanText(dir)}. claude-accounts add takes a Claude config folder.`)
  const config = await readConfig()
  // An empty list means "~/.claude only"; adding a second account must not drop that one.
  const listed = listedDirs(config)
  const dirs = listed.length ? listed : [join(homedir(), '.claude')]
  if (!dirs.some(d => namesDir(d, dir))) dirs.push(dir)
  config.claudeConfigDirs = dirs
  const clean = cleanLabel(label ?? '')
  if (clean) config.claudeConfigLabels = { ...config.claudeConfigLabels, [dir]: clean }
  await saveConfig(config)
  return `Added ${cleanText(tilde(dir))}. The usage reports read this folder too.`
}

/** Removes the folder or remembered account and says what `claude-accounts remove` prints. The default
 *  folder and the last listed one are removed only with `yes`. */
export async function removeClaudeAccount(value: string, options: { yes?: boolean } = {}): Promise<string> {
  const found = await target(value)
  if ('marker' in found) {
    const lock = await lockLastReadings()
    try {
      const { readings, writable } = await loadLastReadings()
      if (!writable) throw new Error('The stored readings were written by a newer CodeBurn; nothing was removed.')
      // Gone until a live reading files it again.
      delete readings[CLAUDE_ACCOUNT_KEY + found.marker]
      await saveLastReadings(readings)
    } finally {
      await lock?.release()
    }
    return `Removed ${found.marker}`
  }
  const config = await readConfig()
  const dirs = listedDirs(config)
  const rest = dirs.filter(d => !namesDir(d, found.dir))
  if (rest.length === dirs.length) {
    if (dirs.length === 0 && (await claudeAccounts()).some(source => namesDir(source.path, found.dir))) {
      throw new Error(`No folders are listed, so CodeBurn reads ${cleanText(found.dir)} on its own. There is nothing to remove.`)
    }
    throw await noMatch(value)
  }
  const dir = cleanText(tilde(found.dir))
  const count = claudeSessionCount(found.dir)
  const held = count ? ` (${sessions(count)})` : ''
  if (!options.yes && namesDir(join(homedir(), '.claude'), found.dir)) {
    throw new Error(`${dir} is the default Claude folder, and the usage reports read it too${held}. Run this again with --yes to remove it.`)
  }
  if (!options.yes && rest.length === 0) {
    throw new Error(`${dir} is the last listed folder, and the usage reports read it too${held}; without it they read ~/.claude alone. Run this again with --yes to remove it.`)
  }
  config.claudeConfigDirs = rest.length ? rest : undefined
  const labels = { ...config.claudeConfigLabels }
  delete labels[found.dir]
  for (const d of dirs) if (namesDir(d, found.dir)) delete labels[resolveClaudeConfigDir(d)]
  config.claudeConfigLabels = Object.keys(labels).length ? labels : undefined
  await saveConfig(config)
  const uncounted = count ? `: ${sessions(count)} in it ${count === 1 ? 'is' : 'are'} no longer counted` : ''
  return `Removed ${dir}. The usage reports no longer read it either${uncounted}.${rest.length ? '' : ' With no folder listed, they read ~/.claude alone.'}`
}

export async function renameClaudeAccount(value: string, label: string): Promise<string> {
  const clean = cleanLabel(label)
  if (!clean) throw new Error('The label cannot be empty.')
  const folders = await claudeAccounts()
  const signedIn = await Promise.all(folders.map(source => signedInMarker(source.path)))
  const found = signedIn.includes(value) ? { marker: value } : await target(value)
  const key = 'marker' in found ? found.marker : found.dir
  if ('dir' in found && !folders.some(source => source.path === found.dir)) throw await noMatch(value)
  const config = await readConfig()
  config.claudeConfigLabels = { ...config.claudeConfigLabels, [key]: clean }
  await saveConfig(config)
  return key
}
