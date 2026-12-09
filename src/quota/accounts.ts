import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

import { identityId, readIdentityLog, type IdentityLog } from '../claude-identity.js'
import { readConfig, updateConfig } from '../config.js'
import { discoverClaudeConfigSources, expandHome, type ClaudeConfigSource } from '../providers/claude.js'
import { CLAUDE_ACCOUNT_KEY, loadLastReadings, saveLastReadings, type LastReading } from './last-reading.js'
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

/** The person's own name for an account: one typed through claude-accounts, else the identity label
 *  (`codeburn identity-label`) for the account or its organization. */
export function accountName(labels: Record<string, string> | undefined, log: IdentityLog | null, marker: string): string | undefined {
  const org = log?.entries.find(entry => identityId(entry) === marker)?.orgHash
  return cleanLabel(labels?.[marker] ?? '') || cleanLabel(log?.labels[marker] ?? '') || cleanLabel((org && log?.labels[org]) || '') || undefined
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
  return sources.map(source => ({ ...source, label: cleanLabel(labels[source.path] ?? '') || cleanLabel(source.label) || 'folder' }))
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
  return { dir: resolve(value) }
}

function sameFolder(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

async function noMatch(value: string): Promise<Error> {
  return new Error(`No listed folder or remembered account matches "${cleanText(value)}". The choices are:\n${await choices()}`)
}

export async function addClaudeAccount(folder: string, label?: string): Promise<string> {
  let dir = resolve(folder)
  if (!existsSync(dir)) throw new Error(`No such folder: ${cleanText(dir)}`)
  await updateConfig(config => {
    // An empty list means "~/.claude only"; adding a second account must not drop that one.
    const dirs = config.claudeConfigDirs?.length ? config.claudeConfigDirs : [join(homedir(), '.claude')]
    const listed = dirs.map(d => resolve(expandHome(d))).find(d => sameFolder(d, dir))
    if (listed) dir = listed
    else dirs.push(dir)
    config.claudeConfigDirs = dirs
    const clean = cleanLabel(label ?? '')
    if (clean) config.claudeConfigLabels = { ...config.claudeConfigLabels, [dir]: clean }
  })
  return dir
}

export async function removeClaudeAccount(value: string): Promise<string> {
  const found = await target(value)
  if ('marker' in found) {
    const { readings, writable } = await loadLastReadings()
    if (!writable) throw new Error('The stored readings were written by a newer CodeBurn; nothing was removed.')
    // Gone until a live reading files it again.
    delete readings[CLAUDE_ACCOUNT_KEY + found.marker]
    await saveLastReadings(readings)
    return found.marker
  }
  const notListed = new Error('not listed')
  let listed: string[] = []
  const saved = await updateConfig(config => {
    const dirs = config.claudeConfigDirs ?? []
    if (!dirs.some(d => sameFolder(resolve(expandHome(d)), found.dir))) {
      listed = dirs
      throw notListed
    }
    const rest = dirs.filter(d => !sameFolder(resolve(expandHome(d)), found.dir))
    config.claudeConfigDirs = rest.length ? rest : undefined
    const labels = { ...config.claudeConfigLabels }
    for (const key of Object.keys(labels)) if (sameFolder(key, found.dir)) delete labels[key]
    config.claudeConfigLabels = Object.keys(labels).length ? labels : undefined
  }).then(() => true, err => {
    if (err !== notListed) throw err
    return false
  })
  if (!saved) {
    if (listed.length === 0 && (await claudeAccounts()).some(source => sameFolder(source.path, found.dir))) {
      throw new Error(`No folders are listed, so CodeBurn reads ${cleanText(found.dir)} on its own. There is nothing to remove.`)
    }
    throw await noMatch(value)
  }
  return found.dir
}

export async function renameClaudeAccount(value: string, label: string): Promise<string> {
  const clean = cleanLabel(label)
  if (!clean) throw new Error('The label cannot be empty.')
  const found = await target(value)
  const source = 'dir' in found ? (await claudeAccounts()).find(source => sameFolder(source.path, found.dir)) : undefined
  if ('dir' in found && !source) throw await noMatch(value)
  const key = 'marker' in found ? found.marker : source!.path
  await updateConfig(config => {
    config.claudeConfigLabels = { ...config.claudeConfigLabels, [key]: clean }
  })
  return key
}
