// Live Antigravity quota from the Antigravity app's own language server or a
// signed-in `agy` CLI's embedded server, then from `codeburn quota`. The local
// Antigravity language-server protocol is undocumented and
// experimental). No Google OAuth fallback in v1.
//
// Endpoints (localhost only, Connect-RPC JSON):
// - POST https://127.0.0.1:<port>/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary
//     (preferred windows; the tier and fallback windows come from)
// - POST https://127.0.0.1:<port>/exa.language_server_pb.LanguageServerService/GetUserStatus
//
// Discovery lists processes to find candidates (app language servers need a
// CSRF token, from `--csrf_token` or a daemon file; `agy` 1.5 also asks for one and gives
// CodeBurn no way to find it), then lists each
// pid's listening TCP ports: `ps` and `lsof` on POSIX, Win32_Process and
// `netstat` on Windows, which has neither. Local HTTPS uses a self-signed cert,
// so TLS verification is relaxed ONLY for the 127.0.0.1 loopback probes.
//
// When no local server gives windows, `codeburn quota` is asked. It runs `agy usage`, and the rules for
// how often that starts and how it ends live there alone (src/quota/antigravity.ts).
import { execFile } from 'node:child_process'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { accountMarker } from './account'
import { CliError, isExecutableFile, searchDirs, spawnCli } from '../cli'
import { fraction, sanitizeError } from './security'
import type { QuotaProvider, QuotaWindow } from './types'

const SUMMARY_PATH = '/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary'
const STATUS_PATH = '/exa.language_server_pb.LanguageServerService/GetUserStatus'
const LOCAL_TIMEOUT_MS = 3_000

export type ExecFileFn = (file: string, args: string[]) => Promise<{ stdout: string }>
export type LocalRequestFn = (
  port: number,
  tls: boolean,
  pathName: string,
  body: string,
  csrf?: string,
) => Promise<{ status: number; text: string } | null>

export type AntigravityDeps = {
  execFile: ExecFileFn
  request: LocalRequestFn
  /// Whether `codeburn quota` would find an `agy` to run; without one it knows no more than the local server said.
  hasAgy: () => boolean
  /// The report of `codeburn quota` for Antigravity alone: the full one opens the Keychain for other providers.
  askCli: () => Promise<unknown>
  /// Which process listing to ask for. Injected so both branches are testable from either OS.
  platform: string
}

const run = promisify(execFile)
const execFileAsync: ExecFileFn = (file, args) => run(file, args, { windowsHide: true })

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

const defaults: AntigravityDeps = {
  execFile: execFileAsync,
  request: postLocal,
  hasAgy: () => searchDirs().some(dir => isExecutableFile(join(dir, process.platform === 'win32' ? 'agy.exe' : 'agy'))),
  askCli: () => spawnCli(['quota', '--format', 'json', '--provider', 'antigravity']),
  platform: process.platform,
}

function empty(connection: QuotaProvider['connection']): QuotaProvider {
  return { provider: 'antigravity', connection, primary: null, details: [], planLabel: null, footerLines: [] }
}

// Process kinds distinguish the app language server from standalone processes.
// carries richer quota data than the IDE variant, so IDE matches are skipped;
// a CLI (`agy`) match is accepted because its tokenless server exposes the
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
  // valid server can be found; the CLI exposes no CSRF flag and needs none. IDE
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
  const { stdout } = await deps.execFile('ps', ['-ax', '-o', 'pid=,command='])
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
    const { stdout } = await deps.execFile('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-a', '-p', pid])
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
  for (const group of Array.isArray(groups) ? groups : []) {
    const groupName = typeof group?.displayName === 'string' ? group.displayName : ''
    for (const bucket of Array.isArray(group?.buckets) ? group.buckets : []) {
      const name = [groupName, typeof bucket?.displayName === 'string' ? bucket.displayName : bucket?.bucketId]
        .filter(Boolean).join(' · ')
      if (!name) continue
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
  for (const config of Array.isArray(configs) ? configs : []) {
    // Current servers expose the display name as `label`, not `modelName`.
    const name = typeof config?.label === 'string' && config.label.trim() ? config.label
      : typeof config?.modelName === 'string' ? config.modelName : ''
    if (!name) continue
    const window = windowOf(name, config?.quotaInfo?.remainingFraction, config?.quotaInfo?.resetTime)
    if (window) windows.push(window)
  }
  return windows
}

function accountFromStatus(body: unknown): { account?: string; accountName?: string } {
  const email = (body as Record<string, any> | null)?.userStatus?.email
  return { account: accountMarker(email), accountName: typeof email === 'string' ? email : undefined }
}

function planFromStatus(body: unknown): string | null {
  const data = body && typeof body === 'object' ? body as Record<string, any> : {}
  // userTier is the Google subscription; planStatus.planInfo.planName says "Pro" even on the free tier.
  const plan = [data.userStatus?.userTier?.name, data.planName, data.userStatus?.planName, data.account_plan]
    .find(value => typeof value === 'string' && value.trim())
  return plan ? plan.trim() : null
}

async function probePort(deps: AntigravityDeps, port: number, csrf?: string): Promise<{ windows: QuotaWindow[]; planLabel: string | null; account?: string; accountName?: string; partial: boolean } | null> {
  const body = JSON.stringify({})
  for (const tls of [true, false]) {
    const summary = await deps.request(port, tls, SUMMARY_PATH, body, csrf)
    const summaryWindows = summary?.status === 200 ? decodeAntigravitySummary(parseJson(summary.text)) : []
    // The summary payload carries no tier, so GetUserStatus is asked either way.
    const status = await deps.request(port, tls, STATUS_PATH, body, csrf)
    const parsed = status?.status === 200 ? parseJson(status.text) : null
    const windows = summaryWindows.length > 0 ? summaryWindows : decodeAntigravityStatus(parsed)
    // Without the status there is no account; without the summary the windows go by other names. A server
    // that has no summary at all says so (404, or 501 for an unknown method) and always answers this way.
    const partial = parsed === null || !summary || (summary.status >= 500 && summary.status !== 501)
    if (windows.length > 0) return { windows, planLabel: planFromStatus(parsed), ...accountFromStatus(parsed), partial }
    // Plain HTTP sent to a TLS port logs a handshake error in agy's own terminal.
    if (summary || status) return null
  }
  return null
}

function parseJson(text: string): unknown {
  try { return JSON.parse(text) } catch { return null }
}

function cliWindows(rows: unknown): QuotaWindow[] {
  return (Array.isArray(rows) ? rows : []).flatMap(row => {
    const percent = fraction(row?.usedPct)
    return typeof row?.label === 'string' && percent !== null ? [{ label: row.label, percent, resetsAt: resetTimeOf(row.resetsAt) }] : []
  })
}

// The command's own reasons are worded for a terminal ("run this command again").
const NO_LIMITS = 'Antigravity gave no limits this time. Refresh in a few minutes to try again.'

/// Only a sign-in or start step reads as disconnected. Any other failure takes the place of limits read before;
/// no answer from `codeburn quota` itself says nothing, so it is unknown.
async function readThroughCli(deps: AntigravityDeps): Promise<QuotaProvider> {
  let row: any
  try {
    const report = await deps.askCli() as { providers?: unknown } | null
    row = Array.isArray(report?.providers) ? report.providers.find(entry => entry?.id === 'antigravity') : undefined
  } catch (error) {
    // The kind alone: the message can carry whatever the command printed.
    console.warn(`Antigravity quota unavailable: codeburn quota failed (${error instanceof CliError ? error.kind : 'unknown'})`)
    return empty('transientFailure')
  }
  const windows = cliWindows(row?.windows)
  if (row?.available === true && windows.length > 0) {
    return {
      provider: 'antigravity', connection: 'connected', primary: windows[0]!, details: windows,
      planLabel: typeof row.plan === 'string' ? row.plan : null,
      footerLines: row.source === 'cli' ? ['Source: Antigravity CLI'] : [],
    }
  }
  if (row?.state === 'noLogin') return { ...empty('disconnected'), connectable: true }
  if (row?.state === 'appNotRunning') return empty('disconnected')
  return row?.available === false ? { ...empty('terminalFailure'), footerLines: [NO_LIMITS] } : empty('transientFailure')
}

type AntigravityAnswer = { quota: QuotaProvider; account?: string; accountName?: string; partial?: boolean }

export async function fetchAntigravityQuota(deps: Partial<AntigravityDeps> = {}): Promise<AntigravityAnswer> {
  const resolved = { ...defaults, ...deps }
  const local = await readLocalServer(resolved)
  if (local.quota.connection === 'connected' || !resolved.hasAgy()) return local
  // It names no account and can be minutes old, so it is shown but not kept.
  return { quota: await readThroughCli(resolved), partial: true }
}

async function readLocalServer(resolved: AntigravityDeps): Promise<AntigravityAnswer> {
  try {
    const candidates = await discoverCandidates(resolved)
    if (candidates.length === 0) return { quota: empty('disconnected') }
    for (const candidate of candidates) {
      const ports = await listeningPorts(resolved, candidate.pid)
      if (candidate.extPort !== undefined && !ports.includes(candidate.extPort)) ports.push(candidate.extPort)
      for (const port of ports) {
        const found = await probePort(resolved, port, candidate.csrf)
        if (found) {
          const windows = [...found.windows].sort((a, b) => b.percent - a.percent)
          return {
            quota: {
              provider: 'antigravity', connection: 'connected',
              primary: windows[0] ?? null,
              details: windows,
              planLabel: found.planLabel,
              footerLines: [],
            },
            account: found.account,
            accountName: found.accountName,
            partial: found.partial,
          }
        }
      }
    }
    return { quota: empty('disconnected') }
  } catch (error) {
    console.warn(`Antigravity quota unavailable: ${sanitizeError(error)}`)
    return { quota: empty('transientFailure') }
  }
}
