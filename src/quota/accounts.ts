import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

import { readConfig, saveConfig } from '../config.js'
import { discoverClaudeConfigSources, type ClaudeConfigSource } from '../providers/claude.js'

/** Every Claude config folder the tool reads, with the person's own label where one is set. */
export async function claudeAccounts(): Promise<ClaudeConfigSource[]> {
  const [sources, config] = await Promise.all([discoverClaudeConfigSources(), readConfig()])
  const labels = config.claudeConfigLabels ?? {}
  return sources.map(source => labels[source.path] ? { ...source, label: labels[source.path]! } : source)
}

export async function addClaudeAccount(folder: string, label?: string): Promise<string> {
  const dir = resolve(folder)
  if (!existsSync(dir)) throw new Error(`No such folder: ${dir}`)
  const config = await readConfig()
  // An empty list means "~/.claude only"; adding a second account must not drop that one.
  const dirs = config.claudeConfigDirs?.length ? config.claudeConfigDirs.map(d => resolve(d)) : [join(homedir(), '.claude')]
  if (!dirs.includes(dir)) dirs.push(dir)
  config.claudeConfigDirs = dirs
  if (label?.trim()) config.claudeConfigLabels = { ...config.claudeConfigLabels, [dir]: label.trim() }
  await saveConfig(config)
  return dir
}

export async function removeClaudeAccount(folder: string): Promise<string> {
  const dir = resolve(folder)
  const config = await readConfig()
  const dirs = (config.claudeConfigDirs ?? []).map(d => resolve(d))
  if (!dirs.includes(dir)) throw new Error(`Not in the account list: ${dir}`)
  const rest = dirs.filter(d => d !== dir)
  config.claudeConfigDirs = rest.length ? rest : undefined
  const labels = { ...config.claudeConfigLabels }
  delete labels[dir]
  config.claudeConfigLabels = Object.keys(labels).length ? labels : undefined
  await saveConfig(config)
  return dir
}

export async function renameClaudeAccount(folder: string, label: string): Promise<string> {
  const dir = resolve(folder)
  if (!(await claudeAccounts()).some(source => source.path === dir)) throw new Error(`Not a Claude account folder CodeBurn reads: ${dir}`)
  if (!label.trim()) throw new Error('The label cannot be empty.')
  const config = await readConfig()
  config.claudeConfigLabels = { ...config.claudeConfigLabels, [dir]: label.trim() }
  await saveConfig(config)
  return dir
}
