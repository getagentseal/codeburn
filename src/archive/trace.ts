import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomBytes } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isMainThread, threadId } from 'node:worker_threads'
import { getCodeburnCacheDir } from '../cache-dir.js'

/// The notebook trace: one JSON line per thing a CodeBurn process did (its surface, each read and who answered it,
/// each step, the writer lock, timed phases, memory marks, counts at exit), appended to
/// <cache dir>/logs/notebook-trace.jsonl. On with `"notebookTrace": true` in config.json or CODEBURN_TRACE=1
/// (CODEBURN_TRACE=0 wins over the config). It names tools, reasons, counts and times only: never a prompt, a
/// command, file contents, an email or a token, and a log by its tool and a short hash of its path. Local only.
/// A write that fails is dropped; nothing here changes an answer or a stored byte.

export const TRACE_FILE = 'notebook-trace.jsonl'
/// The trace moves to `.1` past this size; `.1` moves to `.2`, and the older `.2` goes.
export const TRACE_MAX_BYTES = 200 * 1024 * 1024
const KEEP = 2

let maxBytes = TRACE_MAX_BYTES

/// Tests only: rotate at `bytes` (undefined: the constant).
export function setTraceMaxBytes(bytes: number | undefined): void {
  maxBytes = bytes ?? TRACE_MAX_BYTES
}

type ConfigView = { notebookTrace?: unknown; experimentalArchiveOnly?: unknown; experimentalArchive?: unknown }
let config: { home: string; view: ConfigView } | undefined

function home(): string {
  return process.env.HOME ?? process.env.USERPROFILE ?? ''
}

function configView(): ConfigView {
  const at = home()
  if (config?.home === at) return config.view
  let view: ConfigView = {}
  try { view = JSON.parse(readFileSync(join(homedir(), '.config', 'codeburn', 'config.json'), 'utf8')) as ConfigView } catch { /* defaults */ }
  config = { home: at, view: view && typeof view === 'object' ? view : {} }
  return config.view
}

/// Called wherever a process reads its config again (a serve request), so a changed setting is seen.
export function setTraceConfig(view: ConfigView | undefined): void {
  config = { home: home(), view: view ?? {} }
}

export function traceOn(): boolean {
  const env = process.env.CODEBURN_TRACE?.trim().toLowerCase()
  if (env) return env === '1' || env === 'true'
  return configView().notebookTrace === true
}

function modeNow(): 'only' | 'auto' | 'off' {
  const env = process.env.CODEBURN_ARCHIVE?.trim().toLowerCase()
  if (env === 'only' || env === 'auto' || env === 'off') return env
  const view = configView()
  return view.experimentalArchiveOnly === true ? 'only' : view.experimentalArchive === 'auto' ? 'auto' : 'off'
}

function flagValue(args: readonly string[], ...names: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    for (const name of names) {
      if (arg === name) return args[i + 1]
      if (arg.startsWith(`${name}=`)) return arg.slice(name.length + 1)
    }
  }
  return undefined
}

/// A command line as the trace keeps it: the command, its period, format and provider, and the other flags' names
/// without their values (a value may be a project name or a path).
export function argvSummary(args: readonly string[]): Record<string, unknown> {
  const command = args.find(arg => !arg.startsWith('-'))
  const period = flagValue(args, '--period', '-p')
  const format = flagValue(args, '--format', '-f')
  const provider = flagValue(args, '--provider')
  const flags = [...new Set(args.filter(arg => arg.startsWith('--')).map(arg => arg.split('=')[0]!)
    .filter(name => !['--period', '--format', '--provider'].includes(name)))]
  const word = (value: string | undefined) => value && /^[\w.:-]{1,40}$/.test(value) ? value : value === undefined ? undefined : '?'
  return {
    ...command ? { command: word(command) } : {},
    ...period ? { period: word(period) } : {},
    ...format ? { format: word(format) } : {},
    ...provider ? { provider: word(provider) } : {},
    ...flags.length ? { flags } : {},
  }
}

function detectSurface(): string {
  if (!isMainThread) return 'worker'
  if (/build-child\.[cm]?[jt]s$/.test(process.argv[1] ?? '')) return 'build-child'
  const args = process.argv.slice(2)
  const command = args[0]
  if (command === 'serve') return args.includes('--archive-answers') ? 'serve-answer-child' : args.includes('--notebook-writer') ? 'notebook-writer' : 'serve'
  if (command === 'mcp') return 'mcp'
  if (command === 'archive') return 'archive-cli'
  if (command === 'status' && flagValue(args, '--format', '-f') === 'menubar-json') return 'menubar'
  return 'cli'
}

let surface: string | undefined
let run: string | undefined
let started = false
const startedAt = performance.now()
let exitFields: () => Record<string, unknown> = () => ({})

/// Names this process's surface where the command line cannot tell it.
export function setTraceSurface(name: string): void {
  surface = name
}

/// What the exit line carries besides the process's own numbers (the tripwire's counts).
export function setTraceExitFields(fields: () => Record<string, unknown>): void {
  exitFields = fields
}

const context = new AsyncLocalStorage<Record<string, unknown>>()

/// Every line written inside `fn` carries `fields` (a serve request's id).
export function withTraceContext<T>(fields: Record<string, unknown>, fn: () => T): T {
  return traceOn() ? context.run({ ...context.getStore(), ...fields }, fn) : fn()
}

let file: { path: string; size: number; lines: number } | undefined

function write(record: Record<string, unknown>): void {
  const line = JSON.stringify(record) + '\n'
  const folder = join(getCodeburnCacheDir(), 'logs')
  const path = join(folder, TRACE_FILE)
  try {
    if (file?.path !== path) {
      mkdirSync(folder, { recursive: true, mode: 0o700 })
      file = { path, size: -1, lines: 0 }
    }
    // Other processes append too: the size is looked at again every so often.
    if (file.size < 0 || ++file.lines % 256 === 0) file.size = statSync(path, { throwIfNoEntry: false })?.size ?? 0
    if (file.size + line.length > maxBytes) rotate(path, line.length)
    appendFileSync(path, line, { mode: 0o600 })
    file.size += Buffer.byteLength(line)
  } catch {
    // A folder removed under the trace is made again on the next line.
    file = undefined
  }
}

function rotate(path: string, adding: number) {
  const size = statSync(path, { throwIfNoEntry: false })?.size ?? 0
  file!.size = size
  // Another process rotated it a moment ago.
  if (size + adding <= maxBytes) return
  for (let n = KEEP; n > 1; n--) {
    try { renameSync(`${path}.${n - 1}`, `${path}.${n}`) } catch { /* none yet */ }
  }
  try { renameSync(path, `${path}.1`) } catch { /* another process moved it */ }
  file!.size = 0
}

function base(ev: string): Record<string, unknown> {
  return {
    t: new Date().toISOString(), pid: process.pid, ppid: process.ppid, run, surface,
    ...isMainThread ? {} : { thread: threadId }, ev,
  }
}

function begin() {
  started = true
  surface ??= detectSurface()
  // Children and worker threads take the run id they were started in.
  run = process.env.CODEBURN_TRACE_RUN || randomBytes(4).toString('hex')
  if (isMainThread) process.env.CODEBURN_TRACE_RUN = run
  const args = process.argv.slice(2)
  write({
    ...base('start'), ...argvSummary(surface === 'build-child' ? [] : args), mode: modeNow(), node: process.version,
    ...surface === 'serve' || surface === 'serve-answer-child' ? {
      progressive: process.env.CODEBURN_SERVE_PROGRESSIVE === '1', hydration: process.env.CODEBURN_SERVE_HYDRATION === '1',
    } : {},
    ...surface === 'build-child' ? { prompt: args.length > 0 } : {},
  })
  process.once('exit', code => {
    try {
      flushPhases()
      let extra: Record<string, unknown> = {}
      try { extra = exitFields() } catch { /* the line goes without them */ }
      write({ ...base('end'), code, wallMs: Math.round(performance.now() - startedAt), peakRssMb: peakRssMb(), ...extra })
    } catch { /* diagnostics only */ }
  })
}

export function peakRssMb(): number {
  return Math.round(process.resourceUsage().maxRSS / 1024)
}

/// Opens the process's trace with its start line (a no-op when the trace is off or already open).
export function traceStart(name?: string): void {
  if (name) surface = name
  if (!started && traceOn()) {
    try { begin() } catch { /* diagnostics only */ }
  }
}

export function trace(ev: string, fields: Record<string, unknown> = {}): void {
  if (!traceOn()) return
  try {
    if (!started) begin()
    write({ ...base(ev), ...context.getStore(), ...fields })
  } catch { /* diagnostics only */ }
}

// Many-times-a-step timings (each log's commit, each worker batch) are summed by name and written as one line.
let phases = new Map<string, { n: number; ms: number }>()
let flushedAt = performance.now()
const FLUSH_MS = 2000

export function tracePhaseSample(name: string, ms: number): void {
  const held = phases.get(name)
  if (held) {
    held.n++
    held.ms += ms
  } else phases.set(name, { n: 1, ms })
  // A worker thread is ended without an exit hook: its sums go out every few seconds.
  if (!isMainThread && performance.now() - flushedAt > FLUSH_MS) flushPhases()
}

export function flushPhases(): void {
  flushedAt = performance.now()
  if (!phases.size) return
  const held = phases
  phases = new Map()
  trace('phases', { phases: Object.fromEntries([...held].map(([name, { n, ms }]) => [name, { n, ms: Math.round(ms * 10) / 10 }])) })
}

/// A log named by its tool and a short hash of its path.
export function sourceTag(provider: string, path: string): string {
  return `${provider}#${shortHash(path)}`
}

function shortHash(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 8)
}

const CODE_FILE = /\.(?:[cm]?[jt]sx?)(?::\d+)*$/

/// Text bound for the trace with every path, email and token-looking word taken out. A code file in a stack keeps its
/// name and line; any other path becomes a short hash.
export function scrub(text: string, limit = 2000): string {
  return text
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '<email>')
    .replace(/\b(?:sk|pk|rk|ghp|gho|ghs|xox[abprs]|eyJ)[-_][\w.-]{8,}|\beyJ[\w-]{10,}\.[\w.-]+/g, '<token>')
    .replace(/(^|[\s'"(=[])((?:file:\/\/)?(?:[A-Za-z]:[\\/]|\/|~[\\/])[^\s'"()[\]]*[\\/][^\s'"()[\]]*)/g, (_, lead: string, path: string) => {
      const bare = path.replace(/[),.;]+$/, '')
      const name = bare.split(/[\\/]/).pop() ?? ''
      return lead + (CODE_FILE.test(bare) ? name : `<path#${shortHash(bare)}>`) + path.slice(bare.length)
    })
    .slice(0, limit)
}

/// An error as the trace keeps it: its kind, scrubbed message and the first frames of its stack.
export function traceError(where: string, error: unknown, fields: Record<string, unknown> = {}): void {
  if (!traceOn()) return
  const value = error as { name?: unknown; message?: unknown; stack?: unknown; code?: unknown; reason?: unknown } | undefined
  const message = typeof value?.message === 'string' ? value.message : String(error)
  const stack = typeof value?.stack === 'string' ? value.stack.split('\n').slice(1, 9).map(line => scrub(line.trim(), 300)) : undefined
  trace('error', {
    where, name: typeof value?.name === 'string' ? value.name : typeof error, message: scrub(message, 500),
    ...typeof value?.code === 'string' || typeof value?.code === 'number' ? { code: value.code } : {},
    ...typeof value?.reason === 'string' ? { reason: value.reason } : {},
    ...stack ? { stack } : {},
    ...fields,
  })
}

/// The period a read declared by its first day: `all`, `today`, or how many days back it starts.
export function periodKind(from: string): string {
  if (!from) return 'all'
  const now = new Date()
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())
  const [y, m, d] = from.split('-').map(Number)
  if (!y || !m || !d) return 'other'
  const days = Math.round((today - Date.UTC(y, m - 1, d)) / 86_400_000)
  return days === 0 ? 'today' : `${days}d`
}

/// Tests only: forget the process's trace state, so the next line starts a new one.
export function resetTrace(): void {
  started = false
  surface = undefined
  run = undefined
  file = undefined
  config = undefined
  phases = new Map()
  maxBytes = TRACE_MAX_BYTES
}
