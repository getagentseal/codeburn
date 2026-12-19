import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, utimesSync, watch, writeFileSync, type FSWatcher } from 'node:fs'
import { constants, setPriority } from 'node:os'
import { dirname, join } from 'node:path'
import { archivePath } from './database.js'
import { trace, traceError } from './trace.js'

/// The notebook writer: one long-lived process holds the notebook's writer lock (SQLite's) for its whole life, keeps
/// the notebook current as logs move, and says so in a lease file beside it. While it is alive every other process
/// reads the last commit without stepping and answers with that commit's `asOf`; with none alive a read steps itself.
/// A serve helper (menu bar, desktop) starts it as a low-priority child when none is alive.

export type WriterLease = {
  version: 1
  pid: number
  since: string
  intervalMs: number
  /// The notebook files' stat stamp after the last commit, so a reader can tell its snapshot is that commit.
  stamp?: string
  commitAt?: string
  /// The notebook holds every log as it stood at this moment.
  asOf: string
  beatAt: string
}

export type WriterRead = { asOf: string; stamp?: string }

const BEAT_MS = 30_000
/// A lease not beaten for this long is a writer that stopped (or a pid since reused).
const STALE_MS = 90_000
const INTERVAL_MS = 5_000
const DEBOUNCE_MS = 500
const FULL_STEP_MS = 5 * 60_000
/// Wanted answers the writer keeps rendered: asked for in the last ten minutes. Older ones are dropped after an hour.
const WANT_FRESH_MS = 10 * 60_000
const WANT_DROP_MS = 60 * 60_000
const CANDIDATE_MS = 2_000

const numberEnv = (name: string, fallback: number) => {
  const value = Number(process.env[name])
  return Number.isFinite(value) && value > 0 ? value : fallback
}

export function leasePath(): string {
  return join(dirname(archivePath()), 'writer.json')
}

function answersDir(): string {
  return join(dirname(archivePath()), 'answers')
}

function writeAtomic(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const temp = `${path}.${process.pid}.tmp`
  writeFileSync(temp, text, { mode: 0o600 })
  renameSync(temp, path)
}

export function readLease(): WriterLease | undefined {
  try {
    const lease = JSON.parse(readFileSync(leasePath(), 'utf8')) as WriterLease
    return lease?.version === 1 && Number.isInteger(lease.pid) && typeof lease.asOf === 'string' ? lease : undefined
  } catch {
    return undefined
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export function leaseAlive(lease: WriterLease, now = Date.now()): boolean {
  return pidAlive(lease.pid) && now - Date.parse(lease.beatAt) < numberEnv('CODEBURN_NOTEBOOK_WRITER_STALE_MS', STALE_MS)
}

/// The notebook files' stamp: it moves with every commit (and checkpoint), never with a read.
export function archiveStamp(): string | undefined {
  try {
    const path = archivePath()
    const db = statSync(path, { bigint: true })
    const wal = statSync(path + '-wal', { bigint: true, throwIfNoEntry: false })
    return [db.dev, db.ino, db.size, db.ctimeNs, ...(wal?.size ? [wal.ino, wal.size, wal.ctimeNs] : [])].join(':')
  } catch {
    return undefined
  }
}

/// The live writer, when it is another process.
export function liveWriter(): WriterLease | undefined {
  const lease = readLease()
  return lease && lease.pid !== process.pid && leaseAlive(lease) ? lease : undefined
}

/// What a read answers as of while another process is the live writer: the lease's `asOf` once the notebook's stamp is
/// the lease's (a commit that landed since is waited for a moment), else the lease's `asOf` as it stands.
export function writerRead(): WriterRead | undefined {
  for (let tries = 0; ; tries++) {
    const lease = liveWriter()
    if (!lease) return undefined
    const stamp = archiveStamp()
    if (!lease.stamp || lease.stamp === stamp || tries >= 3) return { asOf: lease.asOf, stamp: lease.stamp === stamp ? stamp : undefined }
    const wait = Date.now() + 20
    while (Date.now() < wait) { /* the writer writes the lease right after its commit */ }
  }
}

// ---------------------------------------------------------------------------
// Rendered answers: the status shapes surfaces ask for, rendered by the writer from each commit.

let commandArgs: string[] | undefined

/// The argv of the command being answered (serve sets it per request; a one-shot uses its own).
export function setCommandArgs(args: string[] | undefined): void {
  commandArgs = args
}

function currentArgs(): string[] {
  return commandArgs ?? process.argv.slice(2)
}

const KEY_ENV = ['CODEBURN_SERVE_HYDRATION', 'CODEBURN_SERVE_PROGRESSIVE', 'CODEBURN_TZ', 'TZ', 'CODEBURN_CURSOR_SYNC'] as const

function canonical(args: string[]): string[] {
  return args.flatMap(token => {
    const at = token.startsWith('--') ? token.indexOf('=') : -1
    return at < 0 ? [token] : [token.slice(0, at), token.slice(at + 1)]
  })
}

function format(args: string[]): string | undefined {
  const flat = canonical(args)
  const at = flat.findIndex(token => token === '--format' || token === '-f')
  return at >= 0 ? flat[at + 1] : undefined
}

/// Only machine-read status answers are kept: a terminal one depends on the terminal.
function keepable(args: string[]): boolean {
  const kind = format(args)
  return args[0] === 'status' && (kind === 'menubar-json' || kind === 'json')
}

function answerKey(args: string[], env: Record<string, string | undefined>, now = new Date()): string {
  const day = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`
  const zone = `${Intl.DateTimeFormat().resolvedOptions().timeZone}${now.getTimezoneOffset()}`
  return createHash('sha256').update(JSON.stringify([canonical(args), day, zone, KEY_ENV.map(name => env[name] ?? '')])).digest('hex').slice(0, 32)
}

type Want = { args: string[]; env: Record<string, string> }
type Answer = { key: string; stamp: string; asOf: string; config: string; output: string }

function readJson<T>(path: string): T | undefined {
  try { return JSON.parse(readFileSync(path, 'utf8')) as T } catch { return undefined }
}

async function configFingerprint(): Promise<string | null> {
  const { getConfigFingerprint } = await import('../serve.js')
  return getConfigFingerprint()
}

/// A status answer the writer rendered from the commit the notebook holds now, for this command and configuration.
/// A miss asks the writer to keep this shape rendered. Undefined without a live writer, or on a miss.
export async function renderedAnswer(writer: WriterRead): Promise<{ output: string; asOf: string } | undefined> {
  const args = currentArgs()
  if (!writer.stamp || !keepable(args)) return undefined
  const key = answerKey(args, process.env)
  const dir = answersDir()
  const wantPath = join(dir, `${key}.want`)
  const answer = readJson<Answer>(join(dir, `${key}.json`))
  const config = answer && answer.stamp === writer.stamp ? await configFingerprint() : undefined
  if (answer && config && answer.config === config) {
    try {
      const age = Date.now() - statSync(wantPath).mtimeMs
      if (age > 60_000) utimesSync(wantPath, new Date(), new Date())
    } catch { /* the writer dropped the want: it renders this commit's answer still */ }
    // The answer is this commit's; nothing moved since, so it holds as of the lease's latest beat.
    const at = answer.output.lastIndexOf(`"asOf":"${answer.asOf}"`)
    const output = at < 0 || writer.asOf === answer.asOf ? answer.output
      : answer.output.slice(0, at) + `"asOf":"${writer.asOf}"` + answer.output.slice(at + `"asOf":"${answer.asOf}"`.length)
    return { output, asOf: writer.asOf }
  }
  try {
    const held = statSync(wantPath, { throwIfNoEntry: false })
    if (!held || Date.now() - held.mtimeMs > 60_000) {
      const env = Object.fromEntries(KEY_ENV.flatMap(name => process.env[name] !== undefined ? [[name, process.env[name]!]] : []))
      writeAtomic(wantPath, JSON.stringify({ args, env } satisfies Want))
    }
  } catch { /* the writer renders what it was asked before */ }
  return undefined
}

// ---------------------------------------------------------------------------
// The writer.

type Render = (args: string[]) => Promise<{ output: string; code: number }>
type Scope = 'all' | Set<string>

/// Runs the writer until its parent goes or it is told to stop. Returns `busy` when another process holds the lock.
export async function runNotebookWriter(render: Render): Promise<'busy' | 'stopped'> {
  const { stepArchive } = await import('./only.js')
  const { withWriterLease } = await import('./database.js')
  const { loadPricing, applyPricingConfig, getPricingGenerationKey } = await import('../models.js')
  const { readConfig } = await import('../config.js')
  const { adapters } = await import('./adapter.js')
  const { noteWriter } = await import('./telemetry.js')
  const { availableParallelism } = await import('node:os')
  try { setPriority(constants.priority.PRIORITY_LOW) } catch { /* not supported on every platform */ }
  if (process.env.CODEBURN_TZ) process.env.TZ = process.env.CODEBURN_TZ
  const config = await readConfig()
  const { shadowSettings } = await import('../shadow/capture.js')
  shadowSettings(config)
  await loadPricing()
  applyPricingConfig(config)
  let pricing = getPricingGenerationKey()
  const intervalMs = numberEnv('CODEBURN_NOTEBOOK_WRITER_INTERVAL_MS', INTERVAL_MS)
  const beatMs = numberEnv('CODEBURN_NOTEBOOK_WRITER_BEAT_MS', BEAT_MS)
  const workers = Math.max(1, Math.min(3, Math.floor(availableParallelism() / 2)))
  const tools = new Set(adapters.map(adapter => adapter.provider).filter(provider => provider !== 'claude'))

  let stopping = false
  let wake: () => void = () => undefined
  const woken = () => new Promise<void>(resolve => { wake = resolve })
  const stop = () => {
    stopping = true
    wake()
  }
  process.once('disconnect', stop)
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)

  const previous = readLease()
  const since = new Date().toISOString()
  const held = await withWriterLease(archivePath(), async () => {
    let lease: WriterLease = { version: 1, pid: process.pid, since, intervalMs, asOf: since, beatAt: since, stamp: archiveStamp() }
    const publish = (change: Partial<WriterLease>) => {
      lease = { ...lease, ...change, beatAt: new Date().toISOString() }
      try { writeAtomic(leasePath(), JSON.stringify(lease)) } catch (error) { traceError('writer-lease', error) }
    }
    const handover = !!previous && previous.pid !== process.pid
    publish({})
    trace('writer', { state: 'start', intervalMs, ...handover ? { handover: true, fromPid: previous!.pid } : {} })
    noteWriter('start')
    if (handover) noteWriter('handover')

    let pending: Scope | undefined = 'all'
    let dueAt = 0
    let lastStepAt = 0
    let eventSince = false
    let renderWanted = true
    const ask = (scope: Scope, soon = DEBOUNCE_MS) => {
      if (pending === 'all' || scope === 'all') pending = 'all'
      else pending = new Set([...pending ?? [], ...scope])
      const at = Math.max(Date.now() + soon, lastStepAt + intervalMs)
      if (!dueAt || at < dueAt) dueAt = at
      wake()
    }

    const watching = await watchSources((provider, path) => {
      if (provider === 'claude' && path && !path.endsWith('.jsonl')) return
      if (provider !== 'claude' && !tools.has(provider)) return
      eventSince = true
      ask(new Set([provider]))
    })
    const answersWatch = watchAnswers(() => {
      renderWanted = true
      wake()
    })
    const beat = setInterval(() => {
      // Nothing moved since the last step: the notebook still holds every log as it stands now.
      const quiet = !eventSince && !pending && watching.healthy()
      publish(quiet ? { asOf: new Date().toISOString() } : {})
    }, beatMs)
    // Without working watchers a log that moved is found by its stat, once per interval.
    const poll = setInterval(() => { if (!watching.healthy()) ask(new Set(['claude']), 0) }, intervalMs)
    const full = setInterval(() => ask('all', 0), numberEnv('CODEBURN_NOTEBOOK_WRITER_FULL_MS', FULL_STEP_MS))
    let midnight: ReturnType<typeof setTimeout> | undefined
    const atMidnight = () => {
      const next = new Date()
      next.setHours(24, 0, 2, 0)
      midnight = setTimeout(() => {
        ask('all', 0)
        atMidnight()
      }, next.getTime() - Date.now())
    }
    atMidnight()

    const step = async (scope: Scope) => {
      const began = Date.now()
      const before = archiveStamp()
      eventSince = false
      let filesRead = 0
      const outcomes: string[] = []
      const onStep = (done: { filesRead: number }) => {
        filesRead += done.filesRead
        publish({ stamp: archiveStamp(), commitAt: new Date().toISOString(), asOf: new Date(began).toISOString() })
      }
      const options = { workers, seconds: 2, pauseMs: 250, onStep }
      if (scope === 'all') {
        await loadPricing()
        applyPricingConfig(await readConfig())
        if (getPricingGenerationKey() !== pricing) pricing = getPricingGenerationKey()
        outcomes.push(await stepArchive('writer', () => undefined, undefined, undefined, options))
      } else {
        if (scope.has('claude')) outcomes.push(await stepArchive('writer', () => undefined, undefined, undefined, { ...options, claudeOnly: true }))
        for (const tool of scope) if (tool !== 'claude') outcomes.push(await stepArchive('writer', () => undefined, tool, undefined, options))
      }
      const stamp = archiveStamp()
      const committed = stamp !== before
      publish({ stamp, asOf: new Date(began).toISOString(), ...committed ? { commitAt: new Date().toISOString() } : {} })
      lastStepAt = Date.now()
      trace('writer.step', { scope: scope === 'all' ? 'all' : [...scope].sort(), outcomes, filesRead, committed, ms: lastStepAt - began })
      noteWriter('step')
      if (committed) renderWanted = true
      // Another process took the lock between two transactions: it is the writer now.
      if (outcomes.includes('busy')) stopping = true
    }

    try {
      while (!stopping) {
        const now = Date.now()
        if (pending && now >= dueAt) {
          const scope = pending
          pending = undefined
          dueAt = 0
          try { await step(scope) } catch (error) {
            traceError('writer-step', error)
            if ((error as { reason?: string }).reason === 'newer-notebook') break
          }
          continue
        }
        if (renderWanted) {
          renderWanted = false
          try { await renderAnswers(render, lease) } catch (error) { traceError('writer-render', error) }
          continue
        }
        const next = woken()
        const timer = pending ? setTimeout(() => wake(), Math.max(0, dueAt - Date.now())) : undefined
        await next
        clearTimeout(timer)
      }
    } finally {
      clearInterval(beat)
      clearInterval(poll)
      clearInterval(full)
      clearTimeout(midnight)
      watching.close()
      answersWatch?.close()
      if (readLease()?.pid === process.pid) {
        try { unlinkSync(leasePath()) } catch { /* gone */ }
      }
    }
  })
  if (!held) {
    trace('writer', { state: 'busy' })
    return 'busy'
  }
  trace('writer', { state: 'stop' })
  noteWriter('stop')
  return 'stopped'
}

async function renderAnswers(render: Render, lease: WriterLease) {
  const dir = answersDir()
  let names: string[]
  try { names = readdirSync(dir) } catch { return }
  const { withCommittedRead } = await import('./only.js')
  const config = await configFingerprint()
  if (config === null || !lease.stamp) return
  const now = Date.now()
  for (const name of names) {
    if (!name.endsWith('.want')) continue
    const key = name.slice(0, -'.want'.length)
    const wantPath = join(dir, name)
    const age = now - (statSync(wantPath, { throwIfNoEntry: false })?.mtimeMs ?? 0)
    if (age > WANT_DROP_MS) {
      for (const path of [wantPath, join(dir, `${key}.json`)]) try { unlinkSync(path) } catch { /* gone */ }
      continue
    }
    if (age > WANT_FRESH_MS) continue
    const want = readJson<Want>(wantPath)
    if (!want || !Array.isArray(want.args) || !keepable(want.args) || answerKey(want.args, want.env) !== key) continue
    const held = readJson<Answer>(join(dir, `${key}.json`))
    if (held?.stamp === lease.stamp && held.config === config) continue
    const started = performance.now()
    const saved = Object.fromEntries(KEY_ENV.map(name => [name, process.env[name]]))
    for (const name of KEY_ENV) {
      if (want.env[name] === undefined) delete process.env[name]
      else process.env[name] = want.env[name]
    }
    let result: { output: string; code: number }
    try {
      result = await withCommittedRead({ asOf: lease.asOf, stamp: lease.stamp }, () => render(want.args))
    } finally {
      for (const name of KEY_ENV) {
        if (saved[name] === undefined) delete process.env[name]
        else process.env[name] = saved[name]
      }
    }
    // A commit that landed while rendering, or a partial first paint, is not kept.
    const kept = result.code === 0 && archiveStamp() === lease.stamp && !result.output.includes('"hydration":{"complete":false')
    if (kept) writeAtomic(join(dir, `${key}.json`), JSON.stringify({ key, stamp: lease.stamp, asOf: lease.asOf, config, output: result.output } satisfies Answer))
    trace('writer.render', { kept, code: result.code, ms: Math.round(performance.now() - started) })
  }
}

type Watching = { healthy: () => boolean; close: () => void }

/// Every provider's probe roots, watched (recursive on macOS and Windows). A root that cannot be watched leaves the
/// writer on its stat fallback.
async function watchSources(onEvent: (provider: string, path: string | undefined) => void): Promise<Watching> {
  const watchers: FSWatcher[] = []
  let healthy = true
  try {
    const { getAllProviders } = await import('../providers/index.js')
    const { isPathBlocked } = await import('../sqlite.js')
    for (const provider of await getAllProviders()) {
      if (!provider.probeRoots) continue
      let roots: { path: string }[]
      try { roots = await provider.probeRoots() } catch {
        healthy = false
        continue
      }
      for (const { path: root } of roots) {
        if (isPathBlocked(root)) continue
        const info = statSync(root, { throwIfNoEntry: false })
        if (!info) continue
        try {
          const watcher = watch(root, { recursive: info.isDirectory() }, (_event, name) => {
            const file = typeof name === 'string' ? name : undefined
            if (file?.endsWith('-shm')) return
            onEvent(provider.name, file)
          })
          watcher.on('error', () => { healthy = false })
          watchers.push(watcher)
        } catch {
          healthy = false
        }
      }
    }
  } catch {
    healthy = false
  }
  return { healthy: () => healthy && watchers.length > 0, close: () => { for (const watcher of watchers) watcher.close() } }
}

function watchAnswers(onWant: () => void): FSWatcher | undefined {
  const dir = answersDir()
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    return watch(dir, (_event, name) => { if (typeof name === 'string' && name.endsWith('.want')) onWant() })
  } catch {
    return undefined
  }
}

// ---------------------------------------------------------------------------
// The serve side: start a writer child when none is alive.

/// Whether this helper starts a writer when none is alive. `CODEBURN_NOTEBOOK_WRITER=0` turns it off, `1` on; tests
/// run without one unless they ask.
export function writerWanted(): boolean {
  const flag = process.env.CODEBURN_NOTEBOOK_WRITER?.trim()
  if (flag === '0') return false
  if (flag === '1') return true
  return !process.env.VITEST
}

export type WriterChild = { pid?: number; once(event: 'exit', listener: () => void): unknown; kill(): unknown }

/// Checks every two seconds for a live writer and starts one (`spawnWriter`) when there is none and `eligible` says
/// this helper should. A child that finds the lock taken exits; the next check looks again.
export function startWriterCandidate(spawnWriter: () => WriterChild | undefined, eligible: () => Promise<boolean>): { stop(): void; running(): boolean } {
  let child: WriterChild | undefined
  let stopped = false
  let checking = false
  const check = async () => {
    if (stopped || child || checking) return
    checking = true
    try {
      const lease = readLease()
      if (lease && lease.pid !== process.pid && leaseAlive(lease)) return
      if (!await eligible() || stopped || child) return
      const started = spawnWriter()
      if (!started) return
      child = started
      trace('writer.child', { state: 'launched', childPid: started.pid, ...lease ? { replacing: lease.pid } : {} })
      started.once('exit', () => {
        if (child === started) child = undefined
        trace('writer.child', { state: 'exited', childPid: started.pid })
      })
    } catch (error) {
      traceError('writer-candidate', error)
    } finally {
      checking = false
    }
  }
  const timer = setInterval(() => { void check() }, numberEnv('CODEBURN_NOTEBOOK_WRITER_CHECK_MS', CANDIDATE_MS))
  timer.unref()
  void check()
  return {
    stop() {
      stopped = true
      clearInterval(timer)
      child?.kill()
    },
    running: () => !!child || !!liveWriter(),
  }
}
