import { AsyncLocalStorage } from 'async_hooks'
import { mkdir, mkdtemp, readdir, readFile, rm, stat } from 'fs/promises'
import { tmpdir } from 'os'
import { basename, isAbsolute, join } from 'path'

import { createBridgeHandlers, readProjectFilter, type Deps, type ProjectFilter } from '../app/electron/bridge-handlers.js'
import { projectVisible } from '../app/renderer/lib/projectMatch.js'
import { KEY_CALLS, OPEN_CALLS, type Context, type Envelope } from '../app/renderer/web/calls.js'
import { getCodeburnCacheDir } from './cache-dir.js'
import { contextSource, isContextProvider, type ContextSnapshot, type ContextTreeResult } from './context-tree.js'
import type { ShareController } from './sharing/share-controller.js'
import { linkRemote } from './sharing/host.js'
import { saveShareAlways } from './sharing/store.js'
import { zip } from './zip.js'

/// The way to the command line tool, shared with the desktop app.
export type Tool = Pick<Deps, 'spawnCli' | 'spawnCliAction' | 'stopYield' | 'resolveCodeburnPath' | 'getQuota'>

type Visitor = { full: boolean; project: string | null }
type Row = Record<string, unknown>
type Listed = { name: string; path: string; cost: number; temporary?: boolean; checkouts?: Array<{ path: string; cost: number; matchedByFolderName?: boolean }> }

export type Download = { name: string; type: string; data: Buffer }

const refused = (message: string): Envelope => ({ ok: false, error: { kind: 'bad-args', message } })
const failed = (error: unknown): Envelope => ({ ok: false, error: { kind: 'nonzero', message: error instanceof Error ? error.message : String(error) } })

/// Every page of `codeburn web` asks here. What a visitor without the key may not have is refused, whatever the page shows.
export function createWebCalls({ tool, share, scope, version }: { tool: Tool; share: ShareController; scope: ProjectFilter; version: string }) {
  const asking = new AsyncLocalStorage<Visitor>()
  const listeners = new Set<(event: unknown) => void>()
  // The projects the command was started with hold for the whole run.
  const limited = (filter: ProjectFilter): ProjectFilter => ({
    project: scope.project.length ? scope.project : filter.project,
    exclude: [...new Set([...filter.exclude, ...scope.exclude])],
  })
  let ready: Promise<Record<string, (...args: unknown[]) => Promise<Envelope>>> | undefined
  const handlers = () => ready ??= (async () => {
    const stateDir = join(getCodeburnCacheDir(), 'web')
    await mkdir(stateDir, { recursive: true })
    return createBridgeHandlers({
      ...tool,
      emitProgress: event => { for (const listener of listeners) listener(event) },
      telemetry: null,
      stateDir,
      appVersion: version,
      scopeProjectFilter: limited,
      pickedProject: () => asking.getStore()?.project ?? null,
    })
  })()

  const sharing = async (change: () => Promise<unknown>): Promise<Envelope> => {
    let error: string | undefined
    // The port is taken while `codeburn share` runs in a terminal.
    try { await change() } catch (reason) { error = reason instanceof Error ? reason.message : String(reason) }
    return { ok: true, value: { ...(await share.status()), ...(error ? { error } : {}) } }
  }
  /// What the visitors choose from: of a project that is partly left out, only the folders that are shown and their cost.
  const visible = async () => {
    const answer = await (await handlers())['codeburn:getUnfilteredProjects']!()
    if (!answer.ok) throw new Error(answer.error.message)
    const filter = limited(readProjectFilter())
    return (answer.value as { projects: Listed[] }).projects.filter(project => projectVisible(project, filter)).map(({ name, path, cost, temporary, checkouts }): Listed => {
      const shown = checkouts?.filter(one => projectVisible({ name, path: one.path }, filter))
      return { name, path, temporary, checkouts: shown, cost: shown && shown.length < checkouts!.length ? shown.reduce((sum, one) => sum + one.cost, 0) : cost }
    })
  }
  // The one with the key never waits behind everything the others ask.
  let places = 2
  const waiting: Array<() => void> = []
  const inTurn = async <T>(work: () => Promise<T>): Promise<T> => {
    if (places > 0) places--
    else await new Promise<void>(next => waiting.push(next))
    try { return await work() } finally {
      const next = waiting.shift()
      if (next) next()
      else places++
    }
  }
  let lastQuota: unknown = null

  const own: Record<string, (visitor: Visitor, ...args: any[]) => Promise<Envelope>> = {
    getShareStatus: async () => ({ ok: true, value: await share.status() }),
    shareStart: (_, always?: boolean) => sharing(async () => { await share.start(always === true); await saveShareAlways(always === true) }),
    shareStop: () => sharing(async () => { await share.stop(); await saveShareAlways(false) }),
    shareAnswer: (_, id: string, yes?: boolean) => sharing(async () => { share.resolvePending(String(id), yes === true) }),
    // Waits until somebody at the other computer has answered.
    pair: async (_, device?: { name: string; host: string; port: number; fingerprint: string }) => {
      if (typeof device?.host !== 'string' || typeof device.port !== 'number' || typeof device.fingerprint !== 'string') return refused('invalid computer')
      const { name } = await linkRemote(device)
      return { ok: true, value: { name } }
    },
    getContext: async (_, provider: string, sessionId: string) => {
      if (!isContextProvider(provider) || typeof sessionId !== 'string' || !sessionId) return { ok: true, value: null }
      const source = await contextSource(provider), session = await source.find(sessionId)
      const tree = session && await source.build(session)
      // A tool that says itself what fills the conversation is exact, and its steps come with that.
      return { ok: true, value: tree && !tree.parts?.length ? contextOf(tree) : null }
    },
    // A plan is read with the login of the computer, so only somebody with the key starts that.
    getQuota: async ({ full }, ...args) => {
      if (!full) return lastQuota ? { ok: true, value: lastQuota } : refused('The plans were not read since codeburn web was started.')
      const answer = await (await handlers())['codeburn:getQuota']!(...args)
      if (answer.ok) lastQuota = answer.value
      return answer
    },
    getProjectFilter: async ({ full }) => {
      const answer = await (await handlers())['codeburn:getProjectFilter']!()
      if (!answer.ok) return answer
      const filter = limited(answer.value as ProjectFilter)
      if (full) return { ok: true, value: filter }
      // That something is hidden, and not what: no project has this name.
      const { project, exclude } = filter
      return { ok: true, value: { project: [], exclude: project.length || exclude.length ? ['\0'] : [] } }
    },
    getActReport: async ({ full }) => {
      const answer = await (await handlers())['codeburn:getActReport']!()
      if (full || !answer.ok) return answer
      // What was changed on this computer names files and projects, also the ones left out.
      const report = answer.value as { actions?: Row[] }
      return { ok: true, value: { ...report, actions: report.actions?.map(({ description: _, ...action }) => action) } }
    },
    getOptimizeSnapshot: async ({ full }, ...args) => {
      // The sixth says how old it may be, and 0 starts a new scan.
      const answer = await (await handlers())['codeburn:getOptimizeSnapshot']!(...(full ? args : args.slice(0, 5)))
      if (full || !answer.ok) return answer
      // The command line it was read with names what is left out.
      const { scope: _, ...snapshot } = answer.value as Row
      return { ok: true, value: snapshot }
    },
    getUnfilteredProjects: async ({ full }) => full ? (await handlers())['codeburn:getUnfilteredProjects']!() : { ok: true, value: { projects: await visible() } },
  }

  return {
    async answer(call: unknown, args: unknown, visitor: Visitor, onProgress: (event: unknown) => void): Promise<Envelope> {
      const name = String(call), list = Array.isArray(args) ? args : [], { full, project } = visitor
      const open = (OPEN_CALLS as readonly string[]).includes(name)
      if (!open && !(KEY_CALLS as readonly string[]).includes(name)) return refused(`unknown call "${name}"`)
      if (!open && !full) return refused('This page can only read. Open the address that codeburn web printed to change things.')
      if (project !== null && (scope.project.length || (project !== '@temp' && !isAbsolute(project)) || project.includes('\0'))) return refused('invalid project')
      // JSON has no undefined: a left out argument arrives as null.
      const given = list.map(arg => arg ?? undefined)
      const ask = async (by: Visitor) => asking.run(by, async () => own[name] ? own[name](by, ...given) : (await handlers())[`codeburn:${name}`]!(...given))
      listeners.add(onProgress)
      try {
        if (full) return await ask(visitor)
        return await inTurn(async () => {
          const chosen = project === null ? null : (await visible()).find(one => withoutEmail(one.path.trim()) === project)?.path.trim()
          if (chosen === undefined) return refused('invalid project')
          const answer = await ask({ full, project: chosen })
          if (answer.ok) return { ok: true, value: withoutWords(answer.value) }
          return answer.error.kind === 'bad-args' ? answer : { ok: false, error: { ...answer.error, message: UNREAD } }
        })
      } catch (error) {
        return full ? failed(error) : { ok: false, error: { kind: 'nonzero', message: UNREAD } }
      } finally {
        listeners.delete(onProgress)
      }
    },

    /// One file: the CSV tables come as an archive.
    async download(format: unknown, provider: unknown): Promise<Download | { error: string }> {
      const folder = await mkdtemp(join(tmpdir(), 'codeburn-export-'))
      try {
        const answer = await (await handlers())['codeburn:exportData']!(format === 'json' ? 'json' : 'csv', String(provider ?? 'all'), folder)
        if (!answer.ok) return { error: answer.error.message }
        const { ok, stderr, savedPath } = answer.value as { ok: boolean; stderr: string; savedPath?: string }
        if (!ok || !savedPath) return { error: stderr }
        const name = basename(savedPath)
        if ((await stat(savedPath)).isFile()) return { name, type: 'application/json', data: await readFile(savedPath) }
        const tables = (await readdir(savedPath)).filter(file => !file.startsWith('.')).sort()
        return { name: `${name}.zip`, type: 'application/zip', data: zip(await Promise.all(tables.map(async file => ({ name: `${name}/${file}`, data: await readFile(join(savedPath, file)) })))) }
      } finally {
        await rm(folder, { recursive: true, force: true })
      }
    },
  }
}

/// The reason can name a folder or a project that is left out.
const UNREAD = 'This could not be read. The address that codeburn web prints in the terminal shows why.'

const EMAIL = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.\p{L}{2,}/gu
const withoutEmail = (text: string): string => text.includes('@') ? text.replace(EMAIL, '…') : text

/// Without what somebody typed or a model wrote. The title of a session is often its first prompt, so a session has no
/// name here. Many accounts and some folders are named after an email, which goes too. The answer itself stays as it is:
/// a page with the key can be waiting for the same one.
export function withoutWords(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutWords)
  if (typeof value === 'string') return withoutEmail(value)
  if (!value || typeof value !== 'object') return value
  const row = value as Row, copy: Row = {}
  const session = typeof row.sessionId === 'string', run = 'costUSD' in row && 'link' in row && 'description' in row
  for (const [key, item] of Object.entries(row)) {
    if (key === 'opening' || (session && (key === 'name' || key === 'description'))) continue
    copy[withoutEmail(key)] = session && key === 'title' ? '' : run && key === 'description' ? null : withoutWords(item)
  }
  // The rows of the Overview and the Breakdown are lists: a session's name is the last of these.
  const packed = row.list ?? row.sessions
  if (Array.isArray(packed) && Array.isArray(packed[0]) && typeof packed[0][0] === 'string') {
    const nameAt = row.list ? 9 : 7
    copy[row.list ? 'list' : 'sessions'] = (packed as unknown[][]).map(one => one.map((item, i) => i === nameAt ? '' : withoutWords(item)))
  }
  // It quotes the beginning of the block that was pasted.
  if (row.id === 'recurring-context') for (const key of ['explanation', 'fix']) if (key in copy) copy[key] = key === 'fix' ? { type: 'paste', label: '', text: '' } : ''
  return copy
}

function contextOf({ reported, compactions, effective, full }: ContextTreeResult): Context {
  const read = ({ assistant, user, toolResult, system }: ContextSnapshot) => ({
    results: toolResult,
    calls: assistant.toolCall,
    replies: { count: assistant.count, tokens: assistant.text.tokens + assistant.reasoning.tokens },
    prompts: { count: user.text.count, tokens: user.text.tokens + user.image.tokens },
    added: { count: user.meta.count + system.count, tokens: user.meta.tokens + system.tokens },
    summary: user.compactSummary,
  })
  const now = read(effective), all = read(full)
  return {
    used: reported?.context ?? null,
    window: reported?.window ?? null,
    compactions,
    parts: (Object.keys(all) as Array<keyof typeof all>).map(id => ({ id, count: all[id].count, now: now[id].tokens, all: all[id].tokens })),
  }
}
