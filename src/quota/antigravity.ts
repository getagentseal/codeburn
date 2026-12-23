// Live Antigravity quota from LOCAL surfaces only - the Antigravity app's own
// language server or a signed-in `agy` CLI's embedded server. The local
// Antigravity language-server protocol is undocumented and
// experimental). No Google OAuth fallback in v1: when no local server answers,
// the provider reports disconnected and the UI shows its Connect affordance.
//
// Endpoints (localhost only, Connect-RPC JSON):
// - POST https://127.0.0.1:<port>/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary
//     (preferred windows; the tier and fallback windows come from)
// - POST https://127.0.0.1:<port>/exa.language_server_pb.LanguageServerService/GetUserStatus
//
// Discovery lists processes to find candidates (app language servers need a
// CSRF token, from `--csrf_token` or a daemon file; `agy` 1.5 also asks for one and gives
// CodeBurn no way to find it, so its 401 is reported as a refusal), then lists each
// pid's listening TCP ports: `ps` and `lsof` on POSIX, Win32_Process and
// `netstat` on Windows, which has neither. Local HTTPS uses a self-signed cert,
// so TLS verification is relaxed ONLY for the 127.0.0.1 loopback probes.
//
// When no local server gives windows, `agy usage --json` on the PATH is the second source.
import { execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, constants, readdirSync, readFileSync, statSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'

import { loadLastReadings, lockLastReadings, saveLastReadings, type CliOutcome, type LastReading, type LastReadings } from './last-reading.js'
import { cleanLabel, fraction, sanitizeError } from './security.js'
import { stepFooter, type QuotaProvider, type QuotaWindow } from './types.js'

const SUMMARY_PATH = '/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary'
const STATUS_PATH = '/exa.language_server_pb.LanguageServerService/GetUserStatus'
const LOCAL_TIMEOUT_MS = 3_000
const AGY_LIMITS = { stopAfterMs: 10_000, killAfterMs: 2_000 }
// Told to stop, CodeBurn gives agy less than that: the desktop app kills a CodeBurn still running 750 ms after asking.
const PARENT_STOP_GRACE_MS = 400
// The longest a run waits for agy before answering anyway; a started attempt older than this was cut off.
const AGY_RUN_LIMIT_MS = AGY_LIMITS.stopAfterMs + AGY_LIMITS.killAfterMs + 1_000
// A leftover agy is the recorded run only if it started this close to the recorded time.
const START_TOLERANCE_MS = 3_000
const AGY_MAX_OUTPUT = 1024 * 1024
// Once agy itself has exited, what it printed is read this long after, even if something it started holds the pipe.
const AGY_EXIT_GRACE_MS = 300
const CLI_SOURCE = 'Source: Antigravity CLI'
// Callers poll `quota` every two minutes; `agy usage` asks Google each time it runs.
const CLI_MIN_INTERVAL_MS = 5 * 60_000
// Signing in clears a signed-out answer, so the first one is asked again sooner; one that persists is asked
// after five minutes, then hourly, so a signed-out agy does not reach its provider on every poll.
const CLI_SIGNED_OUT_RETRY_MS = [30_000, 5 * 60_000, 60 * 60_000]
// Shown in full in a terminal table, so a server cannot fill the screen.
const MAX_GROUPS = 12
const MAX_BUCKETS = 8
const CLI_ATTEMPT_KEY = 'antigravity-cli-attempt'

export type ExecFileFn = (file: string, args: string[]) => Promise<{ stdout: string }>
export type LocalRequestFn = (
  port: number,
  tls: boolean,
  pathName: string,
  body: string,
  csrf?: string,
) => Promise<{ status: number; text: string } | null>

export type AgyRun = { stdout: string; stderr: string; code: number; timedOut: boolean }

export type AntigravityDeps = {
  execFile: ExecFileFn
  request: LocalRequestFn
  /// The `agy` binary on the PATH, or null.
  findAgy: () => string | null
  /// Runs `agy usage --json` with only the given environment, telling `started` its process id.
  runAgy: (file: string, env: NodeJS.ProcessEnv, started?: (pid: number) => void) => Promise<AgyRun>
  /// The last `agy usage` attempt (its time, outcome and, when good, its windows), kept in the last-readings store.
  cliAttempts: { last: () => Promise<LastReading | null>; record: (attempt: LastReading) => Promise<void> }
  now: () => Date
  /// When a process started (epoch ms) and its full command line, or null when that cannot be told.
  processInfo: (pid: number) => Promise<{ startedAt: number; command: string } | null>
  /// Which process listing to ask for. Injected so both branches are testable from either OS.
  platform: string
}

const execFileAsync: ExecFileFn = promisify(execFile)

function postLocal(port: number, tls: boolean, pathName: string, body: string, csrf?: string): Promise<{ status: number; text: string } | null> {
  return new Promise(resolve => {
    const request = (tls ? https : http).request({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: pathName,
      ...(tls ? { rejectUnauthorized: false } : {}),
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        ...(csrf ? { 'X-Codeium-Csrf-Token': csrf } : {}),
      },
      timeout: LOCAL_TIMEOUT_MS,
    }, response => {
      let text = ''
      response.setEncoding('utf8')
      response.on('data', chunk => { text += chunk })
      response.on('end', () => resolve({ status: response.statusCode ?? 0, text }))
    })
    request.on('timeout', () => { request.destroy(); resolve(null) })
    request.on('error', () => resolve(null))
    request.end(body)
  })
}

/// Relative entries are skipped so a program in the current folder cannot answer for the one asked for.
function findExecutable(name: string, dirs: string[]): string | null {
  for (const dir of dirs) {
    if (!dir || !isAbsolute(dir)) continue
    const file = join(dir, name)
    try {
      accessSync(file, constants.X_OK)
      if (statSync(file).isFile()) return file
    } catch { /* not here */ }
  }
  return null
}

function findAgyOnPath(): string | null {
  return findExecutable(process.platform === 'win32' ? 'agy.exe' : 'agy', (process.env.PATH ?? '').split(delimiter))
}

// Where the system keeps ps and lsof: macOS has lsof in /usr/sbin, Linux in /usr/bin or /usr/sbin.
const SYSTEM_DIRS = ['/bin', '/usr/bin', '/usr/sbin', '/sbin']

/// When none is found the answer is still a full path, so starting it fails the way a missing program always did
/// and the caller's own error path decides; a POSIX listing driven from a Windows host gets the same path.
function systemTool(name: string): string {
  return findExecutable(name, SYSTEM_DIRS) ?? `/usr/bin/${name}`
}

// What agy needs to find its login, reach Google and speak the person's language; keys CodeBurn holds stay here.
const AGY_ENV = /^(PATH|HOME|USER|LOGNAME|SHELL|LANG|LC_\w+|TMPDIR|TERM|XDG_\w+|(HTTPS?|ALL|NO)_PROXY)$/i
const AGY_ENV_WINDOWS = /^(SystemRoot|USERPROFILE|APPDATA|LOCALAPPDATA|PATHEXT|TEMP|TMP|HOMEDRIVE|HOMEPATH)$/i

export function agyEnvironment(env: NodeJS.ProcessEnv, platform: string): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key]) => AGY_ENV.test(key) || (platform === 'win32' && AGY_ENV_WINDOWS.test(key))))
}

const PARENT_STOP_SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const

const NO_HOME = 'CodeBurn did not start the Antigravity CLI: it could not find your home folder, the only folder it starts it in. Check that HOME (USERPROFILE on Windows) names a folder that exists, then run this again.'

/// The person's own folder: never the repository `quota` was started from, nor a shared temp folder another user can write to.
function agyHome(): string | null {
  try {
    const home = homedir()
    return isAbsolute(home) && statSync(home).isDirectory() ? home : null
  } catch {
    return null
  }
}

/// Asks to stop at `stopAfterMs`, kills `killAfterMs` later, and answers within a second after that
/// even if something still holds the pipes. Once agy itself exits its output is used after a short grace. On POSIX agy leads its own process group and the whole
/// group is stopped, so nothing it started outlives the run. While it runs, a CodeBurn told to stop
/// ends the group first and then lets the signal have its usual effect.
export function runAgyUsage(file: string, env: NodeJS.ProcessEnv, limits = AGY_LIMITS, started?: (pid: number) => void): Promise<AgyRun> {
  return new Promise(resolve => {
    const out: Buffer[] = []
    const err: Buffer[] = []
    let size = 0
    let timedOut = false
    let overflow = false
    let done = false
    let stoppedBy: NodeJS.Signals | undefined
    let killTimer: NodeJS.Timeout | undefined
    let exitTimer: NodeJS.Timeout | undefined
    const posix = process.platform !== 'win32'
    const cwd = agyHome()
    if (!cwd) throw new Error(NO_HOME)
    let treeEnded = false
    let child: ChildProcess | undefined
    const signal = (sig: NodeJS.Signals) => {
      if (!child?.pid) return
      if (!posix) {
        // Windows has no group to signal and no gentle stop: taskkill ends agy and everything it started, once.
        // Once agy has exited its id can be another program's, so anything it left running is out of reach here.
        if (treeEnded || child.exitCode !== null || child.signalCode !== null) return
        treeEnded = true
        if (spawnSync(system32('taskkill.exe'), ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore', windowsHide: true, timeout: 5_000 }).status !== 0) child.kill(sig)
        return
      }
      try { process.kill(-child.pid, sig) } catch { /* the group is gone */ }
    }
    const stopThenKill = () => {
      signal('SIGTERM')
      killTimer ??= setTimeout(() => signal('SIGKILL'), limits.killAfterMs)
    }
    const killOnExit = () => { signal('SIGKILL') }
    const release = () => {
      for (const sig of PARENT_STOP_SIGNALS) process.off(sig, onStop)
      process.off('exit', killOnExit)
    }
    let raised = false
    const raise = (sig: NodeJS.Signals) => {
      if (raised) return
      raised = true
      release()
      signal('SIGKILL')
      process.kill(process.pid, sig)
    }
    function onStop(sig: NodeJS.Signals) {
      if (stoppedBy) { raise(sig); return }
      stoppedBy = sig
      signal('SIGTERM')
      setTimeout(() => raise(sig), Math.min(limits.killAfterMs, PARENT_STOP_GRACE_MS))
    }
    for (const sig of PARENT_STOP_SIGNALS) process.on(sig, onStop)
    process.on('exit', killOnExit)
    try {
      child = spawn(file, ['usage', '--json'], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: posix })
    } catch (error) {
      release()
      throw error
    }
    if (child.pid) {
      try {
        started?.(child.pid)
      } catch (error) {
        release()
        signal('SIGKILL')
        child.stdout?.destroy(); child.stderr?.destroy()
        throw error
      }
    }
    const stop = setTimeout(() => { timedOut = true; stopThenKill() }, limits.stopAfterMs)
    const giveUp = setTimeout(() => finish(-1), limits.stopAfterMs + limits.killAfterMs + 1_000)
    const finish = (code: number) => {
      if (done) return
      done = true
      clearTimeout(stop); clearTimeout(giveUp)
      child?.stdout?.destroy(); child?.stderr?.destroy()
      resolve({ stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), code: overflow ? -1 : code, timedOut })
    }
    const take = (into: Buffer[]) => (chunk: Buffer) => {
      size += chunk.length
      if (size > AGY_MAX_OUTPUT) {
        if (!overflow) stopThenKill()
        overflow = true
        return
      }
      into.push(chunk)
    }
    child.stdout?.on('data', take(out))
    child.stderr?.on('data', take(err))
    const ended = (code: number) => {
      release()
      clearTimeout(killTimer)
      clearTimeout(exitTimer)
      // Whatever agy started and left running goes with it.
      signal('SIGKILL')
      if (stoppedBy) raise(stoppedBy)
      finish(code)
    }
    child.on('error', () => ended(-1))
    child.on('exit', code => { exitTimer ??= setTimeout(() => ended(code ?? -1), AGY_EXIT_GRACE_MS) })
    child.on('close', code => ended(code ?? -1))
  })
}

// Without its record of attempts CodeBurn cannot keep agy to the limit, so it does not start agy; these say why.
const STORE_NEWER = 'CodeBurn did not start the Antigravity CLI: its record of when it last did was written by a newer CodeBurn. Update CodeBurn, then run this again.'
const STORE_UNUSABLE = 'CodeBurn did not start the Antigravity CLI: it could not read or save its record of when it last did. Check that the CodeBurn cache folder can be written, then run this again.'

async function attemptStore(): Promise<LastReadings> {
  const { readings, writable, unreadable } = await loadLastReadings()
  if (!writable) throw new Error(STORE_NEWER)
  if (unreadable) throw new Error(STORE_UNUSABLE)
  return readings
}

/// One CodeBurn at a time reads and saves attempts, so two at once cannot both start agy or drop each other's record.
async function holdingStore<T>(work: (held: () => Promise<boolean>) => Promise<T>): Promise<T> {
  const lock = await lockLastReadings()
  if (!lock) throw new Error(STORE_UNUSABLE)
  try { return await work(lock.held) } finally { await lock.release() }
}

const storedCliAttempts: AntigravityDeps['cliAttempts'] = {
  last: async () => (await attemptStore())[CLI_ATTEMPT_KEY] ?? null,
  record: async attempt => {
    const readings = await attemptStore()
    readings[CLI_ATTEMPT_KEY] = attempt
    await saveLastReadings(readings).catch(() => { throw new Error(STORE_UNUSABLE) })
  },
}

/// `ps` elapsed time is `[[dd-]hh:]mm:ss` on macOS and Linux alike, whatever the locale.
async function psProcessInfo(pid: number): Promise<{ startedAt: number; command: string } | null> {
  if (process.platform === 'win32') return null
  try {
    const { stdout } = await execFileAsync(systemTool('ps'), ['-ww', '-o', 'etime=,command=', '-p', String(pid)])
    const match = stdout.match(/^\s*(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s+(.+)$/m)
    if (!match) return null
    const [, days = '0', hours = '0', minutes, seconds, command] = match
    const elapsed = ((Number(days) * 24 + Number(hours)) * 60 + Number(minutes)) * 60 + Number(seconds)
    return { startedAt: Date.now() - elapsed * 1000, command: command! }
  } catch {
    return null
  }
}

const defaults: AntigravityDeps = {
  execFile: execFileAsync,
  request: postLocal,
  findAgy: findAgyOnPath,
  runAgy: (file, env, started) => runAgyUsage(file, env, AGY_LIMITS, started),
  cliAttempts: storedCliAttempts,
  now: () => new Date(),
  processInfo: psProcessInfo,
  platform: process.platform,
}

function empty(connection: QuotaProvider['connection'], reason?: QuotaProvider['reason']): QuotaProvider {
  return { provider: 'antigravity', connection, primary: null, details: [], planLabel: null, footerLines: [], ...(reason ? { reason } : {}) }
}

// Process kinds distinguish the app language server from standalone processes.
// carries richer quota data than the IDE variant, so IDE matches are skipped;
// a CLI (`agy`) match is accepted because older tokenless versions expose the
// same summary payload.
const LANGUAGE_SERVER = /language[_-]server(_macos)?(_arm)?/
const IDE_MARKER = /antigravity[-_]ide/i
const CLI_MARKER = /antigravity[-_]cli/i
const AGY_BINARY = /(^|\/|\s)agy(\s|$)/
const APP_MARKER = /--app_data_dir[= ]"?antigravity(?![\w-])|\/antigravity\//i

type Candidate = { pid: string; cli: boolean; csrf?: string; extPort?: number }

function flagValue(line: string, flag: string): string | undefined {
  const match = line.match(new RegExp(`${flag}[= ]([^\\s]+)`))
  return match?.[1]
}

/// Newer app servers keep the token off the command line and write it, with their pid, to
/// `hub_<port>.json` here. Files from exited servers stay behind, so only the newest one
/// naming this pid counts.
export function daemonHub(pid: string, dir = join(homedir(), '.gemini', 'antigravity', 'daemon')): { csrfToken: string; httpsPort: number } | undefined {
  let names: string[]
  try { names = readdirSync(dir) } catch { return undefined }
  let found: { csrfToken: string; httpsPort: number } | undefined
  let newest = -Infinity
  for (const name of names) {
    if (!/^hub_\d+\.json$/.test(name)) continue
    try {
      const file = join(dir, name)
      const hub = JSON.parse(readFileSync(file, 'utf8'))
      const modified = statSync(file).mtimeMs
      if (hub?.pid !== Number(pid) || typeof hub.csrfToken !== 'string' || !/^[\w-]+$/.test(hub.csrfToken) || modified <= newest) continue
      found = { csrfToken: hub.csrfToken, httpsPort: Number(hub.httpsPort) }
      newest = modified
    } catch { /* unreadable or malformed */ }
  }
  return found
}

export function classifyProcessLine(line: string, daemonDir?: string): Candidate | null {
  const isServer = LANGUAGE_SERVER.test(line)
  const isCli = !isServer && (CLI_MARKER.test(line) || AGY_BINARY.test(line))
  if (!isServer && !isCli) return null
  const pid = line.trim().match(/^(\d+)/)?.[1]
  if (!pid) return null
  // A desktop language server with no token anywhere is skipped so a later,
  // valid server can be found; the CLI exposes no CSRF flag. IDE
  // language servers are excluded too - their payloads lack the weekly groups.
  if (!isCli && (!APP_MARKER.test(line) || IDE_MARKER.test(line))) return null
  const csrf = flagValue(line, '--csrf_token') ?? (isCli ? undefined : daemonHub(pid, daemonDir)?.csrfToken)
  if (!isCli && !csrf) return null
  const extPort = Number(flagValue(line, '--extension_server_port'))
  return { pid, cli: isCli, csrf, extPort: Number.isFinite(extPort) && extPort > 0 ? extPort : undefined }
}

/// Windows has no `ps`, and asking for one is a spawn failure rather than an empty answer:
/// every quota poll there printed `ps: unknown option -- x` and reported a transient failure.
/// Win32_Process is the same listing by another name, and it is already how
/// src/providers/antigravity.ts finds these servers. The Where-Object is only a prefilter to
/// keep the output small; `classifyProcessLine` still decides what counts.
const WINDOWS_PROCESS_SCRIPT = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  'Get-CimInstance Win32_Process'
    + " | Where-Object { $_.CommandLine -and ($_.CommandLine -like '*antigravity*'"
    + " -or $_.CommandLine -like '*language_server*' -or $_.CommandLine -like '*agy*') }"
    + ' | ForEach-Object { "$($_.ProcessId) $($_.CommandLine)" }',
].join('; ')

/// Windows searches the current directory before PATH, so a system tool by bare name lets
/// anything dropped beside the caller answer for it.
function system32(exe: string, env: NodeJS.ProcessEnv = process.env): string {
  const root = env.SystemRoot
  const base = root && /^[a-zA-Z]:[\\/]/.test(root) ? root.replace(/[\\/]+$/, '') : 'C:\\Windows'
  return `${base}\\System32\\${exe}`
}

/// One line per process, `<pid> <command line>`, on every platform.
async function listProcesses(deps: AntigravityDeps): Promise<string> {
  if (deps.platform === 'win32') {
    const { stdout } = await deps.execFile(system32('WindowsPowerShell\\v1.0\\powershell.exe'), [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WINDOWS_PROCESS_SCRIPT,
    ])
    return stdout
  }
  const { stdout } = await deps.execFile(systemTool('ps'), ['-ax', '-o', 'pid=,command='])
  return stdout
}

/// `netstat -ano` rows are `Proto  Local  Foreign  State  PID`. The state word is localized,
/// so it is not matched on: a row for this pid that is not listening only gives a port the
/// probe then fails to reach, which costs one refused connection and no wrong answer.
export function parseNetstatPorts(stdout: string, pid: string): number[] {
  const ports = new Set<number>()
  for (const line of stdout.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/)
    if (parts.length < 5 || !/^TCP$/i.test(parts[0]!) || parts[parts.length - 1] !== pid) continue
    const port = Number(parts[1]!.split(':').pop())
    if (Number.isFinite(port) && port > 0) ports.add(port)
  }
  return [...ports]
}

async function discoverCandidates(deps: AntigravityDeps): Promise<Candidate[]> {
  const stdout = await listProcesses(deps)
  const seen = new Set<string>()
  const candidates: Candidate[] = []
  for (const line of stdout.split('\n')) {
    const candidate = classifyProcessLine(line)
    if (!candidate || seen.has(candidate.pid)) continue
    seen.add(candidate.pid)
    candidates.push(candidate)
  }
  // The app source ranks above the CLI: richer quota data beats availability.
  return candidates.sort((a, b) => Number(a.cli) - Number(b.cli))
}

async function listeningPorts(deps: AntigravityDeps, pid: string): Promise<number[]> {
  try {
    // No lsof on Windows either; netstat is the listing that ships with it.
    if (deps.platform === 'win32') {
      const { stdout } = await deps.execFile(system32('netstat.exe'), ['-ano', '-p', 'TCP'])
      return parseNetstatPorts(stdout, pid)
    }
    const { stdout } = await deps.execFile(systemTool('lsof'), ['-nP', '-iTCP', '-sTCP:LISTEN', '-a', '-p', pid])
    const ports = [...stdout.matchAll(/:(\d+)\s/g)].map(match => Number(match[1]))
    return [...new Set(ports)].filter(port => Number.isFinite(port) && port > 0)
  } catch {
    return []
  }
}

function resetTimeOf(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const date = new Date(value > 1e12 ? value : value * 1000)
    return Number.isNaN(date.getTime()) ? null : date.toISOString()
  }
  if (typeof value === 'string' && !Number.isNaN(Date.parse(value))) return new Date(value).toISOString()
  return null
}

function windowOf(label: string, remainingFraction: unknown, resetTime?: unknown): QuotaWindow | null {
  const remaining = fraction(typeof remainingFraction === 'number' ? (1 - remainingFraction) * 100 : NaN)
  if (remaining === null) return null
  return { label, percent: remaining, resetsAt: resetTimeOf(resetTime ?? null) }
}

/** Preferred payload: two named quota groups of model buckets. */
export function decodeAntigravitySummary(body: unknown): QuotaWindow[] {
  const data = body && typeof body === 'object' ? body as Record<string, any> : {}
  // 2.16+ wraps the groups in `response`; older local servers return them directly.
  const groups = Array.isArray(data.response?.groups) ? data.response.groups : data.groups
  const windows: QuotaWindow[] = []
  for (const group of (Array.isArray(groups) ? groups : []).slice(0, MAX_GROUPS)) {
    const groupName = typeof group?.displayName === 'string' ? cleanLabel(group.displayName) : ''
    for (const bucket of (Array.isArray(group?.buckets) ? group.buckets : []).slice(0, MAX_BUCKETS)) {
      const own = cleanLabel(typeof bucket?.displayName === 'string' ? bucket.displayName : typeof bucket?.bucketId === 'string' ? bucket.bucketId : '')
      if (!own) continue
      const name = [groupName, own].filter(Boolean).join(' · ')
      const window = windowOf(
        name,
        bucket?.remainingFraction ?? bucket?.remaining?.remainingFraction,
        bucket?.resetTime ?? bucket?.remaining?.resetTime,
      )
      if (window) windows.push(window)
    }
  }
  return windows
}

/** Legacy payload: flat per-model quota rows under GetUserStatus. */
export function decodeAntigravityStatus(body: unknown): QuotaWindow[] {
  const data = body && typeof body === 'object' ? body as Record<string, any> : {}
  const configs = data.userStatus?.cascadeModelConfigData?.clientModelConfigs
  const windows: QuotaWindow[] = []
  for (const config of (Array.isArray(configs) ? configs : []).slice(0, MAX_GROUPS * MAX_BUCKETS)) {
    // Current servers expose the display name as `label`, not `modelName`.
    const name = cleanLabel(typeof config?.label === 'string' && config.label.trim() ? config.label
      : typeof config?.modelName === 'string' ? config.modelName : '')
    if (!name) continue
    const window = windowOf(name, config?.quotaInfo?.remainingFraction, config?.quotaInfo?.resetTime)
    if (window) windows.push(window)
  }
  return windows
}

function planFromStatus(body: unknown): string | null {
  const data = body && typeof body === 'object' ? body as Record<string, any> : {}
  // userTier is the Google subscription; planStatus.planInfo.planName says "Pro" even on the free tier.
  const plan = [data.userStatus?.userTier?.name, data.planName, data.userStatus?.planName, data.account_plan]
    .find(value => typeof value === 'string' && value.trim())
  return plan ? cleanLabel(plan) || null : null
}

type Seen = { answered: boolean; refused: boolean }

async function probePort(deps: AntigravityDeps, port: number, csrf: string | undefined, seen: Seen): Promise<{ windows: QuotaWindow[]; planLabel: string | null } | null> {
  const body = JSON.stringify({})
  for (const tls of [true, false]) {
    const summary = await deps.request(port, tls, SUMMARY_PATH, body, csrf)
    if (summary?.status === 200) seen.answered = true
    if (summary?.status === 401 || summary?.status === 403) seen.refused = true
    const summaryWindows = summary?.status === 200 ? decodeAntigravitySummary(parseJson(summary.text)) : []
    // The summary payload carries no tier, so GetUserStatus is asked either way.
    const status = await deps.request(port, tls, STATUS_PATH, body, csrf)
    const parsed = status?.status === 200 ? parseJson(status.text) : null
    const windows = summaryWindows.length > 0 ? summaryWindows : decodeAntigravityStatus(parsed)
    if (windows.length > 0) return { windows, planLabel: planFromStatus(parsed) }
    // Plain HTTP sent to a TLS port logs a handshake error in agy's own terminal.
    if (summary || status) return null
  }
  return null
}

function parseJson(text: string): unknown {
  try { return JSON.parse(text) } catch { return null }
}

/** `agy usage --json`: windows from `command.data.groups[].buckets[]`, named as the local summary names them. */
export function decodeAgyUsage(body: unknown): QuotaWindow[] {
  const data = body && typeof body === 'object' ? body as Record<string, any> : {}
  if (data.status !== 'SUCCESS' || data.command?.name !== 'usage') return []
  const groups = data.command.data?.groups
  return decodeAntigravitySummary({
    groups: (Array.isArray(groups) ? groups : []).filter((group: any) => typeof group?.name === 'string').map((group: any) => ({
      displayName: group.name,
      buckets: (Array.isArray(group.buckets) ? group.buckets : [])
        .filter((bucket: any) => typeof bucket?.name === 'string' && typeof bucket?.id === 'string')
        .map((bucket: any) => ({
          displayName: bucket.name,
          remainingFraction: bucket.remaining_fraction,
          // Only a date string: a number here once showed as 1970.
          resetTime: typeof bucket.reset_time === 'string' && !Number.isNaN(Date.parse(bucket.reset_time)) ? bucket.reset_time : undefined,
        })),
    })),
  })
}

// What agy prints when signed out. A bare "log in" is not enough: an older agy's help lists "login  Log in".
const SIGNED_OUT = /\bnot (signed|logged) in\b|\blogin required\b|\bunauthenticated\b/i
// Help or an unknown-command error from an agy that predates `usage`.
const NO_USAGE_COMMAND = /^\s*usage:|available commands|unknown (sub)?command/im

function connected(windows: QuotaWindow[], planLabel: string | null, footerLines: string[]): QuotaProvider {
  const sorted = [...windows].sort((a, b) => b.percent - a.percent)
  return { provider: 'antigravity', connection: 'connected', primary: sorted[0] ?? null, details: sorted, planLabel, footerLines }
}

function clock(ms: number): string {
  return new Date(Math.ceil(ms / 1000) * 1000).toLocaleTimeString()
}

/// `signedOut` is how many signed-out answers came in a row, this one included.
function retryAfterMs(outcome: CliOutcome, signedOut = 1): number {
  return outcome === 'signedOut' ? CLI_SIGNED_OUT_RETRY_MS[Math.min(signedOut, CLI_SIGNED_OUT_RETRY_MS.length) - 1]! : CLI_MIN_INTERVAL_MS
}

/// Says when agy was asked and from when a run asks it again, since until then the answer is replayed.
function cliFailure(outcome: Exclude<CliOutcome, 'ok'>, askedAt: number, fresh: boolean, noUsageCommand = false, signedOut = 1): QuotaProvider {
  const asked = `when CodeBurn asked at ${clock(askedAt)}`
  const after = clock(askedAt + retryAfterMs(outcome, signedOut))
  // Disconnected, so no error reaches the JSON: the dock draws "Reconnect required" for any error.
  const step = (line: string, reason?: QuotaProvider['reason']) => ({ ...empty('disconnected', reason), footerLines: stepFooter([line]) })
  switch (outcome) {
    case 'started': return step(`CodeBurn started the Antigravity CLI at ${clock(askedAt)} and it has not answered yet. Run this again after ${clock(askedAt + AGY_RUN_LIMIT_MS)}.`, 'unavailable')
    case 'timedOut': return step(`The Antigravity CLI did not answer within 10 seconds ${asked}. Run this again after ${after}.`, 'unavailable')
    case 'signedOut': return fresh && signedOut === 1 ? empty('disconnected')
      : step(`The Antigravity CLI said you were not signed in ${asked}. Run agy and sign in, then run this again after ${after}.`)
    case 'failed': return noUsageCommand
      ? step(`This agy has no usage command, so it cannot report Antigravity limits (CodeBurn asked at ${clock(askedAt)}). Update the Antigravity CLI, then run this again after ${after}.`, 'unavailable')
      : step(`The Antigravity CLI could not report usage ${asked}. Run this again after ${after}.`, 'unavailable')
    case 'unreadable': return step(`The Antigravity CLI answered ${asked}, but CodeBurn could not understand the answer. Its format may have changed: update CodeBurn, then run this again after ${after}.`, 'unreadableAnswer')
  }
}

async function readAgyUsage(deps: AntigravityDeps, file: string, env: NodeJS.ProcessEnv, started: (pid: number) => void): Promise<{ outcome: CliOutcome; windows: QuotaWindow[]; noUsageCommand?: true }> {
  let run: AgyRun
  try { run = await deps.runAgy(file, env, started) } catch (error) {
    console.warn(`Antigravity CLI quota unavailable: ${sanitizeError(error)}`)
    return { outcome: 'failed', windows: [] }
  }
  if (run.timedOut) return { outcome: 'timedOut', windows: [] }
  const body = parseJson(run.stdout) as Record<string, unknown> | null
  const output = `${run.stderr}\n${run.stdout}`
  if (body?.status !== 'SUCCESS' && SIGNED_OUT.test(output)) return { outcome: 'signedOut', windows: [] }
  if (body?.status !== 'SUCCESS' && NO_USAGE_COMMAND.test(output)) return { outcome: 'failed', windows: [], noUsageCommand: true }
  // agy's own JSON saying the command did not succeed is a failed run, not an answer CodeBurn misread.
  if (run.code !== 0 || (typeof body?.status === 'string' && body.status !== 'SUCCESS')) return { outcome: 'failed', windows: [] }
  const windows = decodeAgyUsage(body)
  return { outcome: windows.length > 0 ? 'ok' : 'unreadable', windows }
}

/// Disconnected with no error, like any other agy failure, so the dock does not read it as "reconnect".
function notStarted(line: string): QuotaProvider {
  return { ...empty('disconnected', 'unavailable'), footerLines: stepFooter([line]) }
}

function storeFailure(error: unknown): QuotaProvider {
  return notStarted(error instanceof Error && error.message === STORE_NEWER ? STORE_NEWER : STORE_UNUSABLE)
}

function agyHash(file: string): string {
  return createHash('sha256').update(file).digest('hex').slice(0, 16)
}

/// An attempt still marked started after a run's own limit was cut off with agy perhaps still running. That agy
/// is ended only when it is verifiably the recorded run: the same agy path, started at the recorded time. Process
/// ids are reused, so an id alone is never enough; anything unverified is left alone and still counts as the attempt.
async function endLeftover(deps: AntigravityDeps, last: LastReading, agy: string): Promise<LastReading> {
  const pid = last.run?.pid
  if (!pid || last.run?.agy !== agyHash(agy)) return last
  const info = await deps.processInfo(pid).catch(() => null)
  if (!info || Math.abs(info.startedAt - Date.parse(last.at)) > START_TOLERANCE_MS || !info.command.includes(`${agy} usage --json`)) return last
  // agy leads its own process group, so this ends what it started too.
  try { process.kill(-pid, 'SIGKILL') } catch { return last }
  const ended: LastReading = { at: last.at, windows: [], source: 'cli', outcome: 'timedOut' }
  await holdingStore(async () => {
    if ((await deps.cliAttempts.last())?.at === last.at) await deps.cliAttempts.record(ended)
  }).catch(() => {})
  return ended
}

/// Whether the last attempt still stands for a new one: a good answer under five minutes old, or a failure not yet due again.
function stillCounts(last: LastReading | null, now: number): boolean {
  if (!last?.outcome) return false
  const at = Date.parse(last.at)
  return at <= now && now - at < retryAfterMs(last.outcome, last.signedOut)
}

/// Another CodeBurn is running agy: its answer is this one's too. Given up once that agy has ended without one, as after Ctrl+C.
async function answerOfOther(deps: AntigravityDeps, started: LastReading, now: number): Promise<LastReading> {
  const until = Date.now() + AGY_RUN_LIMIT_MS - (now - Date.parse(started.at))
  let last = started
  for (let ended = 0; last.outcome === 'started' && ended < 5 && Date.now() < until;) {
    await new Promise(resolve => setTimeout(resolve, 100))
    last = await deps.cliAttempts.last().catch(() => null) ?? last
    if (last.run?.pid && !isRunning(last.run.pid)) ended++
  }
  return last
}

function isRunning(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM' }
}

function cliConnected(windows: QuotaWindow[], footer: string): QuotaProvider {
  return { ...connected(windows, null, [footer]), source: 'cli' }
}

function readAgo(at: number, now: number): string {
  const minutes = Math.round((now - at) / 60_000)
  return minutes < 1 ? 'just now' : `${minutes} min ago`
}

/// Most specific first: when both sources fail, the one that knows more is reported.
const FAILURE_ORDER = ['noLogin', 'unreadableAnswer', 'requestRefused', 'unavailable', 'appNotRunning']

function failureRank(quota: QuotaProvider): number {
  return FAILURE_ORDER.indexOf(quota.reason ?? (quota.connection === 'disconnected' ? 'noLogin' : 'unavailable'))
}

export async function fetchAntigravityQuota(deps: Partial<AntigravityDeps> = {}): Promise<QuotaProvider> {
  const resolved = { ...defaults, ...deps }
  const local = await readLocalServer(resolved)
  if (local.connection === 'connected') return local
  const agy = resolved.findAgy()
  if (!agy) return local
  let now = resolved.now().getTime()
  let last: LastReading | null
  try { last = await resolved.cliAttempts.last() } catch (error) { return storeFailure(error) }
  if (last?.outcome === 'started' && now - Date.parse(last.at) >= AGY_RUN_LIMIT_MS) last = await endLeftover(resolved, last, agy)
  let claimed: LastReading | undefined
  if (!stillCounts(last, now)) {
    if (!agyHome()) return notStarted(NO_HOME)
    try {
      claimed = await holdingStore(async held => {
        // Another CodeBurn may have started agy while this one waited.
        last = await resolved.cliAttempts.last()
        now = resolved.now().getTime()
        if (stillCounts(last, now)) return undefined
        // Recorded before agy starts, so a CodeBurn killed mid-run still leaves an attempt that counts against the limit.
        const attempt: LastReading = { at: new Date(now).toISOString(), windows: [], source: 'cli', outcome: 'started', run: { agy: agyHash(agy) } }
        await resolved.cliAttempts.record(attempt)
        // A computer that slept in here may have lost the store to another CodeBurn, which then started agy itself.
        if (!await held()) throw new Error(STORE_UNUSABLE)
        return attempt
      })
    } catch (error) { return storeFailure(error) }
  }
  if (!claimed && last?.outcome === 'started' && now - Date.parse(last.at) < AGY_RUN_LIMIT_MS) {
    last = await answerOfOther(resolved, last, now)
    now = resolved.now().getTime()
  }
  let outcome: CliOutcome
  let askedAt = now
  let fresh = true
  let noUsageCommand = false
  let signedOut = last?.signedOut ?? 1
  if (last?.outcome && !claimed) {
    const lastAt = Date.parse(last.at)
    // A good answer under five minutes old is the reading; a failed attempt is not repeated yet.
    if (last.outcome === 'ok') {
      const windows = last.windows.map(w => ({ label: w.label, percent: w.usedPct / 100, resetsAt: w.resetsAt ?? null }))
      return cliConnected(windows, `${CLI_SOURCE}, read ${readAgo(lastAt, now)}`)
    }
    outcome = last.outcome === 'started' && now - lastAt >= AGY_RUN_LIMIT_MS ? 'timedOut' : last.outcome
    askedAt = lastAt
    fresh = false
  } else {
    const attempt = claimed!
    let pidRecorded: Promise<void> = Promise.resolve()
    const result = await readAgyUsage(resolved, agy, agyEnvironment(process.env, resolved.platform), pid => {
      pidRecorded = holdingStore(() => resolved.cliAttempts.record({ ...attempt, run: { agy: agyHash(agy), pid } })).catch(() => {})
    })
    await pidRecorded
    const stored = result.windows.map(w => ({ label: w.label, usedPct: Math.round(w.percent * 1000) / 10, ...(w.resetsAt ? { resetsAt: w.resetsAt } : {}) }))
    signedOut = (last?.outcome === 'signedOut' ? last.signedOut ?? 1 : 0) + 1
    await holdingStore(() => resolved.cliAttempts.record({
      at: attempt.at, windows: stored, source: 'cli', outcome: result.outcome, ...(result.outcome === 'signedOut' ? { signedOut } : {}),
    })).catch(() => {})
    if (result.outcome === 'ok') return cliConnected(result.windows, CLI_SOURCE)
    outcome = result.outcome
    noUsageCommand = result.noUsageCommand === true
  }
  const cli = cliFailure(outcome, askedAt, fresh, noUsageCommand, signedOut)
  return failureRank(cli) < failureRank(local) ? cli : local
}

async function readLocalServer(resolved: AntigravityDeps): Promise<QuotaProvider> {
  try {
    const candidates = await discoverCandidates(resolved)
    if (candidates.length === 0) return empty('disconnected', 'appNotRunning')
    const seen: Seen = { answered: false, refused: false }
    for (const candidate of candidates) {
      const ports = await listeningPorts(resolved, candidate.pid)
      if (candidate.extPort !== undefined && !ports.includes(candidate.extPort)) ports.push(candidate.extPort)
      for (const port of ports) {
        const found = await probePort(resolved, port, candidate.csrf, seen)
        if (found) return connected(found.windows, found.planLabel, [])
      }
    }
    return empty('disconnected', seen.answered ? 'unreadableAnswer' : seen.refused ? 'requestRefused' : 'appNotRunning')
  } catch (error) {
    console.warn(`Antigravity quota unavailable: ${sanitizeError(error)}`)
    return empty('transientFailure')
  }
}
