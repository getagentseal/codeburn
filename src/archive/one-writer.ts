import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, watch, writeFileSync, type FSWatcher } from 'node:fs'
import { constants, setPriority } from 'node:os'
import { dirname, join } from 'node:path'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { archivePath } from './database.js'
import { argvSummary, trace, traceError } from './trace.js'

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
/// A stored answer or claim not touched for an hour is dropped.
const ANSWER_DROP_MS = 60 * 60_000
const MB = 1024 * 1024
/// The writer's heap is collected this long after its last step, then again while a pass still frees this much.
const SETTLE_FIRST_MS = 5_000
const SETTLE_MS = 30_000
const SETTLE_PASSES = 4
const SETTLE_GAIN_BYTES = 32 * MB
const CANDIDATE_MS = 2_000
/// Day sums a step's commit left marked are summed while no step is due, in commits of about this long, this far apart.
const FILL_MS = 50
const FILL_GAP_MS = 250
/// A tool other than Claude is stepped at most this often; its logs are read whole or by session, Claude's by line.
const TOOL_GAP_MS = 15_000
/// The writer hands over to a fresh process when a full collection leaves its resident set above this. A fresh writer
/// on a large history settles near 300 MB after its first steps; one past twice that holds pages a collection no longer
/// returns (the allocator's, the database's), and a restart costs a second or so while a serve helper starts another.
const RSS_CAP_MB = 600
/// Never sooner than this after it started, so a writer whose first build peaks above the cap is not restarted in a loop.
const RECYCLE_AFTER_MS = 10 * 60_000
/// While above the cap, a collection is tried at most this often.
const RECYCLE_CHECK_MS = 60_000

const numberEnv = (name: string, fallback: number) => {
  const value = Number(process.env[name])
  return Number.isFinite(value) && value > 0 ? value : fallback
}

/// A full collection, without the process having been started with --expose-gc: the pages it frees go back to the OS
/// only on a collection, and the writer allocates nothing between steps to cause one.
let gc: (() => void) | null | undefined
function collectGarbage() {
  if (gc === undefined) {
    try {
      setFlagsFromString('--expose-gc')
      gc = runInNewContext('gc') as () => void
      setFlagsFromString('--no-expose-gc')
    } catch {
      gc = null
    }
  }
  gc?.()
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

type Answer = { key: string; stamp: string; asOf: string; config: string; output: string }
type Claim = { pid: number; stamp: string; at: number }

function readJson<T>(path: string): T | undefined {
  try { return JSON.parse(readFileSync(path, 'utf8')) as T } catch { return undefined }
}

async function configFingerprint(): Promise<string | null> {
  const { getConfigFingerprint } = await import('../serve.js')
  return getConfigFingerprint()
}

/// The longest a reader waits on another process rendering the same shape before it reads on its own.
const CLAIM_WAIT_MS = 120_000

/// The answer stored for this commit and configuration, its `asOf` moved to the lease's latest beat.
async function storedAnswer(path: string, writer: WriterRead): Promise<{ output: string; asOf: string } | undefined> {
  const answer = readJson<Answer>(path)
  if (!answer || answer.stamp !== writer.stamp) return undefined
  const config = await configFingerprint()
  if (config === null || answer.config !== config) return undefined
  // The answer is this commit's; nothing moved since, so it holds as of the lease's latest beat.
  const at = answer.output.lastIndexOf(`"asOf":"${answer.asOf}"`)
  const output = at < 0 || writer.asOf === answer.asOf ? answer.output
    : answer.output.slice(0, at) + `"asOf":"${writer.asOf}"` + answer.output.slice(at + `"asOf":"${answer.asOf}"`.length)
  return { output, asOf: writer.asOf }
}

/// Takes the claim to render one shape, or says who holds it. A claim whose holder is gone is taken over.
function takeClaim(path: string, stamp: string): Claim | { held: Claim } {
  const mine: Claim = { pid: process.pid, stamp, at: Date.now() }
  for (let tries = 0; tries < 3; tries++) {
    try {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      writeFileSync(path, JSON.stringify(mine), { flag: 'wx', mode: 0o600 })
      return mine
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    let text: string
    try { text = readFileSync(path, 'utf8') } catch { continue }
    let held: Claim | undefined
    try { held = JSON.parse(text) as Claim } catch { held = undefined }
    // A claim still being written is its holder's.
    if (!held) {
      if (Date.now() - (statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0) < 1000) return { held: { pid: -1, stamp, at: 0 } }
    } else if (pidAlive(held.pid) && Date.now() - held.at < CLAIM_WAIT_MS) return { held }
    // Its holder died mid-render: it is nobody's.
    try { if (readFileSync(path, 'utf8') === text) unlinkSync(path) } catch { /* gone */ }
  }
  return { held: { pid: -1, stamp, at: 0 } }
}

function dropClaim(path: string, claim: Claim) {
  try { if (readFileSync(path, 'utf8') === JSON.stringify(claim)) unlinkSync(path) } catch { /* gone */ }
}

/// Runs `render` with what it prints to stdout kept as well.
async function capturing(render: () => Promise<void>): Promise<string> {
  const chunks: string[] = []
  const write = process.stdout.write
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
    return (write as (...args: unknown[]) => boolean).call(process.stdout, chunk, ...rest)
  }) as typeof process.stdout.write
  try {
    await render()
  } finally {
    process.stdout.write = write
  }
  return chunks.join('')
}

export type WriterAnswer = { hit: { output: string; asOf: string } } | { rendered: true }

/// A machine-read status while another process is the live writer: rendered at most once per commit and shape, by the
/// first reader that asks for it, and only when one asks.
/// - This commit's answer is stored: it is the answer (`hit`), printed by the caller.
/// - Nobody renders it: `render` runs here, and what it printed is stored when it answered from this commit.
/// - Another process renders it: this one waits for that render and takes its answer.
/// Undefined with no live writer, a shape not kept, or a commit landing as the lease is read; the caller reads as before.
export async function writerAnswer(render: () => Promise<void>): Promise<WriterAnswer | undefined> {
  const args = currentArgs()
  if (!keepable(args)) return undefined
  const key = answerKey(args, process.env)
  const dir = answersDir()
  const answerPath = join(dir, `${key}.json`)
  const claimPath = join(dir, `${key}.claim`)
  const deadline = Date.now() + CLAIM_WAIT_MS
  let waitedMs = 0
  for (;;) {
    const writer = writerRead()
    if (!writer?.stamp) return undefined
    const stored = await storedAnswer(answerPath, writer)
    if (stored) return { hit: stored }
    const claim = takeClaim(claimPath, writer.stamp)
    if ('held' in claim) {
      if (Date.now() > deadline) return undefined
      const started = Date.now()
      while (Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 25))
        const held = readJson<Claim>(claimPath)
        if (!held || held.at !== claim.held.at || !pidAlive(held.pid)) break
      }
      waitedMs += Date.now() - started
      continue
    }
    try {
      // Another reader stored this commit's answer between the look above and the claim.
      const raced = await storedAnswer(answerPath, writer)
      if (raced) return { hit: raced }
      const started = performance.now()
      const output = await capturing(render)
      const config = await configFingerprint()
      // The read takes the lease again: a beat since may have moved its asOf, never its commit.
      const asOf = [...output.matchAll(/"asOf":"([^"]+)"/g)].at(-1)?.[1]
      // Kept only when it is this commit's answer, whole: a commit that landed while rendering, a decline answered
      // another way, or a partial first paint is not.
      const kept = config !== null && !!asOf && archiveStamp() === writer.stamp && !output.includes('"hydration":{"complete":false')
      if (kept) writeAtomic(answerPath, JSON.stringify({ key, stamp: writer.stamp, asOf, config, output } satisfies Answer))
      trace('answer.render', {
        key: key.slice(0, 12), commit: createHash('sha256').update(writer.stamp).digest('hex').slice(0, 12), ...argvSummary(args),
        kept, ms: Math.round(performance.now() - started), ...waitedMs ? { waitedMs } : {},
      })
      return { rendered: true }
    } finally {
      dropClaim(claimPath, claim)
    }
  }
}

/// Stored answers and claims nobody asked for within the hour.
function sweepAnswers(now = Date.now()) {
  const dir = answersDir()
  let names: string[]
  try { names = readdirSync(dir) } catch { return }
  for (const name of names) {
    const path = join(dir, name)
    try { if (now - statSync(path).mtimeMs > ANSWER_DROP_MS) unlinkSync(path) } catch { /* gone */ }
  }
}

// ---------------------------------------------------------------------------
// The writer.

type Scope = 'all' | Set<string>

/// Runs the writer until its parent goes or it is told to stop. Returns `busy` when another process holds the lock.
export async function runNotebookWriter(): Promise<'busy' | 'stopped'> {
  const { stepArchive } = await import('./only.js')
  const { releaseArchiveSums } = await import('./status.js')
  const { withWriterLease, openWriter } = await import('./database.js')
  const { daysLeftMarked, fillMarkedDays } = await import('./day-sums.js')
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
  const toolGapMs = numberEnv('CODEBURN_NOTEBOOK_WRITER_TOOL_GAP_MS', TOOL_GAP_MS)
  const rssCap = numberEnv('CODEBURN_NOTEBOOK_WRITER_RSS_CAP_MB', RSS_CAP_MB) * MB
  const recycleAfterMs = numberEnv('CODEBURN_NOTEBOOK_WRITER_RECYCLE_AFTER_MS', RECYCLE_AFTER_MS)
  const startedAt = Date.now()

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
    /// When each tool other than Claude was last stepped.
    const toolSteppedAt = new Map<string, number>()
    /// What each tool's last step read, as `toolPrint` took it before the step: while it holds, a step reads nothing new.
    const noted = new Map<string, string>()
    let eventSince = false
    let fillAt = 0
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
    const beat = setInterval(() => {
      // Nothing moved since the last step: the notebook still holds every log as it stands now.
      const quiet = !eventSince && !pending && watching.healthy()
      publish(quiet ? { asOf: new Date().toISOString() } : {})
    }, beatMs)
    // Without working watchers a log that moved is found by its stat, once per interval.
    const poll = setInterval(() => { if (!watching.healthy()) ask(new Set(['claude']), 0) }, intervalMs)
    const full = setInterval(() => {
      ask('all', 0)
      sweepAnswers()
    }, numberEnv('CODEBURN_NOTEBOOK_WRITER_FULL_MS', FULL_STEP_MS))
    sweepAnswers()
    // Once steps stop, what they left is collected and its pages handed back, again while each pass still frees some.
    let settling: ReturnType<typeof setTimeout> | undefined
    const settleMs = numberEnv('CODEBURN_NOTEBOOK_WRITER_SETTLE_MS', SETTLE_MS)
    const settle = (pass: number, delay: number) => {
      clearTimeout(settling)
      settling = setTimeout(() => {
        if (stopping || pending) return
        const before = process.memoryUsage().rss
        collectGarbage()
        const { rss: after, heapTotal, heapUsed, external } = process.memoryUsage()
        trace('writer.collect', { pass, rssMB: Math.round(after / MB), freedMB: Math.round((before - after) / MB), heapMB: Math.round(heapUsed / MB), heapTotalMB: Math.round(heapTotal / MB), externalMB: Math.round(external / MB) })
        recycle()
        if (pass + 1 < SETTLE_PASSES && (pass === 0 || before - after >= SETTLE_GAIN_BYTES)) settle(pass + 1, settleMs)
      }, delay)
      settling.unref?.()
    }

    // Past the cap after a full collection, the writer stops; the serve helper that started it starts a fresh one,
    // which takes the lock and steps on from the last commit.
    let recycleTriedAt = 0
    function recycle() {
      const now = Date.now()
      if (stopping || now - startedAt < recycleAfterMs || process.memoryUsage().rss <= rssCap || now - recycleTriedAt < RECYCLE_CHECK_MS) return
      recycleTriedAt = now
      collectGarbage()
      const rss = process.memoryUsage().rss
      if (rss <= rssCap) return
      trace('writer', { state: 'recycle', rssMB: Math.round(rss / MB), capMB: Math.round(rssCap / MB) })
      stopping = true
      wake()
    }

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

    /// `held`: tools left pending for their gap; the notebook does not hold their logs as they stand at the step.
    const step = async (scope: Scope, held: boolean) => {
      const began = Date.now()
      const before = archiveStamp()
      eventSince = false
      let filesRead = 0
      const outcomes: string[] = []
      const asOf = held ? {} : { asOf: new Date(began).toISOString() }
      const onStep = (done: { filesRead: number }) => {
        filesRead += done.filesRead
        publish({ stamp: archiveStamp(), commitAt: new Date().toISOString(), ...asOf })
      }
      const options = { workers, seconds: 2, pauseMs: 250, onStep }
      if (scope === 'all') {
        await loadPricing()
        applyPricingConfig(await readConfig())
        if (getPricingGenerationKey() !== pricing) pricing = getPricingGenerationKey()
        outcomes.push(await stepArchive('writer', () => undefined, undefined, undefined, options))
        for (const tool of tools) toolSteppedAt.set(tool, began)
      } else {
        if (scope.has('claude')) outcomes.push(await stepArchive('writer', () => undefined, undefined, undefined, { ...options, claudeOnly: true }))
        for (const tool of scope) {
          if (tool === 'claude') continue
          const print = await toolPrint(tool)
          if (print && noted.get(tool) === print) {
            trace('writer.skip', { tool })
            continue
          }
          toolSteppedAt.set(tool, Date.now())
          const outcome = await stepArchive('writer', () => undefined, tool, undefined, options)
          outcomes.push(outcome)
          if (print && (outcome === 'built' || outcome === 'still')) noted.set(tool, print)
          else noted.delete(tool)
        }
      }
      const stamp = archiveStamp()
      const committed = stamp !== before
      publish({ stamp, ...asOf, ...committed ? { commitAt: new Date().toISOString() } : {} })
      lastStepAt = Date.now()
      // The writer answers nothing: what a step read to check its commit is not read again before the next one.
      releaseArchiveSums()
      const { rss, heapUsed } = process.memoryUsage()
      trace('writer.step', { scope: scope === 'all' ? 'all' : [...scope].sort(), outcomes, filesRead, committed, ms: lastStepAt - began, rssMB: Math.round(rss / MB), heapMB: Math.round(heapUsed / MB) })
      noteWriter('step')
      settle(0, SETTLE_FIRST_MS)
      // A fill is looked for only while a commit may have left days marked.
      fillAt = daysLeftMarked() === false ? 0 : Date.now() + FILL_GAP_MS
      // Another process took the lock between two transactions: it is the writer now.
      if (outcomes.includes('busy')) stopping = true
      recycle()
    }

    // Commits sum the days they mark within a budget; what they leave is summed here, a short commit at a time, so
    // the sums fill up without waiting for the next step. It reads no logs: the lease keeps its asOf, takes the stamp.
    const fill = () => {
      const began = performance.now()
      const before = archiveStamp()
      let left = 0
      try {
        const { db } = openWriter(archivePath())
        try { left = fillMarkedDays(db, FILL_MS) } finally { db.close() }
      } catch (error) {
        traceError('writer-fill', error)
      }
      const stamp = archiveStamp()
      if (stamp !== before) publish({ stamp, commitAt: new Date().toISOString() })
      fillAt = left ? Date.now() + FILL_GAP_MS : 0
      trace('writer.fill', { left, ms: Math.round(performance.now() - began) })
      if (!left) settle(0, SETTLE_FIRST_MS)
      recycle()
    }

    try {
      while (!stopping) {
        const now = Date.now()
        if (pending && now >= dueAt) {
          let scope: Scope = pending
          pending = undefined
          dueAt = 0
          // A tool other than Claude stepped within its gap waits for the gap's end; the rest of the scope steps now.
          const held: string[] = scope === 'all' ? [] : [...scope].filter(tool => tool !== 'claude' && now < (toolSteppedAt.get(tool) ?? -Infinity) + toolGapMs)
          if (held.length) {
            for (const tool of held) ask(new Set([tool]), toolSteppedAt.get(tool)! + toolGapMs - now)
            const rest = new Set([...scope].filter(tool => !held.includes(tool)))
            if (!rest.size) continue
            scope = rest
          }
          try { await step(scope, held.length > 0) } catch (error) {
            traceError('writer-step', error)
            if ((error as { reason?: string }).reason === 'newer-notebook') break
          }
          continue
        }
        // Never into a step that is due before a fill commit would end.
        const fillsAt = (when: number) => !pending || dueAt - when > 2 * FILL_MS
        if (fillAt && now >= fillAt && fillsAt(now)) {
          fill()
          continue
        }
        const next = woken()
        const due = [pending ? dueAt : 0, fillAt && fillsAt(Math.max(now, fillAt)) ? fillAt : 0].filter(at => at > 0)
        const timer = due.length ? setTimeout(() => wake(), Math.max(0, Math.min(...due) - Date.now())) : undefined
        await next
        clearTimeout(timer)
      }
    } finally {
      clearInterval(beat)
      clearInterval(poll)
      clearInterval(full)
      clearTimeout(midnight)
      clearTimeout(settling)
      watching.close()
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

/// What a step of `tool` reads, as stats: each source's files (a database with its WAL), the Cursor import for the
/// tools it replaces calls of and, for a tool that takes titles from a store beside its logs, its probe roots that are
/// files. Discovery is the step's own, so a source added or gone shows. Undefined when that cannot be told.
async function toolPrint(tool: string): Promise<string | undefined> {
  try {
    const { discoverAllSessionsWithFailures, getProvider } = await import('../providers/index.js')
    const { fingerprintParts } = await import('../session-cache.js')
    const { cursorImportPath, replacedProviders } = await import('../cursor-import.js')
    const provider = await getProvider(tool)
    if (!provider || provider.network) return undefined
    const discovery = await discoverAllSessionsWithFailures(tool)
    if (discovery.failedProviders.length) return undefined
    const paths = new Set<string>()
    for (const source of discovery.sources) for (const path of fingerprintParts(source.path)) paths.add(path)
    if (provider.sessionTitle) {
      for (const root of await provider.probeRoots?.() ?? []) if (statSync(root.path, { throwIfNoEntry: false })?.isFile()) paths.add(root.path)
    }
    if (replacedProviders().includes(tool)) paths.add(cursorImportPath())
    const hash = createHash('sha256').update(discovery.sources.map(source => source.path).join('\n'))
    for (const path of [...paths].sort()) {
      const info = statSync(path, { bigint: true, throwIfNoEntry: false })
      hash.update(`\n${path}\0${info ? [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':') : '-'}`)
    }
    return hash.digest('hex')
  } catch {
    return undefined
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
