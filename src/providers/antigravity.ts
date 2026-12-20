import { createReadStream, existsSync, readdirSync, readFileSync } from 'fs'
import { readdir, readFile, mkdir, stat, open, rename, unlink } from 'fs/promises'
import { createInterface } from 'readline'
import { execFile } from 'child_process'
import { randomBytes } from 'crypto'
import { basename, dirname, join, posix, resolve, win32 } from 'path'
import { homedir } from 'os'
import { fileURLToPath } from 'url'
import https from 'https'

import { extractBashCommands, printedIds, resultCommitIds, runsGitCommit } from '../bash-utils.js'
import { getCodeburnCacheDir, readExistingTextFile } from '../cache-dir.js'
import { flatString } from '../content-utils.js'
import { callsView, continues, rescueEntries } from '../history-rescue.js'
import { calculateCost, ownValue } from '../models.js'
import { daemonHub } from '../quota/antigravity.js'
import type { CachedCall, CachedFile } from '../session-cache.js'
import { isSqliteAvailable, isSqliteBusyError, openDatabase } from '../sqlite.js'
import type { ProbeRoot, Provider, SessionSource, SessionParser, ParsedProviderCall } from './types.js'
import { BASH_COMMAND_CAP, FILE_PATH_CAP, type CallFailure, type SessionLineage, type ToolCall, type ToolStep } from '../types.js'

type AntigravityConversationRoot = {
  dir: string
  project: string
  extensions: readonly string[]
}

// Orca launches `agy acp` with its own --gemini-dir and --app-data-dir, so its
// sessions sit outside ~/.gemini. Same layout as the default roots.
function orcaConversationRoots(home: string): AntigravityConversationRoot[] {
  if (process.platform !== 'darwin' && process.platform !== 'win32') return []
  const orca = process.platform === 'win32'
    ? join(process.env['APPDATA'] || join(home, 'AppData', 'Roaming'), 'orca')
    : join(home, 'Library', 'Application Support', 'orca')
  const dirs = [join(orca, 'antigravity-chat', 'antigravity-acp')]
  try {
    for (const hash of readdirSync(join(orca, 'agy-sessions'))) dirs.push(join(orca, 'agy-sessions', hash))
  } catch {}
  return dirs.flatMap(dir => [
    { dir: join(dir, 'conversations'), project: 'antigravity-cli', extensions: ['.pb', '.db'] },
    { dir: join(dir, 'implicit'), project: 'antigravity-cli', extensions: ['.pb'] },
  ])
}

// Computed on each call rather than frozen at module load so discovery honors
// the current home directory (env overrides in tests, and any runtime change).
function conversationRoots(): readonly AntigravityConversationRoot[] {
  const home = homedir()
  return [
    ...orcaConversationRoots(home),
    {
      dir: join(home, '.gemini', 'antigravity', 'conversations'),
      project: 'antigravity',
      extensions: ['.pb', '.db'],
    },
    {
      dir: join(home, '.gemini', 'antigravity-cli', 'conversations'),
      project: 'antigravity-cli',
      extensions: ['.pb', '.db'],
    },
    {
      dir: join(home, '.gemini', 'antigravity-cli', 'implicit'),
      project: 'antigravity-cli',
      extensions: ['.pb'],
    },
    {
      dir: join(home, '.gemini', 'antigravity-ide', 'conversations'),
      project: 'antigravity-ide',
      extensions: ['.pb', '.db'],
    },
    {
      dir: join(home, '.gemini', 'antigravity-ide', 'implicit'),
      project: 'antigravity-ide',
      extensions: ['.pb'],
    },
    {
      dir: join(home, '.gemini', 'antigravity-acp', 'conversations'),
      project: 'antigravity-acp',
      extensions: ['.db'],
    },
  ]
}
const CACHE_VERSION = 18
export const STATUSLINE_KEY_PREFIX = 'antigravity-statusline:'

export const ANTIGRAVITY_CACHE_VERSION = CACHE_VERSION
export const ANTIGRAVITY_LEGACY_CACHE_FILE = 'antigravity-results.json'
export function antigravityCacheFileName(version = CACHE_VERSION): string {
  return `antigravity-results.v${version}.json`
}

const RPC_TIMEOUT_MS = 5000
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024

export type ServerInfo = {
  port: number
  csrfToken: string
}

type ServerCandidate = ServerInfo & {
  appDataDir?: 'antigravity' | 'antigravity-cli' | 'antigravity-ide'
}

type ModelMap = Record<string, string>

type UsageEntry = {
  model: string
  inputTokens: string
  outputTokens: string
  thinkingOutputTokens?: string
  responseOutputTokens?: string
  cacheReadTokens?: string
  cacheWriteTokens?: string
  apiProvider: string
  responseId?: string
}

export type GeneratorMetadata = {
  stepIndices?: number[]
  chatModel?: {
    model: string
    usage: UsageEntry
    chatStartMetadata?: {
      createdAt?: string
    }
  }
}

type ModelMapResponse = {
  models?: Record<string, { model?: string; displayName?: string }>
  response?: {
    models?: Record<string, { model?: string; displayName?: string }>
  }
}

type GeneratorMetadataResponse = {
  generatorMetadata?: GeneratorMetadata[]
  response?: {
    generatorMetadata?: GeneratorMetadata[]
  }
}

type StatusLineCurrentUsage = {
  input_tokens?: number
  output_tokens?: number
  cache_creation_input_tokens?: number
  cache_read_input_tokens?: number
}

type StatusLinePayload = {
  conversation_id?: string
  session_id?: string
  model?: string | {
    id?: string
    display_name?: string
  }
  context_window?: {
    current_usage?: StatusLineCurrentUsage | null
  }
}

type StatusLineEvent = {
  at: string
  conversationId: string
  sessionId?: string
  model: string
  usage: {
    inputTokens: number
    outputTokens: number
    cacheCreationInputTokens: number
    cacheReadInputTokens: number
  }
}

type CachedCascade = {
  mtimeMs: number
  sizeBytes: number
  calls: ParsedProviderCall[]
}

type AntigravityCache = {
  version: number
  cascades: Record<string, CachedCascade>
}

type ProtoField = {
  number: number
  wireType: number
  value?: bigint
  bytes?: Uint8Array
}

type ProtoVarint = {
  value: bigint
  offset: number
}

type AntigravityGenMetadataRow = {
  idx: number
  data: Uint8Array | string
}

type AntigravityStepRow = {
  idx: number
  metadata: Uint8Array | string | null
  status?: number | null
  step_type?: number | null
}

const CHECKPOINT_STEP_TYPE = 23

// executor_metadata: one run of the agent, #9 its execution id, #3 its last step, #1 why it ended.
type AntigravityRun = { exec?: string; last: number; reason: number }
const USER_INPUT_STEP_TYPE = 14
const PLANNER_RESPONSE_STEP_TYPE = 15
const ERROR_MESSAGE_STEP_TYPE = 17
const USER_CANCELED_REASON = 2
const CLIENT_CANCELED_STOP = 16

type TurnTools = {
  tools: string[]
  bashCommands: string[]
  skills?: string[]
  subagentTypes?: string[]
  toolSequence?: ToolCall[][]
  toolErrors?: number
  interrupted?: boolean
  locAdded?: number
  locRemoved?: number
  toolSteps?: ToolStep[]
  // The last tool step ended (status done or error) or recorded an exit code.
  lastToolDone?: boolean
}

// Server discovery and model maps are memoized for the process lifetime, which
// in the resident `serve` daemon means a single transient miss (or an
// Antigravity restart onto a new port/CSRF) would otherwise disable RPC
// enrichment forever. Re-probe on a TTL: a good result is trusted for a while,
// a null/empty (failed) one is retried soon.
const DETECT_SUCCESS_TTL_MS = 60_000
const DETECT_FAILURE_TTL_MS = 5_000
type Cached<T> = { value: T; at: number }
const cachedServers = new Map<string, Cached<ServerInfo | null>>()
const cachedModelMaps = new Map<string, Cached<ModelMap>>()
type AntigravityCacheState = { cache: AntigravityCache; dirty: boolean }
const cacheStates = new Map<string, AntigravityCacheState>()
const previousVersionCascades = new Map<string, Record<string, CachedCascade>>()

// Dropped by the resident RSS guard. A dirty state holds cascades not yet on
// disk, so it stays resident until its own flush publishes it. The server and
// model-map memos carry no unflushed data, so drop them wholesale — the next
// call re-probes.
export function clearAntigravityCacheStates(): void {
  cachedServers.clear()
  cachedModelMaps.clear()
  previousVersionCascades.clear()
  resetAntigravitySideData()
  for (const [dir, state] of cacheStates) {
    if (!state.dirty) cacheStates.delete(dir)
  }
}

let httpsAgent: https.Agent | undefined
const protoTextDecoder = new TextDecoder('utf-8', { fatal: false })

const SERVER_PORT_FLAGS = ['https_server_port', 'extension_server_port', 'https-server-port', 'extension-server-port']
const CSRF_TOKEN_FLAGS = ['csrf_token', 'extension_server_csrf_token', 'csrf-token', 'extension-server-csrf-token']
const APP_DATA_DIR_FLAGS = ['app_data_dir', 'app-data-dir']

function getAgent(): https.Agent {
  if (!httpsAgent) httpsAgent = new https.Agent({ rejectUnauthorized: false })
  return httpsAgent
}

function currentCacheDir(): string {
  return resolve(getCodeburnCacheDir())
}

function getCachePath(cacheDir: string): string {
  return join(cacheDir, antigravityCacheFileName())
}

function getLegacyCachePath(cacheDir: string): string {
  return join(cacheDir, ANTIGRAVITY_LEGACY_CACHE_FILE)
}

function isCurrentCache(cache: AntigravityCache): boolean {
  return cache.version === CACHE_VERSION && !!cache.cascades && typeof cache.cascades === 'object'
}

export function getAntigravityStatusLineEventsPath(): string {
  return join(getCodeburnCacheDir(), 'antigravity-statusline.jsonl')
}

function execFileText(command: string, args: string[], timeout = 3000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { encoding: 'utf-8', timeout, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      if (err) reject(err)
      else resolve(stdout)
    })
  })
}

function getFlagValue(line: string, names: string[]): string | null {
  for (const name of names) {
    const match = line.match(new RegExp(`--${name}(?:=|\\s+)(?:"([^"]+)"|'([^']+)'|([^\\s]+))`, 'i'))
    const value = match?.[1] ?? match?.[2] ?? match?.[3]
    if (value && !value.startsWith('--')) return value
  }
  return null
}

function isLikelyCsrfToken(value: string): boolean {
  return value.length >= 16 && /^[A-Za-z0-9._~:/+=-]+$/.test(value)
}

function normalizeAppDataDir(value: string | null): 'antigravity' | 'antigravity-cli' | 'antigravity-ide' | undefined {
  if (!value) return undefined
  const normalized = value.replace(/\\/g, '/').toLowerCase()
  if (normalized.includes('antigravity-ide')) return 'antigravity-ide'
  if (normalized.includes('antigravity-cli')) return 'antigravity-cli'
  if (normalized.includes('antigravity')) return 'antigravity'
  return undefined
}

export function extractAntigravityAppDataDirFromLine(line: string): 'antigravity' | 'antigravity-cli' | 'antigravity-ide' | undefined {
  return normalizeAppDataDir(getFlagValue(line, APP_DATA_DIR_FLAGS))
}

function parseAntigravityServerCandidateFromLine(line: string, daemonDir?: string): ServerCandidate | null {
  const lower = line.toLowerCase()
  if (!lower.includes('language_server') || !lower.includes('antigravity')) return null

  const appDataDir = extractAntigravityAppDataDirFromLine(line)
  const flagToken = getFlagValue(line, CSRF_TOKEN_FLAGS)
  const pid = line.match(/^\s*(\d+)\s/)?.[1]
  const hub = !flagToken && pid && appDataDir === 'antigravity' ? daemonHub(pid, daemonDir) : undefined
  const rawPort = hub ? String(hub.httpsPort) : getFlagValue(line, SERVER_PORT_FLAGS)
  const csrfToken = flagToken ?? hub?.csrfToken
  if (!rawPort || !csrfToken) return null
  if (!isLikelyCsrfToken(csrfToken)) return null

  const port = Number(rawPort)
  if (!Number.isInteger(port) || port < 0 || port > 65535) return null

  return {
    port,
    csrfToken,
    appDataDir,
  }
}

export function parseAntigravityServerInfoFromLine(line: string, daemonDir?: string): ServerInfo | { port: 0; csrfToken: string } | null {
  const candidate = parseAntigravityServerCandidateFromLine(line, daemonDir)
  return candidate ? { port: candidate.port, csrfToken: candidate.csrfToken } : null
}

export function parseAntigravityServerInfo(lines: string[]): ServerInfo | null {
  for (const line of lines) {
    const server = parseAntigravityServerInfoFromLine(line)
    if (server) return server
  }
  return null
}

function parseAntigravityServerCandidates(lines: string[]): ServerCandidate[] {
  return lines
    .map(line => parseAntigravityServerCandidateFromLine(line))
    .filter((server): server is ServerCandidate => server !== null)
}

// Antigravity's own model-map config sometimes hasn't caught up with a new
// model yet, so both the config key and displayName can still be the raw
// placeholder id (e.g. "MODEL_PLACEHOLDER_M26"). Falling through to that
// value as the "canonical" model would leak an internal placeholder as a
// model name; 'unknown' is what this file already uses when no model can be
// resolved at all (see antigravitySqliteModel).
const MODEL_PLACEHOLDER_PATTERN = /^MODEL_PLACEHOLDER_/

export function dropPlaceholderModelId(model: string | undefined): string {
  if (!model) return 'unknown'
  return MODEL_PLACEHOLDER_PATTERN.test(model) ? 'unknown' : model
}

function getCanonicalModelId(key: string, displayName?: string): string {
  if (displayName) {
    const lower = displayName.toLowerCase()
    if (lower.includes('3.5 flash')) {
      if (lower.includes('high')) return 'gemini-3.5-flash-high'
      if (lower.includes('medium')) return 'gemini-3.5-flash-medium'
      if (lower.includes('low')) return 'gemini-3.5-flash-low'
      return 'gemini-3.5-flash'
    }
    if (lower.includes('3.1 pro')) {
      if (lower.includes('high')) return 'gemini-3.1-pro-high'
      if (lower.includes('low')) return 'gemini-3.1-pro-low'
      return 'gemini-3.1-pro'
    }
    if (lower.includes('3.1 flash')) {
      if (lower.includes('image')) return 'gemini-3.1-flash-image'
      if (lower.includes('lite')) return 'gemini-3.1-flash-lite'
      return 'gemini-3.1-flash'
    }
    if (lower.includes('3 flash')) {
      return 'gemini-3-flash'
    }
    if (lower.includes('3 pro')) {
      return 'gemini-3-pro'
    }
  }
  return dropPlaceholderModelId(key)
}

export function extractAntigravityModelMap(resp: unknown): ModelMap {
  if (!resp || typeof resp !== 'object') return {}
  const data = resp as ModelMapResponse
  const models = data.response?.models ?? data.models
  const map = new Map<string, string>()
  if (!models) return {}
  for (const [key, info] of Object.entries(models)) {
    if (info && typeof info === 'object' && typeof info.model === 'string') {
      const canonicalKey = getCanonicalModelId(key, info.displayName)
      map.set(info.model, canonicalKey)
    }
  }
  return Object.fromEntries(map)
}

export function extractAntigravityGeneratorMetadata(resp: unknown): GeneratorMetadata[] {
  if (!resp || typeof resp !== 'object') return []
  const data = resp as GeneratorMetadataResponse
  const metadata = data.response?.generatorMetadata ?? data.generatorMetadata
  return Array.isArray(metadata) ? metadata : []
}

async function loadCache(cacheDir: string): Promise<AntigravityCacheState> {
  const inMemory = cacheStates.get(cacheDir)
  if (inMemory) return inMemory
  const versioned = await readExistingTextFile(getCachePath(cacheDir))
  if (versioned.status === 'ok') {
    try {
      const cache = JSON.parse(versioned.text) as AntigravityCache
      if (isCurrentCache(cache)) {
        const state = { cache, dirty: false }
        cacheStates.set(cacheDir, state)
        return state
      }
    } catch { /* present but invalid */ }
    const invalid: AntigravityCacheState = {
      cache: { version: CACHE_VERSION, cascades: {} },
      dirty: false,
    }
    cacheStates.set(cacheDir, invalid)
    return invalid
  }
  if (versioned.status === 'unreadable') {
    const invalid: AntigravityCacheState = {
      cache: { version: CACHE_VERSION, cascades: {} },
      dirty: false,
    }
    cacheStates.set(cacheDir, invalid)
    return invalid
  }
  // Versioned file is absent (ENOENT). Adopt the unsuffixed file only when its
  // version matches — old binaries still own that path; we never write or delete it.
  try {
    const raw = await readFile(getLegacyCachePath(cacheDir), 'utf-8')
    const cache = JSON.parse(raw) as AntigravityCache
    if (isCurrentCache(cache)) {
      const state = { cache, dirty: false }
      cacheStates.set(cacheDir, state)
      return state
    }
  } catch { /* no legacy cache or invalid */ }
  const state: AntigravityCacheState = {
    cache: { version: CACHE_VERSION, cascades: {} },
    dirty: false,
  }
  cacheStates.set(cacheDir, state)
  return state
}

const VERSIONED_CACHE_FILE = /^antigravity-results\.v(\d+)\.json$/

// Each conversation from the newest older versioned file that parses and
// holds it, so a user who skipped a release that bumped the version still finds
// the entries. The unsuffixed file belongs to old binaries and is never carried from.
async function newestOlderCascades(cacheDir: string): Promise<Record<string, CachedCascade>> {
  const versions = (await readdir(cacheDir).catch(() => [] as string[]))
    .map(name => Number(VERSIONED_CACHE_FILE.exec(name)?.[1]))
    .filter(version => version < CACHE_VERSION)
    .sort((a, b) => a - b)
  const cascades: Record<string, CachedCascade> = Object.create(null)
  for (const version of versions) {
    try {
      const cache = JSON.parse(await readFile(join(cacheDir, antigravityCacheFileName(version)), 'utf-8')) as AntigravityCache
      if (cache.version === version && cache.cascades && typeof cache.cascades === 'object') Object.assign(cascades, cache.cascades)
    } catch { /* damaged: the other files still count */ }
  }
  return cascades
}

const finiteOrZero = (value: unknown): number => typeof value === 'number' && Number.isFinite(value) ? value : 0

// Only what the RPC path writes for a .pb call. Anything else an older format
// held (tool calls, command text, branches) stays behind.
function carriedCall(call: Partial<ParsedProviderCall>, cascadeId: string): ParsedProviderCall | null {
  if (typeof call?.deduplicationKey !== 'string') return null
  return {
    provider: 'antigravity',
    model: typeof call.model === 'string' ? call.model : 'unknown',
    inputTokens: finiteOrZero(call.inputTokens),
    outputTokens: finiteOrZero(call.outputTokens),
    cacheCreationInputTokens: finiteOrZero(call.cacheCreationInputTokens),
    cacheReadInputTokens: finiteOrZero(call.cacheReadInputTokens),
    cachedInputTokens: finiteOrZero(call.cachedInputTokens),
    reasoningTokens: finiteOrZero(call.reasoningTokens),
    webSearchRequests: finiteOrZero(call.webSearchRequests),
    costUSD: finiteOrZero(call.costUSD),
    ...(call.costIsEstimated === true ? { costIsEstimated: true } : {}),
    tools: [],
    bashCommands: [],
    timestamp: typeof call.timestamp === 'string' ? call.timestamp : '',
    speed: call.speed === 'fast' || call.speed === 'flex' || call.speed === 'ultrafast' ? call.speed : 'standard',
    deduplicationKey: call.deduplicationKey,
    userMessage: typeof call.userMessage === 'string' ? call.userMessage.slice(0, MAX_USER_TEXT_LENGTH) : '',
    sessionId: typeof call.sessionId === 'string' ? call.sessionId : cascadeId,
    ...(typeof call.project === 'string' ? { project: call.project } : {}),
    ...(typeof call.projectPath === 'string' ? { projectPath: call.projectPath } : {}),
  }
}

// A cache-version bump drops every .pb cascade, and .pb files are readable
// only through the RPC, so with Antigravity closed they would vanish until it
// is next opened. Serve an older version's entry meanwhile; mtimeMs -1
// makes the next run with the server up re-fetch it.
async function adoptPreviousVersionCascade(cacheDir: string, state: AntigravityCacheState, cascadeId: string): Promise<CachedCascade | undefined> {
  let cascades = previousVersionCascades.get(cacheDir)
  if (!cascades) {
    cascades = await newestOlderCascades(cacheDir)
    previousVersionCascades.set(cacheDir, cascades)
  }
  const previous = cascades[cascadeId]
  const calls = Array.isArray(previous?.calls)
    ? previous.calls.flatMap(call => carriedCall(call, cascadeId) ?? [])
    : []
  if (calls.length === 0) return undefined
  const adopted = { mtimeMs: -1, sizeBytes: finiteOrZero(previous!.sizeBytes), calls }
  state.cache.cascades[cascadeId] = adopted
  state.dirty = true
  return adopted
}

function rescueCascades(cacheDir: string, cascades: Array<[string, CachedCascade]>, reason: string): Promise<void> {
  return rescueEntries(cacheDir, cascades.map(([id, cascade]) => ({ tool: 'antigravity', family: 'antigravity-results', version: CACHE_VERSION, path: id, reason, read: () => JSON.stringify(cascade) })))
}

// A re-read that does not carry on from the cached conversation.
async function keepReplacedCascade(cacheDir: string, id: string, cached: CachedCascade | undefined, calls: ParsedProviderCall[]): Promise<void> {
  if (cached && !continues('antigravity', callsView(cached.calls), callsView(calls))) await rescueCascades(cacheDir, [[id, cached]], 'source-replaced')
}

async function flushCache(liveCascadeIds?: Set<string>, cacheDir = currentCacheDir()): Promise<void> {
  const state = cacheStates.get(cacheDir)
  if (!state) return
  const memCache = state.cache
  // If the caller supplied liveCascadeIds, we must run the eviction step
  // even when no cascade was added or updated this run; otherwise deleted
  // .pb files would persist in the cache forever once it stops getting
  // dirty writes. Mark the cache dirty when an eviction happens so the
  // file write below proceeds.
  if (liveCascadeIds) {
    const gone = Object.keys(memCache.cascades).filter(id => !liveCascadeIds.has(id))
    await rescueCascades(cacheDir, gone.map(id => [id, memCache.cascades[id]!]), 'conversation-gone')
    for (const id of gone) {
      delete memCache.cascades[id]
      state.dirty = true
    }
  }
  if (!state.dirty) return
  try {
    await mkdir(cacheDir, { recursive: true })
    const finalPath = getCachePath(cacheDir)
    const tempPath = `${finalPath}.${randomBytes(8).toString('hex')}.tmp`
    const handle = await open(tempPath, 'w', 0o600)
    try {
      await handle.writeFile(JSON.stringify(memCache), { encoding: 'utf-8' })
      await handle.sync()
    } finally {
      await handle.close()
    }
    try {
      await rename(tempPath, finalPath)
    } catch {
      try { await unlink(tempPath) } catch { /* cleanup */ }
    }
    state.dirty = false
  } catch { /* best-effort */ }
}

async function readProcessCommandLines(): Promise<string[]> {
  if (process.platform === 'win32') {
    const script = [
      "$ErrorActionPreference = 'SilentlyContinue'",
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine -like '*language_server*' -and $_.CommandLine -like '*antigravity*' } | ForEach-Object { \"$($_.ProcessId) $($_.CommandLine)\" }",
    ].join('; ')
    const output = await execFileText('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], 5000)
    return output.split(/\r?\n/)
  }

  const output = await execFileText('ps', ['-ww', '-eo', 'pid=,args='])
  return output.split('\n')
}

async function resolveEphemeralPort(csrfToken: string, appDataDir?: 'antigravity' | 'antigravity-cli' | 'antigravity-ide'): Promise<ServerInfo | null> {
  if (process.platform === 'win32') {
    try {
      const script = [
        "$ErrorActionPreference = 'SilentlyContinue'",
        '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
        "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine -like '*language_server*' -and $_.CommandLine -like '*antigravity*' } | ForEach-Object { @{ PID = $_.ProcessId; Cmd = $_.CommandLine } | ConvertTo-Json -Compress }"
      ].join('; ')
      const output = await execFileText('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], 5000)
      
      let targetPid = 0
      for (const line of output.split(/\r?\n/)) {
        if (!line.trim()) continue
        try {
          const proc = JSON.parse(line) as { PID: number; Cmd: string }
          const candidate = parseAntigravityServerCandidateFromLine(proc.Cmd)
          if (candidate && candidate.csrfToken === csrfToken) {
            if (!appDataDir || !candidate.appDataDir || candidate.appDataDir === appDataDir) {
              targetPid = proc.PID
              break
            }
          }
        } catch { /* skip invalid parse */ }
      }
      
      if (targetPid === 0) return null
      
      const portScript = `Get-NetTCPConnection -State Listen -OwningProcess ${targetPid} | Select-Object -ExpandProperty LocalPort`
      const portOutput = await execFileText('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', portScript], 5000)
      const ports = portOutput.split(/\r?\n/)
        .map(p => Number(p.trim()))
        .filter(p => Number.isInteger(p) && p > 0)
      
      for (const port of ports) {
        try {
          await new Promise((resolve, reject) => {
            const req = https.request({
              hostname: '127.0.0.1',
              port: port,
              path: '/exa.language_server_pb.LanguageServerService/GetAvailableModels',
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'Connect-Protocol-Version': '1',
                'X-Codeium-Csrf-Token': csrfToken,
                'Content-Length': 2,
              },
              agent: getAgent(),
              timeout: 1000,
            }, (res) => {
              if (res.statusCode === 200) resolve(true)
              else reject(new Error())
            })
            req.on('error', reject)
            req.write('{}')
            req.end()
          })
          return { port, csrfToken }
        } catch { /* try next port */ }
      }
    } catch { /* best-effort */ }
    return null
  }

  try {
    const processOutput = await execFileText('ps', ['-ww', '-eo', 'pid=,args='])
    let pid = ''
    for (const line of processOutput.split('\n')) {
      const match = line.trim().match(/^(\d+)\s+(.+)$/)
      if (!match) continue
      const candidate = parseAntigravityServerCandidateFromLine(match[2]!)
      if (!candidate) continue
      if (candidate.csrfToken !== csrfToken) continue
      if (appDataDir && candidate.appDataDir && candidate.appDataDir !== appDataDir) continue
      pid = match[1]!
      break
    }
    if (!pid) return null
    const lsofOutput = await execFileText('lsof', ['-a', '-i', '-P', '-n', '-p', pid])
    for (const line of lsofOutput.split('\n')) {
      if (!line.includes('LISTEN')) continue
      const match = line.match(/:(\d+)\s+\(LISTEN\)/)
      if (match) {
        const port = Number(match[1])
        if (port > 0) return { port, csrfToken }
      }
    }
  } catch { /* best-effort */ }
  return null
}

export function antigravityAppDataDirFromSourcePath(path: string): 'antigravity' | 'antigravity-cli' | 'antigravity-ide' {
  const lower = path.replace(/\\/g, '/').toLowerCase()
  if (lower.includes('/.gemini/antigravity-ide/')) return 'antigravity-ide'
  if (lower.includes('/.gemini/antigravity-cli/')) return 'antigravity-cli'
  return 'antigravity'
}

function cachedValueIsFresh<T>(cached: Cached<T> | undefined, failed: (value: T) => boolean): boolean {
  if (!cached) return false
  const ttl = failed(cached.value) ? DETECT_FAILURE_TTL_MS : DETECT_SUCCESS_TTL_MS
  return Date.now() - cached.at < ttl
}

async function detectServer(appDataDir: 'antigravity' | 'antigravity-cli' | 'antigravity-ide' = 'antigravity'): Promise<ServerInfo | null> {
  const cached = cachedServers.get(appDataDir)
  if (cachedValueIsFresh(cached, value => value === null)) return cached!.value
  let resolved: ServerInfo | null = null
  try {
    const candidates = parseAntigravityServerCandidates(await readProcessCommandLines())
    const info = candidates.find(candidate => candidate.appDataDir === appDataDir)
      ?? (appDataDir === 'antigravity' ? candidates.find(candidate => candidate.appDataDir === undefined) : undefined)
      ?? null
    if (info && info.port > 0 && appDataDir !== 'antigravity-ide') {
      resolved = { port: info.port, csrfToken: info.csrfToken }
    } else if (info) {
      resolved = await resolveEphemeralPort(info.csrfToken, appDataDir)
    }
  } catch { /* process discovery failed or timed out */ }
  cachedServers.set(appDataDir, { value: resolved, at: Date.now() })
  return resolved
}

async function rpc(server: ServerInfo, method: string, body: Record<string, unknown> = {}): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body)
    const req = https.request({
      hostname: '127.0.0.1',
      port: server.port,
      path: `/exa.language_server_pb.LanguageServerService/${method}`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'X-Codeium-Csrf-Token': server.csrfToken,
        'Content-Length': Buffer.byteLength(data),
      },
      agent: getAgent(),
      timeout: RPC_TIMEOUT_MS,
    }, (res) => {
      const chunks: Buffer[] = []
      let totalBytes = 0
      res.on('data', (chunk: Buffer) => {
        totalBytes += chunk.length
        if (totalBytes > MAX_RESPONSE_BYTES) {
          res.destroy()
          reject(new Error(`RPC ${method}: response too large`))
          return
        }
        chunks.push(chunk)
      })
      res.on('end', () => {
        if (res.statusCode !== 200) {
          reject(new Error(`RPC ${method}: HTTP ${res.statusCode}`))
          return
        }
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf-8')))
        } catch {
          reject(new Error(`RPC ${method}: invalid JSON`))
        }
      })
      res.on('error', reject)
    })
    req.on('error', reject)
    req.on('timeout', () => { req.destroy(); reject(new Error(`RPC ${method}: timeout`)) })
    req.write(data)
    req.end()
  })
}

async function getModelMap(server: ServerInfo): Promise<ModelMap> {
  const cacheKey = `${server.port}:${server.csrfToken}`
  const cached = cachedModelMaps.get(cacheKey)
  if (cachedValueIsFresh(cached, value => Object.keys(value).length === 0)) return cached!.value
  try {
    const modelMap = extractAntigravityModelMap(await rpc(server, 'GetAvailableModels'))
    cachedModelMaps.set(cacheKey, { value: modelMap, at: Date.now() })
    return modelMap
  } catch { /* best-effort */ }
  cachedModelMaps.set(cacheKey, { value: {}, at: Date.now() })
  return {}
}

// Strip Antigravity-specific suffixes so the pricing DB can match
const PRICING_ALIASES: Record<string, string> = {
  'gemini-pro': 'gemini-3.1-pro',
  'gemini-3-flash-a': 'gemini-3-flash-preview',
  'gemini-3-flash-d': 'gemini-3-flash-preview',
}

export function normalizePricingModel(model: string | undefined): string {
  if (!model) return 'unknown'
  const stripped = model.replace(/-(high|medium|low|agent)$/, '')
  return ownValue(PRICING_ALIASES, stripped) ?? stripped
}

function readProtoVarint(data: Uint8Array, startOffset: number): ProtoVarint | null {
  let value = 0n
  let shift = 0n
  let offset = startOffset

  while (offset < data.length) {
    const byte = BigInt(data[offset]!)
    offset += 1
    value |= (byte & 0x7fn) << shift
    if ((byte & 0x80n) === 0n) return { value, offset }
    shift += 7n
    if (shift > 70n) return null
  }

  return null
}

function parseProtoFields(data: Uint8Array): ProtoField[] {
  const fields: ProtoField[] = []
  let offset = 0

  while (offset < data.length) {
    const key = readProtoVarint(data, offset)
    if (!key) break
    offset = key.offset

    const fieldNumber = Number(key.value >> 3n)
    const wireType = Number(key.value & 0x7n)
    if (!Number.isSafeInteger(fieldNumber) || fieldNumber <= 0) break

    if (wireType === 0) {
      const value = readProtoVarint(data, offset)
      if (!value) break
      fields.push({ number: fieldNumber, wireType, value: value.value })
      offset = value.offset
      continue
    }

    if (wireType === 1) {
      if (offset + 8 > data.length) break
      fields.push({ number: fieldNumber, wireType, bytes: data.subarray(offset, offset + 8) })
      offset += 8
      continue
    }

    if (wireType === 2) {
      const length = readProtoVarint(data, offset)
      if (!length) break
      offset = length.offset
      const byteLength = Number(length.value)
      if (!Number.isSafeInteger(byteLength) || byteLength < 0 || offset + byteLength > data.length) break
      fields.push({ number: fieldNumber, wireType, bytes: data.subarray(offset, offset + byteLength) })
      offset += byteLength
      continue
    }

    if (wireType === 5) {
      if (offset + 4 > data.length) break
      fields.push({ number: fieldNumber, wireType, bytes: data.subarray(offset, offset + 4) })
      offset += 4
      continue
    }

    break
  }

  return fields
}

function firstProtoField(fields: readonly ProtoField[], fieldNumber: number): ProtoField | undefined {
  return fields.find(field => field.number === fieldNumber)
}

function protoFieldText(field: ProtoField | undefined): string | undefined {
  if (!field?.bytes || field.bytes.length === 0) return undefined
  const text = protoTextDecoder.decode(field.bytes)
  if (!text || /[\u0000-\u0008\u000E-\u001F\u007F\uFFFD]/.test(text)) return undefined
  return text
}

function protoFieldPositiveInteger(field: ProtoField | undefined): number {
  if (field?.value === undefined) return 0
  const value = Number(field.value)
  return Number.isSafeInteger(value) && value > 0 ? value : 0
}

function protoFieldBytes(field: ProtoField | undefined): Uint8Array | undefined {
  return field?.bytes
}

function isAntigravityResponseId(value: string): boolean {
  return /^[^\s]+$/.test(value)
}

function antigravitySqliteResponseId(usageFields: readonly ProtoField[], fallback: string): string {
  const responseId = protoFieldText(firstProtoField(usageFields, 11))
  return responseId && isAntigravityResponseId(responseId) ? responseId : fallback
}

function genMetadataDataBytes(value: Uint8Array | string): Uint8Array {
  return typeof value === 'string'
    ? new TextEncoder().encode(value)
    : value
}

function antigravitySqliteMetadataAttributes(chatFields: readonly ProtoField[]): Map<string, string> {
  const attributes = new Map<string, string>()
  for (const field of chatFields) {
    if (field.number !== 20) continue
    const pairFields = parseProtoFields(protoFieldBytes(field) ?? new Uint8Array())
    const key = protoFieldText(firstProtoField(pairFields, 1))
    const value = protoFieldText(firstProtoField(pairFields, 2))
    if (key && value) attributes.set(key, value)
  }
  return attributes
}

// The standalone app (2.19) writes only the placeholder enum and a generic
// "gemini-pro-default" into gen_metadata, no display name. These are the ids
// its own GetAvailableModels catalog resolved those placeholders to on 6 Oct
// 2026 (the same ids the RPC path derives). A later app build can repoint a
// placeholder, so calls resolved here are flagged as estimated.
const PLACEHOLDER_MODELS: Record<string, string> = {
  MODEL_PLACEHOLDER_M16: 'gemini-3.1-pro-high',
  MODEL_PLACEHOLDER_M37: 'gemini-3.1-pro-high',
  MODEL_PLACEHOLDER_M36: 'gemini-3.1-pro-low',
  MODEL_PLACEHOLDER_M84: 'gemini-3.5-flash-high',
  MODEL_PLACEHOLDER_M18: 'gemini-3-flash',
  MODEL_PLACEHOLDER_M318: 'gemini-3.8-flash-high',
  MODEL_PLACEHOLDER_M319: 'gemini-3.8-flash-medium',
  MODEL_PLACEHOLDER_M320: 'gemini-3.8-flash-low',
  MODEL_PLACEHOLDER_M35: 'claude-sonnet-4-6',
  MODEL_PLACEHOLDER_M26: 'claude-opus-4-6-thinking',
}

function antigravitySqliteModel(chatFields: readonly ProtoField[]): { model: string; estimated: boolean } {
  const attributes = antigravitySqliteMetadataAttributes(chatFields)
  const displayName = protoFieldText(firstProtoField(chatFields, 21))
  const placeholderModel = ownValue(PLACEHOLDER_MODELS, attributes.get('model_enum') ?? '')
  if (!displayName && placeholderModel) return { model: placeholderModel, estimated: true }
  const rawModel = protoFieldText(firstProtoField(chatFields, 19))
    ?? attributes.get('model_enum')
    ?? displayName
    ?? 'unknown'

  return { model: getCanonicalModelId(rawModel, displayName), estimated: false }
}

// Decode a proto field that carries a time into an ISO-8601 string. Antigravity
// may encode ChatStartMetadata.created_at as an ISO string, a Timestamp
// submessage (seconds in field 1), or a bare unix varint. Returns '' when the
// field is absent or unparseable so the caller can fall back.
function protoTimestampToIso(field: ProtoField | undefined): string {
  if (!field) return ''
  const text = protoFieldText(field)
  if (text && !Number.isNaN(Date.parse(text))) return new Date(text).toISOString()
  if (field.bytes) {
    // google.protobuf.Timestamp submessage: seconds (#1), nanos (#2).
    const tsFields = parseProtoFields(field.bytes)
    const seconds = firstProtoField(tsFields, 1)?.value
    if (seconds !== undefined) {
      const nanos = firstProtoField(tsFields, 2)?.value ?? 0n
      const ms = Number(seconds) * 1000 + Math.floor(Number(nanos) / 1e6)
      if (Number.isSafeInteger(ms) && ms > 0) return new Date(ms).toISOString()
    }
  }
  if (field.value !== undefined) {
    const raw = Number(field.value)
    const ms = raw < 1e12 ? raw * 1000 : raw
    if (Number.isSafeInteger(ms) && ms > 0) return new Date(ms).toISOString()
  }
  return ''
}

// ChatStartMetadata lives at chatModel(#1).#9; its created_at is #4. Not every
// gen_metadata row carries it, so this returns '' when missing.
function antigravitySqliteCreatedAt(chatFields: readonly ProtoField[]): string {
  const metadataBytes = protoFieldBytes(firstProtoField(chatFields, 9))
  if (!metadataBytes) return ''
  return protoTimestampToIso(firstProtoField(parseProtoFields(metadataBytes), 4))
}

const SKILL_MD_PATTERN = /(?:^|[\\/])([^\\/]+)[\\/]SKILL\.md$/i

const toolNameMap: Record<string, string> = {
  invoke_subagent: 'Agent',
  update_steps: 'TodoWrite',
  search_web: 'WebSearch',
  read_url_content: 'WebFetch',
}

// Tools that edit, write, read or run a shell command, and the argument naming
// the file or command. `tools` lists them under the common name.
const toolCallKinds: Record<string, { tool: string; key: string }> = {
  edit_file: { tool: 'Edit', key: 'Path' },
  replace_file_content: { tool: 'Edit', key: 'TargetFile' },
  multi_replace_file_content: { tool: 'Edit', key: 'TargetFile' },
  sed_file: { tool: 'Edit', key: 'target_file' },
  write_file: { tool: 'Write', key: 'Path' },
  write_to_file: { tool: 'Write', key: 'TargetFile' },
  read_file: { tool: 'Read', key: 'Path' },
  view_file: { tool: 'Read', key: 'AbsolutePath' },
  run_command: { tool: 'Bash', key: 'CommandLine' },
}

// `bytes`: a file read's recorded size, else the size of the result text the generic step holds.
type StepResult = { text?: string; exitCode?: number; timedOut?: boolean; added?: number; removed?: number; bytes?: number }

const commandFailed = (read: StepResult | undefined): boolean => !!read?.exitCode || read?.timedOut === true

// A shell call keeps its command line as a Claude Code one does, with the
// folder it ran in; never its output.
function antigravityToolCall(
  toolName: string,
  args: Record<string, unknown> | null,
  result: () => StepResult | undefined,
): { call: ToolCall; read?: StepResult } | null {
  const kind = ownValue(toolCallKinds, toolName)
  const value = kind ? args?.[kind.key] : undefined
  if (!kind || typeof value !== 'string' || !value) return null
  if (kind.tool !== 'Bash') return { call: { tool: kind.tool, file: value.slice(0, FILE_PATH_CAP) }, read: side(result) }
  const command = value.slice(0, BASH_COMMAND_CAP)
  const cwd = typeof args?.['Cwd'] === 'string' && args['Cwd'] ? args['Cwd'].slice(0, FILE_PATH_CAP) : undefined
  const call: ToolCall = { tool: kind.tool, command, ...(cwd ? { cwd } : {}) }
  const read = result()
  if (read?.text) {
    const commits = resultCommitIds({ stdout: read.text })
    if (commits.length > 0) call.commits = commits
    const printed = runsGitCommit(command) ? printedIds({ stdout: read.text }) : []
    if (printed.length > 0) call.printed = printed
  }
  return { call, read }
}

/**
 * Normalizes Antigravity tool calls to the canonical Codeburn format (`mcp__<server>__<tool>`).
 *
 * Antigravity emits MCP tool calls in two distinct shapes:
 * 1. Eager: `mcp_<server>_<tool>` (single underscore delimiter between prefix, server, and tool).
 * 2. Lazy: `call_mcp_tool` with JSON arguments `{ ServerName: "...", ToolName: "..." }`.
 *
 * Both are normalized to `mcp__<server>__<tool>` so they match `extractMcpTools`,
 * attribute properly to MCP inventory, and deduplicate cleanly in dashboards.
 */
export function normalizeAntigravityToolCall(toolName: string, args?: Record<string, unknown> | null): string {
  if (!toolName) return ''

  if (toolName === 'call_mcp_tool') {
    const rawServer = args?.['ServerName'] ?? args?.['server_name'] ?? args?.['serverName'] ?? args?.['server'] ?? args?.['Server']
    const server = typeof rawServer === 'string' ? rawServer.trim() : ''
    const rawTool = args?.['ToolName'] ?? args?.['tool_name'] ?? args?.['toolName'] ?? args?.['tool'] ?? args?.['Tool']
    const tool = typeof rawTool === 'string' ? rawTool.trim() : ''
    if (server && tool) {
      return `mcp__${server}__${tool}`
    }
    return 'call_mcp_tool'
  }

  if (toolName.startsWith('mcp__')) {
    return toolName
  }

  if (toolName.startsWith('mcp_')) {
    const rest = toolName.slice(4)
    // ponytail: first-underscore split misattributes servers whose names contain '_'; upgrade: longest-prefix match against mcp_config.json server keys
    const sep = rest.indexOf('_')
    if (sep > 0 && sep < rest.length - 1) {
      const server = rest.slice(0, sep)
      const tool = rest.slice(sep + 1)
      return `mcp__${server}__${tool}`
    }
    return toolName
  }

  return toolName
}

function extractAntigravityToolFromStep(
  metadataBytes: Uint8Array,
  turn: TurnTools,
  status?: number | null,
  result: () => StepResult | undefined = () => undefined,
): void {
  const fields = parseProtoFields(metadataBytes)
  // A step's output belongs to its one tool call, never spread over several.
  const single = fields.filter(field => field.number === 4 && field.bytes).length === 1
  for (const field of fields) {
    if (field.number !== 4 || !field.bytes) continue

    const toolFields = parseProtoFields(field.bytes)
    const toolName = protoFieldText(firstProtoField(toolFields, 2))
    if (!toolName || toolName === 'send_message') continue

    const rawArgs = protoFieldText(firstProtoField(toolFields, 3))
    let args: Record<string, unknown> | null = null
    if (rawArgs) {
      try {
        const parsed = JSON.parse(rawArgs)
        if (parsed && typeof parsed === 'object') args = parsed as Record<string, unknown>
      } catch { /* ignore malformed json */ }
    }

    const made = antigravityToolCall(toolName, args, single ? result : () => undefined)
    // steps.status: 7 error, 6 canceled, 12 interrupted (9 is waiting for the user).
    if (status === 7 || (made?.call.tool === 'Bash' && commandFailed(made.read))) turn.toolErrors = (turn.toolErrors ?? 0) + 1
    turn.lastToolDone = status === 3 || status === 7 || (made?.call.tool === 'Bash' && made.read?.exitCode !== undefined)
    if (made) {
      (turn.toolSequence ??= []).push([made.call])
      if (status === 6 || status === 12) turn.interrupted = true
    }
    const details = side(() => antigravitySideData.stepDetails(made?.call.tool, made?.read, status))
    ;(turn.toolSteps ??= []).push({ ...side(() => antigravitySideData.stepTimes(fields)), ...details?.step })
    if (details?.added) turn.locAdded = (turn.locAdded ?? 0) + details.added
    if (details?.removed) turn.locRemoved = (turn.locRemoved ?? 0) + details.removed

    if (toolName === 'call_mcp_tool') {
      turn.tools.push(normalizeAntigravityToolCall(toolName, args))
      continue
    }

    const kind = ownValue(toolCallKinds, toolName)

    if (toolName === 'run_command') {
      turn.tools.push(kind!.tool)
      const cmd = typeof args?.['CommandLine'] === 'string' ? args['CommandLine'].trim() : ''
      if (cmd) turn.bashCommands.push(...extractBashCommands(cmd))
      continue
    }

    if (kind?.tool === 'Read') {
      turn.tools.push(kind.tool)
      const skill = Object.values(args ?? {})
        .map(value => typeof value === 'string' ? value.match(SKILL_MD_PATTERN)?.[1] : undefined)
        .find(Boolean)
      if (skill) (turn.skills ??= []).push(skill)
      continue
    }

    if (toolName === 'invoke_subagent') {
      turn.tools.push(toolNameMap[toolName])
      for (const sa of Array.isArray(args?.['Subagents']) ? args['Subagents'] : [args]) {
        if (sa && typeof sa === 'object') {
          const typeOrRole = typeof sa['TypeName'] === 'string' && sa['TypeName']
            ? sa['TypeName']
            : typeof sa['Role'] === 'string' ? sa['Role'] : ''
          if (typeOrRole) {
            if (!turn.subagentTypes) turn.subagentTypes = []
            turn.subagentTypes.push(typeOrRole)
          }
        }
      }
      continue
    }

    turn.tools.push(kind?.tool ?? ownValue(toolNameMap, toolName) ?? normalizeAntigravityToolCall(toolName, args))
  }
}

// A time that cannot be read, or lies outside what a Date holds, is missing.
function protoTimeMs(field: ProtoField | undefined): number | undefined {
  try {
    const iso = protoTimestampToIso(field)
    return iso ? Date.parse(iso) : undefined
  } catch {
    return undefined
  }
}

// Step metadata: #32 started, #8 completed, else #1 created as the start.
function toolStepTimes(fields: readonly ProtoField[]): ToolStep {
  const started = protoTimeMs(firstProtoField(fields, 32))
  const completed = protoTimeMs(firstProtoField(fields, 8))
  const at = started ?? protoTimeMs(firstProtoField(fields, 1))
  return {
    ...(at !== undefined ? { at } : {}),
    ...(started !== undefined && completed !== undefined && completed >= started ? { ms: completed - started } : {}),
  }
}

// From the call's start to #7 finished generating on the model's own step.
function generationMs(timestamp: string, metadata: AntigravityStepRow['metadata'] | undefined): number | undefined {
  const finished = metadata ? protoTimeMs(firstProtoField(parseProtoFields(genMetadataDataBytes(metadata)), 7)) : undefined
  const start = Date.parse(timestamp)
  return finished !== undefined && finished >= start ? finished - start : undefined
}

// A tool step's read size, the lines its edit changed, and for a failed or
// stopped step its exit code and a fixed cause.
function stepDetails(tool: string | undefined, read: StepResult | undefined, status: number | null | undefined): { step: ToolStep; added?: number; removed?: number } {
  const run = tool === 'Bash' ? read : undefined
  const cause = run?.timedOut ? 'timed out' : run?.exitCode ? 'non-zero exit'
    : status === 7 ? 'step error' : status === 6 ? 'canceled' : status === 12 ? 'interrupted' : undefined
  return {
    step: {
      ...((tool === 'Read' || tool === 'Bash') && read?.bytes ? { chars: read.bytes } : {}),
      ...(cause ? { cause, ...(run?.exitCode !== undefined ? { exitCode: run.exitCode } : {}) } : {}),
    },
    added: read?.added,
    removed: read?.removed,
  }
}

// Side data: what a conversation records besides its calls (step times and
// sizes, lines changed, failure labels, the title, a parent link, an ACP
// working directory). Every reader is called through `side`, so one that throws
// loses only its own piece, never the conversation's calls.
// An error-message step's cause from its error details (payload #24 #3): the
// error's name (#2) and code (#7) only, never its message.
function stepFailure(db: ReturnType<typeof openDatabase>, idx: number): CallFailure {
  const payload = db.query<{ step_payload: Uint8Array | string | null }>('SELECT step_payload FROM steps WHERE idx = ?', [idx])[0]?.step_payload
  const error = parseProtoFields(protoFieldBytes(firstProtoField(parseProtoFields(protoFieldBytes(firstProtoField(parseProtoFields(genMetadataDataBytes(payload ?? '')), 24)) ?? new Uint8Array()), 3)) ?? new Uint8Array())
  const name = protoFieldText(firstProtoField(error, 2))
  const code = firstProtoField(error, 7)?.value
  if (name === 'RESOURCE_EXHAUSTED' || code === 429n) return 'quota'
  if (name === 'UNAVAILABLE' || code === 503n) return 'unavailable'
  return 'API error'
}

function executorRuns(db: ReturnType<typeof openDatabase>): AntigravityRun[] {
  return db.query<{ data: Uint8Array | string | null }>('SELECT data FROM executor_metadata').flatMap(row => {
    const fields = parseProtoFields(genMetadataDataBytes(row.data ?? ''))
    const exec = protoFieldText(firstProtoField(fields, 9))
    const last = firstProtoField(fields, 3)?.value
    return last !== undefined ? [{ ...(exec ? { exec } : {}), last: Number(last), reason: Number(firstProtoField(fields, 1)?.value ?? 0n) }] : []
  })
}

// A planner response's stop reason (payload #20 #12).
function stopReason(db: ReturnType<typeof openDatabase>, idx: number): number | undefined {
  const payload = db.query<{ step_payload: Uint8Array | string | null }>('SELECT step_payload FROM steps WHERE idx = ?', [idx])[0]?.step_payload
  const value = firstProtoField(parseProtoFields(protoFieldBytes(firstProtoField(parseProtoFields(genMetadataDataBytes(payload ?? '')), 20)) ?? new Uint8Array()), 12)?.value
  return value === undefined ? undefined : Number(value)
}

export const antigravitySideData = { stepTimes: toolStepTimes, generationMs, stepDetails, summary: summaryRow, listedParent, metaCwd, folderFromSteps, failure: stepFailure, runs: executorRuns, stopReason }

function side<T>(read: () => T): T | undefined {
  try {
    return read()
  } catch {
    return undefined
  }
}

async function sideAsync<T>(read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read()
  } catch {
    return undefined
  }
}

function decodePackedVarints(data: Uint8Array): number[] {
  const values: number[] = []
  let offset = 0
  while (offset < data.length) {
    const res = readProtoVarint(data, offset)
    if (!res) break
    values.push(Number(res.value))
    offset = res.offset
  }
  return values
}

// ModelUsageStats' output total (field 3, thinking + response) wins over its
// split when it is present: an absent split (proto3 omits unset fields) takes
// the total as response, and a split that disagrees, even one whose thinking
// alone exceeds the total or one beside an explicit 0, is cut back to it. An
// absent or unreadable total (undefined) keeps the split. Returns
// [response, thinking].
function reconcileOutputSplit(total: number | undefined, thinking: number, response: number): [number, number] {
  if (total === undefined || response + thinking === total) return [response, thinking]
  const kept = Math.min(thinking, total)
  return [total - kept, kept]
}

type UsageTokens = { input: number; output: number; response: number; thinking: number; cacheWrite: number; cacheRead: number }

const NO_USAGE: UsageTokens = { input: 0, output: 0, response: 0, thinking: 0, cacheWrite: 0, cacheRead: 0 }

// exa.codeium_common_pb.ModelUsageStats: 1 model enum, 2 input (uncached),
// 3 output (thinking + response), 4 cache write, 5 cache read,
// 9 thinking output, 10 response output, 11 response id.
function usageTokens(usageBytes: Uint8Array | undefined): UsageTokens {
  const fields = parseProtoFields(usageBytes ?? new Uint8Array())
  const output = protoFieldPositiveInteger(firstProtoField(fields, 3))
  const [response, thinking] = reconcileOutputSplit(
    firstProtoField(fields, 3)?.value !== undefined ? output : undefined,
    protoFieldPositiveInteger(firstProtoField(fields, 9)),
    protoFieldPositiveInteger(firstProtoField(fields, 10)),
  )
  return {
    input: protoFieldPositiveInteger(firstProtoField(fields, 2)),
    output,
    response,
    thinking,
    cacheWrite: protoFieldPositiveInteger(firstProtoField(fields, 4)),
    cacheRead: protoFieldPositiveInteger(firstProtoField(fields, 5)),
  }
}

function usageIsEmpty(usage: UsageTokens): boolean {
  return usage.input === 0 && usage.output === 0
}

function addUsage(a: UsageTokens, b: UsageTokens): UsageTokens {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    response: a.response + b.response,
    thinking: a.thinking + b.thinking,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    cacheRead: a.cacheRead + b.cacheRead,
  }
}

// ChatModelMetadata #17 lists every attempt (RetryInfo: #2 usage, #5 retry
// reason). The successful one has no reason and repeats the main usage.
function failedAttemptUsage(chatFields: readonly ProtoField[]): UsageTokens {
  let total = NO_USAGE
  for (const field of chatFields) {
    if (field.number !== 17 || !field.bytes) continue
    const retry = parseProtoFields(field.bytes)
    if (!protoFlag(firstProtoField(retry, 5))) continue
    total = addUsage(total, usageTokens(protoFieldBytes(firstProtoField(retry, 2))))
  }
  return total
}

function antigravityUsageCall(
  cascadeId: string,
  key: string,
  model: string,
  estimated: boolean,
  usage: UsageTokens,
  timestamp: string,
  userMessage: string,
): ParsedProviderCall {
  return {
    provider: 'antigravity',
    model,
    inputTokens: usage.input,
    outputTokens: usage.response,
    cacheCreationInputTokens: usage.cacheWrite,
    cacheReadInputTokens: usage.cacheRead,
    cachedInputTokens: 0,
    reasoningTokens: usage.thinking,
    webSearchRequests: 0,
    costUSD: calculateCost(normalizePricingModel(model), usage.input, usage.response + usage.thinking, usage.cacheWrite, usage.cacheRead, 0, 'standard', 0, 'antigravity'),
    ...(estimated ? { costIsEstimated: true } : {}),
    tools: [],
    bashCommands: [],
    timestamp,
    speed: 'standard',
    deduplicationKey: `antigravity:${cascadeId}:${key}`,
    userMessage,
    sessionId: cascadeId,
  }
}

function buildCallFromSqliteGenMetadataRow(
  cascadeId: string,
  row: AntigravityGenMetadataRow,
  rootFields: readonly ProtoField[],
  turnTools?: TurnTools,
  firstStepTimestamp = '',
  userMessage = '',
): ParsedProviderCall | null {
  const chatFields = parseProtoFields(protoFieldBytes(firstProtoField(rootFields, 1)) ?? new Uint8Array())
  const usageBytes = protoFieldBytes(firstProtoField(chatFields, 4))
  const main = usageTokens(usageBytes)
  const failed = failedAttemptUsage(chatFields)
  const usage = usageIsEmpty(main) ? failed : addUsage(main, failed)
  if (usageIsEmpty(usage)) return null

  const responseId = antigravitySqliteResponseId(parseProtoFields(usageBytes ?? new Uint8Array()), String(row.idx))
  const { model, estimated } = antigravitySqliteModel(chatFields)

  return {
    ...antigravityUsageCall(cascadeId, responseId, model, estimated, usage, antigravitySqliteCreatedAt(chatFields) || firstStepTimestamp, userMessage),
    tools: turnTools?.tools ?? [],
    bashCommands: turnTools?.bashCommands ?? [],
    ...(turnTools?.skills && turnTools.skills.length > 0 ? { skills: turnTools.skills } : {}),
    ...(turnTools?.subagentTypes && turnTools.subagentTypes.length > 0 ? { subagentTypes: turnTools.subagentTypes } : {}),
    ...(turnTools?.toolSequence ? { toolSequence: turnTools.toolSequence } : {}),
    ...(turnTools?.toolErrors ? { toolErrors: turnTools.toolErrors } : {}),
    ...(turnTools?.interrupted ? { interrupted: true } : {}),
    ...(turnTools?.locAdded ? { locAdded: turnTools.locAdded } : {}),
    ...(turnTools?.locRemoved ? { locRemoved: turnTools.locRemoved } : {}),
    ...(turnTools?.toolSteps ? { toolSteps: turnTools.toolSteps } : {}),
  }
}

// The model call before a compaction step, else the first after it, else the
// last one. A generation's place is its first step (gen_metadata #2); one
// without steps is placed by its time against the step's time.
function compactionModelSource<T extends { at?: number; time: number }>(modelCalls: readonly T[], stepIdx: number, stepTime: number): T | undefined {
  const before = (call: T): boolean | undefined => call.at !== undefined
    ? call.at <= stepIdx
    : Number.isNaN(call.time) || Number.isNaN(stepTime) ? undefined : call.time <= stepTime
  return modelCalls.filter(call => before(call) === true).at(-1)
    ?? modelCalls.find(call => before(call) === false)
    ?? modelCalls.at(-1)
}

function buildCallsFromSqliteGenMetadata(
  cascadeId: string,
  rows: AntigravityGenMetadataRow[],
  stepMap: Map<number, AntigravityStepRow>,
  userMessage = '',
  stepResult: (idx: number) => StepResult | undefined = () => undefined,
  promptAt: (idx: number) => string = () => '',
  failureAt: (idx: number) => CallFailure | undefined = () => undefined,
  runs: readonly AntigravityRun[] = [],
  stopReasonAt: (idx: number) => number | undefined = () => undefined,
): ParsedProviderCall[] {
  const calls: ParsedProviderCall[] = []
  const positions: Array<number | undefined> = []
  const seenResponseIds = new Set<string>()
  const modelCalls: Array<{ at?: number; time: number; model: string; estimated: boolean }> = []
  const generations: Array<{ call: ParsedProviderCall; exec?: string; steps: number[]; toolDone?: boolean }> = []

  for (const row of rows) {
    const rootFields = parseProtoFields(genMetadataDataBytes(row.data))
    const stepIndices: number[] = []
    for (const field of rootFields) {
      if (field.number === 2 && field.bytes) {
        stepIndices.push(...decodePackedVarints(field.bytes))
      }
    }

    // Resolve steps through gen_metadata.stepIndices. Steps not referenced
    // by gen_metadata represent in-flight actions (status=2) or aborted sessions
    // (status=9) without finalized token accounting, which are omitted until committed.
    const turnTools: TurnTools = { tools: [], bashCommands: [] }
    for (const stepIdx of stepIndices) {
      const step = stepMap.get(stepIdx)
      if (step?.metadata) {
        extractAntigravityToolFromStep(genMetadataDataBytes(step.metadata), turnTools, step.status, () => stepResult(stepIdx))
      }
    }

    // The standalone app leaves out ChatStartMetadata.created_at; the
    // generation's first step carries the same time (steps.metadata #1, a
    // Timestamp), which matches created_at to the second where both exist.
    const firstStep = stepIndices.length > 0 ? stepMap.get(stepIndices[0]!) : undefined
    const firstStepTimestamp = firstStep?.metadata
      ? protoTimestampToIso(firstProtoField(parseProtoFields(genMetadataDataBytes(firstStep.metadata)), 1))
      : ''

    const call = buildCallFromSqliteGenMetadataRow(cascadeId, row, rootFields, turnTools, firstStepTimestamp, userMessage)
    if (!call) continue
    // #7 is the model's only on a model step: a tool step carries its own.
    const spent = firstStep?.step_type === PLANNER_RESPONSE_STEP_TYPE ? side(() => antigravitySideData.generationMs(call.timestamp, firstStep.metadata)) : undefined
    if (spent !== undefined) call.generationMs = spent
    if (seenResponseIds.has(call.deduplicationKey)) continue
    seenResponseIds.add(call.deduplicationKey)
    calls.push(call)
    generations.push({ call, exec: protoFieldText(firstProtoField(rootFields, 4)), steps: stepIndices, toolDone: turnTools.lastToolDone })
    positions.push(stepIndices[0])
    modelCalls.push({ at: stepIndices[0], time: Date.parse(call.timestamp), model: call.model, estimated: call.costIsEstimated === true })
  }

  // A run the user cancelled (executor_metadata #1 = 2) stopped at its last
  // call: the last generation of its execution id, else the one holding the
  // run's last step. A planner response that stopped as the client cancelled
  // it (#20 #12 = 16) stopped its own call. The cancel cut the call only when
  // it ran no tool or its last tool step neither ended nor recorded an exit code.
  const cut = (g: (typeof generations)[number]) => { if (g.toolDone !== true) g.call.interrupted = true }
  for (const run of runs) {
    if (run.reason !== USER_CANCELED_REASON) continue
    const last = (run.exec ? generations.filter(g => g.exec === run.exec).at(-1) : undefined) ?? generations.find(g => g.steps.includes(run.last))
    if (last) cut(last)
  }
  for (const g of generations) {
    if (g.steps.some(idx => stepMap.get(idx)?.step_type === PLANNER_RESPONSE_STEP_TYPE && side(() => stopReasonAt(idx)) === CLIENT_CANCELED_STOP)) cut(g)
  }

  // A context-compaction step records its summarization call only in its own
  // metadata (#9 usage, #24 model info #8 name / #20 display name, #1 time).
  // Every other step's #9 repeats its generation's usage, so only these count.
  for (const step of stepMap.values()) {
    if (step.step_type !== CHECKPOINT_STEP_TYPE || !step.metadata) continue
    const fields = parseProtoFields(genMetadataDataBytes(step.metadata))
    const usage = usageTokens(protoFieldBytes(firstProtoField(fields, 9)))
    if (usageIsEmpty(usage)) continue
    const info = parseProtoFields(protoFieldBytes(firstProtoField(fields, 24)) ?? new Uint8Array())
    const displayName = protoFieldText(firstProtoField(info, 20))
    const named = getCanonicalModelId(protoFieldText(firstProtoField(info, 8)) ?? displayName ?? '', displayName)
    const timestamp = protoTimestampToIso(firstProtoField(fields, 1))
    const source = named !== 'unknown'
      ? { model: named, estimated: false }
      : compactionModelSource(modelCalls, step.idx, Date.parse(timestamp))
    if (!source) continue
    const spent = side(() => antigravitySideData.generationMs(timestamp, step.metadata))
    calls.push({ ...antigravityUsageCall(cascadeId, `checkpoint:${step.idx}`, source.model, source.estimated, usage, timestamp, userMessage), ...(spent !== undefined ? { generationMs: spent } : {}) })
    positions.push(step.idx)
  }

  // A turn starts at each user-input step and holds the calls after it, placed
  // by step, else by time; calls before the first one join its turn.
  const prompts: Array<{ idx: number; time: number; text?: string }> = [...stepMap.values()]
    .filter(step => step.step_type === USER_INPUT_STEP_TYPE)
    .map(step => ({ idx: step.idx, time: Date.parse(protoTimestampToIso(firstProtoField(parseProtoFields(genMetadataDataBytes(step.metadata ?? '')), 1))) }))
  const promptOf = (at: number | undefined, time: number) => prompts.filter(p => at !== undefined ? p.idx <= at : p.time <= time).at(-1) ?? prompts[0]

  // In a conversation with calls, a prompt whose model call failed without
  // recording tokens has none: an error-message step follows it before the next
  // prompt. It gets one call of no tokens, priced at nothing, at the error's
  // time, with the cause the error records, placed in the prompt's order, on
  // the model of the nearest earlier call (the first call's when it comes first).
  const answered = new Set(calls.map((call, i) => promptOf(positions[i], Date.parse(call.timestamp))))
  if (calls.length > 0) prompts.forEach((prompt, i) => {
    if (answered.has(prompt)) return
    const next = prompts[i + 1]?.idx ?? Infinity
    const error = [...stepMap.values()].find(step => step.step_type === ERROR_MESSAGE_STEP_TYPE && step.idx > prompt.idx && step.idx < next)
    if (!error) return
    const timestamp = protoTimestampToIso(firstProtoField(parseProtoFields(genMetadataDataBytes(error.metadata ?? '')), 1))
      || (Number.isNaN(prompt.time) ? '' : new Date(prompt.time).toISOString())
    const source = compactionModelSource(modelCalls, error.idx, Date.parse(timestamp))
    const failure = side(() => failureAt(error.idx)) ?? 'API error'
    const call = { ...antigravityUsageCall(cascadeId, `failed:${error.idx}`, source?.model ?? 'unknown', source?.estimated ?? false, NO_USAGE, timestamp, userMessage), failure }
    const before = calls.findIndex((other, j) => (promptOf(positions[j], Date.parse(other.timestamp))?.idx ?? -1) > prompt.idx)
    const at = before < 0 ? calls.length : before
    calls.splice(at, 0, call)
    positions.splice(at, 0, error.idx)
  })

  calls.forEach((call, i) => {
    const at = positions[i]
    const time = Date.parse(call.timestamp)
    const prompt = promptOf(at, time)
    call.turnId = prompt ? `step:${prompt.idx}` : 'start'
    if (prompt) call.userMessage = (prompt.text ??= promptAt(prompt.idx)) || (prompt === prompts[0] ? userMessage : '')
  })

  return calls
}

export const MAX_USER_TEXT_LENGTH = 500

export function cleanAntigravityUserPrompt(raw: string): string {
  if (!raw) return ''
  const match = /<USER_REQUEST>([\s\S]*?)(?:<\/USER_REQUEST>|$)/i.exec(raw)
  const text = (match ? match[1] : raw)?.trim() ?? ''
  return text.slice(0, MAX_USER_TEXT_LENGTH)
}

async function readPromptFromTranscriptFile(filePath: string): Promise<string> {
  let stream: ReturnType<typeof createReadStream> | undefined
  let rl: ReturnType<typeof createInterface> | undefined
  try {
    const s = await stat(filePath).catch(() => null)
    if (!s || !s.isFile()) return ''
    stream = createReadStream(filePath, { encoding: 'utf-8' })
    stream.on('error', () => {})
    rl = createInterface({ input: stream, crlfDelay: Infinity })
    let linesChecked = 0
    for await (const line of rl) {
      linesChecked++
      if (linesChecked > 50) break
      if (!line.includes('"USER_INPUT"')) continue
      try {
        const data = JSON.parse(line) as { type?: string; content?: unknown }
        if (data.type === 'USER_INPUT') {
          if (typeof data.content === 'string') {
            const clean = cleanAntigravityUserPrompt(data.content)
            if (clean) return clean
          } else if (Array.isArray(data.content)) {
            for (const item of data.content) {
              if (typeof item === 'string') {
                const clean = cleanAntigravityUserPrompt(item)
                if (clean) return clean
              } else if (item && typeof item === 'object' && 'text' in item && typeof (item as { text: unknown }).text === 'string') {
                const clean = cleanAntigravityUserPrompt((item as { text: string }).text)
                if (clean) return clean
              }
            }
          }
        }
      } catch {}
    }
  } catch {
    return ''
  } finally {
    rl?.close()
    stream?.destroy()
  }
  return ''
}

export async function extractAntigravityTranscriptPrompt(cascadeId: string, sourcePath?: string): Promise<string> {
  const home = homedir()
  const candidates: string[] = []
  if (sourcePath) {
    candidates.push(join(dirname(sourcePath), '..', 'brain', cascadeId, '.system_generated', 'logs', 'transcript.jsonl'))
    candidates.push(join(home, '.gemini', antigravityAppDataDirFromSourcePath(sourcePath), 'brain', cascadeId, '.system_generated', 'logs', 'transcript.jsonl'))
  }
  candidates.push(join(home, '.gemini', 'antigravity', 'brain', cascadeId, '.system_generated', 'logs', 'transcript.jsonl'))
  candidates.push(join(home, '.gemini', 'antigravity-ide', 'brain', cascadeId, '.system_generated', 'logs', 'transcript.jsonl'))
  candidates.push(join(home, '.gemini', 'antigravity-cli', 'brain', cascadeId, '.system_generated', 'logs', 'transcript.jsonl'))

  for (const filePath of new Set(candidates)) {
    const prompt = await readPromptFromTranscriptFile(filePath)
    if (prompt) return prompt
  }
  return ''
}

export function extractAntigravitySqlitePrompt(db: ReturnType<typeof openDatabase>): string {
  try {
    const rows = db.query<{ step_payload?: Uint8Array }>(
      'SELECT step_payload FROM steps WHERE idx = 0 OR step_type = 14 ORDER BY idx LIMIT 1',
    )
    if (rows.length === 0 || !rows[0]?.step_payload) return ''
    return userInputText(rows[0].step_payload)
  } catch {
    return ''
  }
}

// user_input payload #19: #2 the response text, else #1 the query.
function userInputText(payload: Uint8Array): string {
  const input = parseProtoFields(protoFieldBytes(firstProtoField(parseProtoFields(payload), 19)) ?? new Uint8Array())
  return cleanAntigravityUserPrompt(protoFieldText(firstProtoField(input, 2)) || (protoFieldText(firstProtoField(input, 1)) ?? ''))
}

function antigravityPromptAt(db: ReturnType<typeof openDatabase>, idx: number): string {
  try {
    const payload = db.query<{ step_payload: Uint8Array | string | null }>('SELECT step_payload FROM steps WHERE idx = ?', [idx])[0]?.step_payload
    return payload ? userInputText(genMetadataDataBytes(payload)) : ''
  } catch (err) {
    if (isSqliteBusyError(err)) throw err
    return ''
  }
}

export async function extractAntigravityUserPrompt(
  cascadeId: string,
  sourcePath?: string,
  db?: ReturnType<typeof openDatabase> | null,
): Promise<string> {
  const transcriptPrompt = await extractAntigravityTranscriptPrompt(cascadeId, sourcePath)
  if (transcriptPrompt) return transcriptPrompt
  if (db) {
    return extractAntigravitySqlitePrompt(db)
  }
  if (sourcePath && sourcePath.toLowerCase().endsWith('.db') && isSqliteAvailable()) {
    try {
      const autoDb = openDatabase(sourcePath)
      try {
        return extractAntigravitySqlitePrompt(autoDb)
      } finally {
        autoDb.close()
      }
    } catch {}
  }
  return ''
}

function protoFlag(field: ProtoField | undefined): boolean {
  return field?.value !== undefined && field.value !== 0n
}

// An int32 as proto writes it, a negative one in ten bytes.
function protoInt32(field: ProtoField | undefined): number | undefined {
  return field?.value === undefined ? undefined : Number(BigInt.asIntN(32, field.value))
}

// The older typed run_command step (#28): #6 exit code, #37 timed out.
function typedRun(run: readonly ProtoField[]): StepResult {
  return { exitCode: protoInt32(firstProtoField(run, 6)), timedOut: protoFlag(firstProtoField(run, 37)) }
}

// A step's output text, whether its command exited non-zero or timed out and
// the lines its edit added and removed: from the generic step (payload #140:
// result #2 with text #1 and, in the Any at #6, a RunCommand, a FileEdit with
// diff stats #4 {#1 added, #2 removed}, a ReadFile with #2 its size in bytes,
// or a whole typed Step) or the typed
// run_command step itself (#28). Read one step at a time so no session's
// outputs are held together.
function antigravityStepResult(db: ReturnType<typeof openDatabase>, idx: number): StepResult | undefined {
  try {
    const payload = db.query<{ step_payload: Uint8Array | string | null }>('SELECT step_payload FROM steps WHERE idx = ?', [idx])[0]?.step_payload
    if (!payload) return undefined
    const fields = parseProtoFields(genMetadataDataBytes(payload))
    const generic = protoFieldBytes(firstProtoField(fields, 140))
    if (generic) {
      const result = parseProtoFields(protoFieldBytes(firstProtoField(parseProtoFields(generic), 2)) ?? new Uint8Array())
      const text = protoFieldBytes(firstProtoField(result, 1))
      const any = parseProtoFields(protoFieldBytes(firstProtoField(result, 6)) ?? new Uint8Array())
      const type = protoFieldText(firstProtoField(any, 1))?.split('.').at(-1)
      const value = parseProtoFields(protoFieldBytes(firstProtoField(any, 2)) ?? new Uint8Array())
      const stats = type === 'FileEdit' ? parseProtoFields(protoFieldBytes(firstProtoField(value, 4)) ?? new Uint8Array()) : []
      return {
        ...(text ? { text: protoTextDecoder.decode(text) } : {}),
        ...(type === 'ReadFile' ? { bytes: protoFieldPositiveInteger(firstProtoField(value, 2)) } : text ? { bytes: text.length } : {}),
        added: protoFieldPositiveInteger(firstProtoField(stats, 1)),
        removed: protoFieldPositiveInteger(firstProtoField(stats, 2)),
        ...(type === 'RunCommand' ? { exitCode: protoInt32(firstProtoField(value, 1)), timedOut: protoFlag(firstProtoField(value, 2)) } : {}),
        ...(type === 'Step' ? typedRun(parseProtoFields(protoFieldBytes(firstProtoField(value, 28)) ?? new Uint8Array())) : {}),
      }
    }
    const typed = protoFieldBytes(firstProtoField(fields, 28))
    if (!typed) return undefined
    const run = parseProtoFields(typed)
    const combined = protoFieldBytes(firstProtoField(run, 21))
    const text = (combined ? protoFieldBytes(firstProtoField(parseProtoFields(combined), 1)) : undefined) ?? protoFieldBytes(firstProtoField(run, 4))
    return {
      ...(text ? { text: protoTextDecoder.decode(text) } : {}),
      ...typedRun(run),
    }
  } catch (err) {
    if (isSqliteBusyError(err)) throw err
    return undefined
  }
}

async function parseSqliteGenMetadataCalls(filePath: string, cascadeId: string): Promise<ParsedProviderCall[]> {
  if (!filePath.toLowerCase().endsWith('.db')) return []
  if (!isSqliteAvailable()) return []

  let db: ReturnType<typeof openDatabase> | null = null
  try {
    db = openDatabase(filePath)
    const rows = db.query<AntigravityGenMetadataRow>('SELECT idx, data FROM gen_metadata ORDER BY idx')
    if (rows.length === 0) return []

    const userMessage = await extractAntigravityUserPrompt(cascadeId, filePath, db)

    const stepMap = new Map<number, AntigravityStepRow>()
    try {
      let stepRows: AntigravityStepRow[]
      try {
        stepRows = db.query<AntigravityStepRow>('SELECT idx, metadata, status, step_type FROM steps ORDER BY idx')
      } catch (err) {
        if (isSqliteBusyError(err)) throw err
        stepRows = db.query<AntigravityStepRow>('SELECT idx, metadata FROM steps ORDER BY idx')
      }
      for (const step of stepRows) {
        stepMap.set(step.idx, step)
      }
    } catch (err) {
      if (isSqliteBusyError(err)) throw err
    }

    return buildCallsFromSqliteGenMetadata(cascadeId, rows, stepMap, userMessage, idx => antigravityStepResult(db!, idx), idx => antigravityPromptAt(db!, idx), idx => antigravitySideData.failure(db!, idx), side(() => antigravitySideData.runs(db!)) ?? [], idx => antigravitySideData.stopReason(db!, idx))
  } catch (err) {
    // Let a transient lock propagate so the run retries this file on the next
    // refresh instead of treating it as empty (see parser.ts busy handling).
    if (isSqliteBusyError(err)) throw err
    return []
  } finally {
    db?.close()
  }
}

function parseFiniteToken(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0
}

function usageSignature(event: StatusLineEvent): string {
  const u = event.usage
  return [
    event.model,
    u.inputTokens,
    u.outputTokens,
    u.cacheCreationInputTokens,
    u.cacheReadInputTokens,
  ].join(':')
}

function usageHasTokens(usage: StatusLineEvent['usage']): boolean {
  return (
    usage.inputTokens > 0 ||
    usage.outputTokens > 0 ||
    usage.cacheCreationInputTokens > 0 ||
    usage.cacheReadInputTokens > 0
  )
}

function usageIsMonotonic(current: StatusLineEvent['usage'], previous: StatusLineEvent['usage']): boolean {
  return (
    current.inputTokens >= previous.inputTokens &&
    current.outputTokens >= previous.outputTokens &&
    current.cacheCreationInputTokens >= previous.cacheCreationInputTokens &&
    current.cacheReadInputTokens >= previous.cacheReadInputTokens
  )
}

function usageDelta(current: StatusLineEvent['usage'], previous: StatusLineEvent['usage']): StatusLineEvent['usage'] {
  return {
    inputTokens: current.inputTokens - previous.inputTokens,
    outputTokens: current.outputTokens - previous.outputTokens,
    cacheCreationInputTokens: current.cacheCreationInputTokens - previous.cacheCreationInputTokens,
    cacheReadInputTokens: current.cacheReadInputTokens - previous.cacheReadInputTokens,
  }
}

export function antigravityCascadeIdFromPath(path: string): string {
  return basename(path).replace(/\.(pb|db)$/i, '')
}

export function buildCallsFromGeneratorMetadata(
  cascadeId: string,
  metadata: GeneratorMetadata[],
  modelMap: ModelMap,
  userMessage = '',
): ParsedProviderCall[] {
  const results: ParsedProviderCall[] = []

  for (let i = 0; i < metadata.length; i++) {
    const entry = metadata[i]!
    const usage = entry.chatModel?.usage
    if (!usage) continue

    const inputTokens = parseInt(usage.inputTokens ?? '0', 10)
    const outputTokens = parseInt(usage.outputTokens ?? '0', 10)
    const [responseTokens, thinkingTokens] = reconcileOutputSplit(
      usage.outputTokens !== undefined && Number.isFinite(outputTokens) ? outputTokens : undefined,
      parseInt(usage.thinkingOutputTokens ?? '0', 10),
      parseInt(usage.responseOutputTokens ?? '0', 10),
    )
    const cacheReadTokens = parseInt(usage.cacheReadTokens ?? '0', 10)
    const cacheWriteTokens = parseInt(usage.cacheWriteTokens ?? '0', 10)

    if (inputTokens === 0 && outputTokens === 0) continue

    const responseId = usage.responseId || String(i)
    const dedupKey = `antigravity:${cascadeId}:${responseId}`

    const rawModel = usage.model || entry.chatModel?.model || ''
    const model = dropPlaceholderModelId(ownValue(modelMap, rawModel) ?? rawModel)
    const pricingModel = normalizePricingModel(model)
    const timestamp = entry.chatModel?.chatStartMetadata?.createdAt ?? ''
    const costUSD = calculateCost(pricingModel, inputTokens, responseTokens + thinkingTokens, cacheWriteTokens, cacheReadTokens, 0, 'standard', 0, 'antigravity')

    results.push({
      provider: 'antigravity',
      model,
      inputTokens,
      outputTokens: responseTokens,
      cacheCreationInputTokens: cacheWriteTokens,
      cacheReadInputTokens: cacheReadTokens,
      cachedInputTokens: 0,
      reasoningTokens: thinkingTokens,
      webSearchRequests: 0,
      costUSD,
      tools: [],
      bashCommands: [],
      timestamp,
      speed: 'standard',
      deduplicationKey: dedupKey,
      userMessage,
      sessionId: cascadeId,
    })
  }

  return results
}

function isConversationFile(file: string, extensions: readonly string[]): boolean {
  const lowerFile = file.toLowerCase()
  return extensions.some(ext => lowerFile.endsWith(ext))
}

export function isAntigravityStatusLineEventsPath(path: string): boolean {
  return path === getAntigravityStatusLineEventsPath()
}

export async function discoverAntigravitySessionSources(
  roots?: readonly AntigravityConversationRoot[],
): Promise<SessionSource[]> {
  // The statusline JSONL is a synthetic source only appended for the real
  // default roots, not when a caller passes an explicit (test) root set.
  const includeStatusLineEvents = roots === undefined
  const effectiveRoots = roots ?? conversationRoots()
  const sources: SessionSource[] = []
  for (const root of effectiveRoots) {
    let files: string[]
    try {
      files = await readdir(root.dir)
    } catch {
      continue
    }

    for (const file of files.sort()) {
      if (!isConversationFile(file, root.extensions)) continue
      const path = join(root.dir, file)
      const s = await stat(path).catch(() => null)
      if (!s?.isFile()) continue
      sources.push({
        path,
        project: root.project,
        provider: 'antigravity',
      })
    }
  }

  if (includeStatusLineEvents) {
    const statusLinePath = getAntigravityStatusLineEventsPath()
    const statusLineStat = await stat(statusLinePath).catch(() => null)
    if (statusLineStat?.isFile()) {
      sources.push({
        path: statusLinePath,
        project: 'antigravity-cli',
        provider: 'antigravity',
      })
    }
  }

  return sources
}

function parseStatusLinePayload(input: unknown): StatusLineEvent | null {
  if (!input || typeof input !== 'object') return null
  const payload = input as StatusLinePayload
  if (typeof payload.conversation_id !== 'string' || payload.conversation_id.length === 0) return null
  const usage = payload.context_window?.current_usage
  if (!usage) return null

  const event: StatusLineEvent = {
    at: new Date().toISOString(),
    conversationId: payload.conversation_id,
    sessionId: typeof payload.session_id === 'string' ? payload.session_id : undefined,
    model: typeof payload.model === 'string'
      ? payload.model
      : payload.model?.id ?? payload.model?.display_name ?? 'unknown',
    usage: {
      inputTokens: parseFiniteToken(usage.input_tokens),
      outputTokens: parseFiniteToken(usage.output_tokens),
      cacheCreationInputTokens: parseFiniteToken(usage.cache_creation_input_tokens),
      cacheReadInputTokens: parseFiniteToken(usage.cache_read_input_tokens),
    },
  }

  const u = event.usage
  if (u.inputTokens === 0 && u.outputTokens === 0 && u.cacheCreationInputTokens === 0 && u.cacheReadInputTokens === 0) {
    return null
  }
  if (event.model === 'unknown') return null
  return event
}

export async function recordAntigravityStatusLinePayload(input: unknown): Promise<boolean> {
  const event = parseStatusLinePayload(input)
  if (!event) return false

  const path = getAntigravityStatusLineEventsPath()
  await mkdir(getCodeburnCacheDir(), { recursive: true, mode: 0o700 })
  const fd = await open(path, 'a', 0o600)
  try {
    await fd.appendFile(`${JSON.stringify(event)}\n`, { encoding: 'utf-8' })
  } finally {
    await fd.close()
  }
  return true
}

function parseStatusLineEvent(input: unknown): StatusLineEvent | null {
  if (!input || typeof input !== 'object') return null
  const event = input as StatusLineEvent
  if (typeof event.at !== 'string' || Number.isNaN(new Date(event.at).getTime())) return null
  if (typeof event.conversationId !== 'string' || event.conversationId.length === 0) return null
  if (typeof event.model !== 'string' || event.model.length === 0) return null
  if (!event.usage || typeof event.usage !== 'object') return null

  const usage = {
    inputTokens: parseFiniteToken(event.usage.inputTokens),
    outputTokens: parseFiniteToken(event.usage.outputTokens),
    cacheCreationInputTokens: parseFiniteToken(event.usage.cacheCreationInputTokens),
    cacheReadInputTokens: parseFiniteToken(event.usage.cacheReadInputTokens),
  }

  if (
    usage.inputTokens === 0 &&
    usage.outputTokens === 0 &&
    usage.cacheCreationInputTokens === 0 &&
    usage.cacheReadInputTokens === 0
  ) return null

  return {
    at: event.at,
    conversationId: event.conversationId,
    sessionId: typeof event.sessionId === 'string' ? event.sessionId : undefined,
    model: event.model,
    usage,
  }
}

// Conversation ids that the RPC cache already covers. Built once per parse:
// a scan of seenKeys for each statusLine event is O(events x keys), and the
// statusLine log grows by one line per status line refresh.
function rpcCachedConversationIds(seenKeys: Set<string>): Set<string> {
  const prefix = 'antigravity:'
  const ids = new Set<string>()
  for (const key of seenKeys) {
    if (!key.startsWith(prefix)) continue
    // Add every colon-delimited prefix so that the lookup matches
    // key.startsWith(`antigravity:${conversationId}:`) for any id.
    for (let end = key.indexOf(':', prefix.length); end !== -1; end = key.indexOf(':', end + 1)) {
      ids.add(key.slice(prefix.length, end))
    }
  }
  return ids
}

async function parseStatusLineCalls(source: SessionSource, seenKeys: Set<string>): Promise<ParsedProviderCall[]> {
  const raw = await readFile(source.path, 'utf-8').catch(() => '')
  const runsByConversation = new Map<string, Array<{ event: StatusLineEvent; signature: string; count: number }>>()
  const rpcConversationIds = rpcCachedConversationIds(seenKeys)

  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }

    const event = parseStatusLineEvent(parsed)
    if (!event) continue
    if (rpcConversationIds.has(event.conversationId)) continue

    const signature = usageSignature(event)
    const runs = runsByConversation.get(event.conversationId) ?? []
    const lastRun = runs.at(-1)
    if (lastRun?.signature === signature) {
      lastRun.count += 1
      lastRun.event = event
    } else {
      runs.push({ event, signature, count: 1 })
      runsByConversation.set(event.conversationId, runs)
    }
  }

  const results: ParsedProviderCall[] = []

  for (const runs of runsByConversation.values()) {
    let turnIndex = 0
    let previousSnapshotUsage: StatusLineEvent['usage'] | null = null
    for (let i = 0; i < runs.length; i++) {
      const run = runs[i]!
      const isLastRun = i === runs.length - 1
      if (run.count === 1 && !isLastRun) continue

      const event = run.event
      const signature = run.signature
      const billableUsage = previousSnapshotUsage && usageIsMonotonic(event.usage, previousSnapshotUsage)
        ? usageDelta(event.usage, previousSnapshotUsage)
        : event.usage
      previousSnapshotUsage = event.usage
      if (!usageHasTokens(billableUsage)) continue

      const dedupKey = `${STATUSLINE_KEY_PREFIX}${event.conversationId}:${turnIndex}:${signature}`
      turnIndex += 1
      if (seenKeys.has(dedupKey)) continue

      const u = billableUsage
      const costUSD = calculateCost(
        normalizePricingModel(event.model),
        u.inputTokens,
        u.outputTokens,
        u.cacheCreationInputTokens,
        u.cacheReadInputTokens,
        0,
      )

      results.push({
        provider: 'antigravity',
        model: event.model,
        inputTokens: u.inputTokens,
        outputTokens: u.outputTokens,
        cacheCreationInputTokens: u.cacheCreationInputTokens,
        cacheReadInputTokens: u.cacheReadInputTokens,
        cachedInputTokens: 0,
        // StatusLine current_usage exposes aggregate output tokens, not a
        // separate thinking/response split. Preserve the exact total instead
        // of inventing a breakdown.
        reasoningTokens: 0,
        webSearchRequests: 0,
        costUSD,
        tools: [],
        bashCommands: [],
        timestamp: event.at,
        speed: 'standard',
        deduplicationKey: dedupKey,
        userMessage: '',
        sessionId: event.conversationId,
        project: source.project,
      })
    }
  }

  return results
}

export function shouldReparseAntigravitySource(path: string, cachedTurnCount: number): boolean {
  if (cachedTurnCount === 0) return true
  if (cacheStates.get(currentCacheDir())?.cache.cascades[antigravityCascadeIdFromPath(path)]?.mtimeMs === -1) return true
  return isAntigravityStatusLineEventsPath(path)
}

// Loads the results cache before the session cache decides which sources to
// reparse, so a cascade served from the previous cache version is retried.
export async function preloadAntigravityCache(cacheDir: string): Promise<void> {
  await loadCache(resolve(cacheDir))
}

async function findCascadeSource(cascadeId: string): Promise<SessionSource | null> {
  const sources = await discoverAntigravitySessionSources()
  return sources.find(source => {
    const lower = source.path.replace(/\\/g, '/').toLowerCase()
    return (lower.includes('/.gemini/antigravity-cli/') || lower.includes('/.gemini/antigravity-ide/')) &&
      antigravityCascadeIdFromPath(source.path) === cascadeId
  }) ?? null
}

export async function snapshotAntigravityStatusLinePayload(input: unknown): Promise<boolean> {
  const event = parseStatusLinePayload(input)
  if (!event) return false

  const cascadeId = event.conversationId
  const source = await findCascadeSource(cascadeId)
  if (!source) return false

  const s = await stat(source.path).catch(() => null)
  if (!s) return false

  const cacheDir = currentCacheDir()
  const state = await loadCache(cacheDir)
  const cache = state.cache
  const cached = cache.cascades[cascadeId]
  if (cached && cached.mtimeMs === s.mtimeMs && cached.sizeBytes === s.size && cached.calls.length > 0) {
    return true
  }

  const server = await detectServer(antigravityAppDataDirFromSourcePath(source.path))
  if (!server) return false

  let metadata: GeneratorMetadata[]
  try {
    const modelMap = await getModelMap(server)
    metadata = extractAntigravityGeneratorMetadata(
      await rpc(server, 'GetCascadeTrajectoryGeneratorMetadata', { cascadeId }),
    )
    const userMessage = await extractAntigravityUserPrompt(cascadeId, source.path)
    const snapshotCalls = buildCallsFromGeneratorMetadata(cascadeId, metadata, modelMap, userMessage)
    assignStableTimestamps(snapshotCalls, cached?.calls, new Date(s.mtimeMs).toISOString())
    await keepReplacedCascade(cacheDir, cascadeId, cached, snapshotCalls)
    cache.cascades[cascadeId] = {
      mtimeMs: s.mtimeMs,
      sizeBytes: s.size,
      calls: snapshotCalls,
    }
    state.dirty = true
    await flushCache(undefined, cacheDir)
    return cache.cascades[cascadeId]!.calls.length > 0
  } catch {
    return false
  }
}

function trajectoryMetadataRows(filePath: string): Uint8Array[] {
  if (!filePath.endsWith('.db') || !isSqliteAvailable()) return []
  try {
    const db = openDatabase(filePath)
    try {
      return db.query<{ data: Uint8Array }>('SELECT data FROM trajectory_metadata_blob').flatMap(row => row.data ? [genMetadataDataBytes(row.data)] : [])
    } finally {
      db.close()
    }
  } catch {
    return []
  }
}

/**
 * A file URI's path in the host's form. On Windows a URI with no drive (a
 * conversation recorded on a POSIX system) keeps its POSIX path, which
 * fileURLToPath would reject.
 */
export function antigravityFileUriPath(uri: string | undefined, windows = process.platform === 'win32'): string | undefined {
  if (!uri?.toLowerCase().startsWith('file://')) return undefined
  try {
    return fileURLToPath(uri, { windows })
  } catch {
    if (!windows) return undefined
    try {
      const url = new URL(uri)
      return url.host ? undefined : decodeURIComponent(url.pathname) || undefined
    } catch {
      return undefined
    }
  }
}

// `cwd` only when the conversation recorded the folder, never from a URI found in text.
type AntigravityWorkspace = { path?: string; cwd?: string; branch?: string; fromSteps?: true }

// Conversation metadata: #1 workspaces {#1 folder URI, #2 git root URI,
// #4 branch}, #7 workspace URIs. Without them, an ACP conversation's .meta,
// then the first file:// URI in the metadata or, for a .pb file, the file itself.
async function extractWorkspace(filePath: string): Promise<AntigravityWorkspace> {
  const rows = trajectoryMetadataRows(filePath)
  for (const row of rows) {
    const fields = parseProtoFields(row)
    const workspace = parseProtoFields(protoFieldBytes(firstProtoField(fields, 1)) ?? new Uint8Array())
    const path = antigravityFileUriPath(protoFieldText(firstProtoField(workspace, 1)))
      ?? antigravityFileUriPath(protoFieldText(firstProtoField(workspace, 2)))
      ?? antigravityFileUriPath(protoFieldText(firstProtoField(fields, 7)))
    const branch = protoFieldText(firstProtoField(workspace, 4))
    if (path) return { path, cwd: path, ...(branch ? { branch } : {}) }
  }

  const cwd = await sideAsync(() => antigravitySideData.metaCwd(filePath))
  if (cwd) return { path: cwd, cwd }

  let text = rows.map(row => protoTextDecoder.decode(row)).join(' ')
  if (!text) {
    try {
      text = await readFile(filePath, 'utf-8')
    } catch {
      return {}
    }
  }

  const match = text.match(/file:\/\/\/[^\x00-\x1F\x7F"'\s]+/i)
  return match ? { path: antigravityFileUriPath(match[0]) } : {}
}

/**
 * A helper conversation's link to the one that started it: metadata #5 names
 * the parent and #8 holds the helper's spec. A fork (spec #11) or a
 * battle-mode copy (#16) copies its parent's history and gets no link. A
 * conversation whose file cannot be read takes the summary store's parent
 * (not for a battle arm), else the conversation whose helper list names it.
 */
export function antigravityLineageForSource(filePath: string): SessionLineage | undefined {
  const rows = trajectoryMetadataRows(filePath)
  for (const row of rows) {
    const fields = parseProtoFields(row)
    const parent = protoFieldText(firstProtoField(fields, 5))
    const spec = protoFieldBytes(firstProtoField(fields, 8))
    if (!parent || !spec) continue
    if (protoFlag(firstProtoField(parseProtoFields(spec), 11)) || protoFlag(firstProtoField(fields, 16))) return undefined
    return { parentSessionId: parent, role: 'child', evidence: 'provider-recorded' }
  }
  if (rows.length > 0) return undefined
  const id = antigravityCascadeIdFromPath(filePath)
  const parent = side(() => antigravitySideData.summary(filePath)?.parent) ?? side(() => antigravitySideData.listedParent(filePath, id))
  return parent && parent !== id ? { parentSessionId: parent, role: 'child', evidence: 'provider-recorded' } : undefined
}

function antigravityTitleForSource(filePath: string): string | undefined {
  return side(() => antigravitySideData.summary(filePath)?.title)
}

type SummaryRow = { title?: string; parent?: string }

const CONVERSATION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const SUMMARY_COLUMNS: Record<string, string> = { title: 'title', parent_conversation_id: 'parent_conversation_id', battle_id: 'battle_id', raw_summary: 'substr(raw_summary, 1, 4096)' }

// Read once per parse pass (resetAntigravitySideData): every app folder
// discovery reads, each summary store and each helper list index.
const sideMemo: { folders?: { home: string; list: string[] }; stores: Map<string, Map<string, SummaryRow> | null>; listed: Map<string, Map<string, string>> } = { stores: new Map(), listed: new Map() }

export function resetAntigravitySideData(): void {
  sideMemo.folders = undefined
  sideMemo.stores.clear()
  sideMemo.listed.clear()
}

// The conversation's own app folder first, then every other one discovery reads.
function appFolders(filePath: string): string[] {
  if (sideMemo.folders?.home !== homedir()) sideMemo.folders = { home: homedir(), list: conversationRoots().map(root => dirname(root.dir)) }
  return [...new Set([dirname(dirname(filePath)), ...sideMemo.folders.list])]
}

// An app folder's summary store (conversation_summaries.db beside
// `conversations`), one row per conversation. Only conversation_id is required;
// a column that is missing or holds another type gives nothing. The title is
// `title`, else the generated title in raw_summary #1, trimmed and capped like
// a Claude Code title; the parent is kept only when it looks like a
// conversation id and the row is no battle-mode arm. Opened read-only and never
// copied: a store that cannot be read in place reads as absent.
function summaryStore(folder: string): Map<string, SummaryRow> | null {
  const path = join(folder, 'conversation_summaries.db')
  const memo = sideMemo.stores.get(path)
  if (memo !== undefined) return memo
  let rows: Map<string, SummaryRow> | null = null
  if (isSqliteAvailable() && existsSync(path)) {
    try {
      const db = openDatabase(path, { copy: false })
      try {
        const columns = db.query<{ name: unknown }>('PRAGMA table_info(conversation_summaries)')
          .flatMap(({ name }) => typeof name === 'string' && ownValue(SUMMARY_COLUMNS, name) ? [`${SUMMARY_COLUMNS[name]} AS ${name}`] : [])
        rows = new Map()
        for (const row of db.query<Record<string, unknown>>(`SELECT ${['conversation_id', ...columns].join(', ')} FROM conversation_summaries`)) {
          if (typeof row['conversation_id'] !== 'string') continue
          const raw = row['raw_summary']
          const title = (typeof row['title'] === 'string' ? row['title'].trim() : '')
            || (raw instanceof Uint8Array ? protoFieldText(firstProtoField(parseProtoFields(raw), 1))?.trim() : undefined)
          const parent = row['parent_conversation_id']
          const battle = row['battle_id']
          rows.set(row['conversation_id'], {
            ...(title ? { title: flatString(title.slice(0, 200)) } : {}),
            ...(typeof parent === 'string' && CONVERSATION_ID.test(parent) && !(typeof battle === 'string' && battle) ? { parent } : {}),
          })
        }
      } finally {
        db.close()
      }
    } catch {
      rows = null
    }
  }
  sideMemo.stores.set(path, rows)
  return rows
}

// The row of the first app folder whose store holds the conversation (ids are unique across them).
function summaryRow(filePath: string): SummaryRow | undefined {
  const id = antigravityCascadeIdFromPath(filePath)
  for (const folder of appFolders(filePath)) {
    const row = summaryStore(folder)?.get(id)
    if (row) return row
  }
  return undefined
}

// brain/<parent>/.system_generated/subagents/<helper>.json names the helper a
// conversation started, in any app folder: indexed once per folder, and the
// one file a helper's id points at is read to confirm it.
function listedParent(filePath: string, id: string): string | undefined {
  for (const folder of appFolders(filePath)) {
    const brain = join(folder, 'brain')
    let index = sideMemo.listed.get(brain)
    if (!index) {
      index = new Map()
      let parents: string[] = []
      try {
        parents = readdirSync(brain)
      } catch { /* no brain folder */ }
      for (const parent of parents) {
        if (!CONVERSATION_ID.test(parent)) continue
        let files: string[]
        try {
          files = readdirSync(join(brain, parent, '.system_generated', 'subagents'))
        } catch {
          continue
        }
        for (const file of files) if (file.endsWith('.json') && !index.has(file.slice(0, -5))) index.set(file.slice(0, -5), parent)
      }
      sideMemo.listed.set(brain, index)
    }
    const parent = index.get(id)
    if (!parent) continue
    try {
      const listed = JSON.parse(readFileSync(join(brain, parent, '.system_generated', 'subagents', `${id}.json`), 'utf-8')) as { conversationId?: unknown }
      if (listed?.conversationId === id) return parent
    } catch { /* unreadable */ }
  }
  return undefined
}

// An ACP conversation keeps its working directory in <id>.meta beside it.
async function metaCwd(filePath: string): Promise<string | undefined> {
  if (!/\.db$/i.test(filePath)) return undefined
  const { cwd } = JSON.parse(await readFile(filePath.replace(/\.db$/i, '.meta'), 'utf-8')) as { cwd?: unknown }
  return typeof cwd === 'string' && cwd ? cwd : undefined
}

// parent_references #5: 2 fork, 3 battle mode, 6 helper fork.
const COPY_REFERENCE_TYPES = new Set([2, 3, 6])

type CopyOrigin = { id: string; forkAt?: number }

/**
 * Conversations this one names as its parent (metadata #5) or is recorded as
 * a fork or battle copy of (parent_references #5 type, #6 conversation id,
 * #2 the step it was copied at).
 */
function antigravityCopyOrigin(filePath: string): CopyOrigin[] | undefined {
  const origins = new Map<string, CopyOrigin>()
  for (const row of trajectoryMetadataRows(filePath)) {
    const parent = protoFieldText(firstProtoField(parseProtoFields(row), 5))
    if (parent) origins.set(parent, { id: parent })
  }
  if (filePath.endsWith('.db') && isSqliteAvailable()) {
    try {
      const db = openDatabase(filePath)
      try {
        for (const row of db.query<{ data: Uint8Array | string | null }>('SELECT data FROM parent_references')) {
          if (!row.data) continue
          const fields = parseProtoFields(genMetadataDataBytes(row.data))
          const id = protoFieldText(firstProtoField(fields, 6))
          if (!id || !COPY_REFERENCE_TYPES.has(Number(firstProtoField(fields, 5)?.value ?? 0n))) continue
          const forkAt = firstProtoField(fields, 2)?.value
          if (origins.get(id)?.forkAt === undefined) origins.set(id, { id, ...(forkAt !== undefined ? { forkAt: Number(forkAt) } : {}) })
        }
      } finally {
        db.close()
      }
    } catch { /* no parent_references table */ }
  }
  return origins.size > 0 ? [...origins.values()] : undefined
}

function cachedUsageSignature(usage: CachedCall['usage']): string {
  return [usage.inputTokens, usage.outputTokens, usage.reasoningTokens, usage.cacheReadInputTokens, usage.cacheCreationInputTokens].join(':')
}

function copyOrigins(value: unknown): CopyOrigin[] {
  if (!Array.isArray(value)) return []
  return value.filter((origin): origin is CopyOrigin => typeof origin?.id === 'string' && (origin.forkAt === undefined || typeof origin.forkAt === 'number'))
}

/**
 * A fork or battle copy starts as a copy of its parent's database, so one
 * generation can sit in several conversations under the same response id. It
 * counts once: in the holder that names no other holder as its parent, then
 * in the earliest record, then in the smaller conversation id. A compaction
 * step the copy holds from before its fork point is the parent's; without a
 * fork point, one the parent holds at the same step with the same usage is.
 * A .pb conversation's call whose response id a database holds counts in the
 * database: the .pb may only be served from an older cache and never re-read.
 * Returns the keys of every copy.
 */
function antigravityCopiedCallKeys(files: ReadonlyArray<[string, CachedFile]>): Set<string> {
  type Holder = { id: string; key: string; at: number; parents: Set<string> }
  const byResponse = new Map<string, Holder[]>()
  // Calls a conversation holds at a step of its own (compactions, failed prompts), by key suffix.
  const compactions = new Map<string, Map<string, { step: number; usage: string }>>()
  const conversations = files.filter(([path]) => path.toLowerCase().endsWith('.db'))
  for (const [path, file] of conversations) {
    const id = antigravityCascadeIdFromPath(path)
    const prefix = `antigravity:${id}:`
    const parents = new Set(copyOrigins(file.copyOrigin).map(origin => origin.id))
    for (const turn of file.turns) {
      for (const call of turn.calls) {
        if (!call.deduplicationKey.startsWith(prefix)) continue
        const responseId = call.deduplicationKey.slice(prefix.length)
        const stepped = /^(?:checkpoint|failed):(\d+)$/.exec(responseId)
        if (stepped) {
          const steps = compactions.get(id) ?? new Map<string, { step: number; usage: string }>()
          steps.set(responseId, { step: Number(stepped[1]), usage: cachedUsageSignature(call.usage) })
          compactions.set(id, steps)
          continue
        }
        // Without a response id the key holds the row index.
        if (/^\d+$/.test(responseId)) continue
        const at = Date.parse(call.timestamp)
        const holders = byResponse.get(responseId) ?? []
        holders.push({ id, key: call.deduplicationKey, at: Number.isNaN(at) ? Infinity : at, parents })
        byResponse.set(responseId, holders)
      }
    }
  }
  const copies = new Set<string>()
  for (const holders of byResponse.values()) {
    if (new Set(holders.map(holder => holder.id)).size < 2) continue
    const roots = holders.filter(holder => !holders.some(other => other.id !== holder.id && holder.parents.has(other.id)))
    const winner = (roots.length > 0 ? roots : holders)
      .sort((a, b) => (a.at === b.at ? 0 : a.at - b.at) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0]!
    for (const holder of holders) if (holder.id !== winner.id) copies.add(holder.key)
  }
  for (const [path, file] of files) {
    if (!path.toLowerCase().endsWith('.pb')) continue
    const id = antigravityCascadeIdFromPath(path)
    const prefix = `antigravity:${id}:`
    for (const turn of file.turns) {
      for (const call of turn.calls) {
        if (!call.deduplicationKey.startsWith(prefix)) continue
        if (byResponse.get(call.deduplicationKey.slice(prefix.length))?.some(holder => holder.id !== id)) copies.add(call.deduplicationKey)
      }
    }
  }
  for (const [path, file] of conversations) {
    const id = antigravityCascadeIdFromPath(path)
    for (const [suffix, { step, usage }] of compactions.get(id) ?? []) {
      for (const origin of copyOrigins(file.copyOrigin)) {
        if (origin.id === id || !conversations.some(([other]) => antigravityCascadeIdFromPath(other) === origin.id)) continue
        const inherited = origin.forkAt !== undefined ? step < origin.forkAt : compactions.get(origin.id)?.get(suffix)?.usage === usage
        if (inherited) copies.add(`antigravity:${id}:${suffix}`)
      }
    }
  }
  return copies
}

function sanitizeProject(path: string): string {
  return basename(path.replace(/\\/g, '/'))
}

// A path the tool recorded, read the POSIX way when it starts with `/` and the
// Windows way otherwise, on every host. Null when it is not absolute.
function recordedPath(path: string): { flavour: typeof posix; parts: string[]; key: string[] } | null {
  const flavour = path.startsWith('/') ? posix : win32
  if (!flavour.isAbsolute(path) || (flavour === win32 && !/^([A-Za-z]:[\\/]|[\\/]{2})/.test(path))) return null
  const parts = path.split(flavour === posix ? '/' : /[\\/]/).filter((part, i) => i === 0 || part)
  return { flavour, parts, key: flavour === posix ? parts : parts.map(part => part.toLowerCase()) }
}

const inside = (path: NonNullable<ReturnType<typeof recordedPath>>, folder: NonNullable<ReturnType<typeof recordedPath>>) =>
  path.flavour === folder.flavour && folder.key.every((part, i) => path.key[i] === part)

/**
 * The folder of a conversation that records none: the command folder its
 * shell steps name most often (the first one on a tie), else the deepest
 * folder holding every file its edit and write steps name, else every file its
 * read steps name. Paths under the tool's own folders (~/.gemini and every app
 * folder, which hold its brain and artifacts) are passed over, and a root, a
 * drive or share root, the home folder or a folder above it is no project:
 * the next most frequent command folder is taken instead, then the files.
 */
function folderFromSteps(calls: readonly ParsedProviderCall[], filePath: string): string | undefined {
  const own = [join(homedir(), '.gemini'), ...appFolders(filePath)].flatMap(folder => recordedPath(folder) ?? [])
  const usable = (path: string | undefined) => {
    const read = path ? recordedPath(path) : null
    return read && !own.some(folder => inside(read, folder)) ? read : null
  }
  const home = recordedPath(homedir())
  type Recorded = NonNullable<ReturnType<typeof recordedPath>>
  const project = (folder: Recorded) => {
    const root = folder.parts.length <= 1 || (folder.flavour === win32 && folder.parts[0] === '' && folder.parts.length <= 3)
    return !root && !(home && inside(home, folder))
  }
  const tools = calls.flatMap(call => (call.toolSequence ?? []).flat())
  // Each command folder by its parts, with the first spelling seen and its count.
  const counts = new Map<string, { path: string; n: number }>()
  for (const tool of tools) {
    const cwd = tool.tool === 'Bash' ? usable(tool.cwd) : null
    if (!cwd || !project(cwd)) continue
    const key = cwd.key.join('/')
    const seen = counts.get(key) ?? { path: tool.cwd!, n: 0 }
    seen.n++
    counts.set(key, seen)
  }
  if (counts.size > 0) return [...counts.values()].reduce((best, next) => (next.n > best.n ? next : best)).path
  const files = (kinds: ReadonlySet<string>) => tools.flatMap(tool => (kinds.has(tool.tool) && usable(tool.file)) || [])
  const named = files(EDITED_TOOLS)
  const list = named.length > 0 ? named : files(READ_TOOLS)
  const first = list[0]
  if (!first || list.some(path => path.flavour !== first.flavour)) return undefined
  let depth = first.parts.length - 1
  for (const path of list) {
    const limit = Math.min(depth, path.parts.length - 1)
    depth = 0
    while (depth < limit && path.key[depth] === first.key[depth]) depth++
  }
  const common = { ...first, parts: first.parts.slice(0, depth), key: first.key.slice(0, depth) }
  if (depth === 0 || !project(common)) return undefined
  // A share path (\\server\share) keeps both of its leading separators.
  return (first.flavour === win32 && common.parts[0] === '' ? '\\' : '') + common.parts.join(first.flavour.sep)
}

const EDITED_TOOLS: ReadonlySet<string> = new Set(['Edit', 'Write'])
const READ_TOOLS: ReadonlySet<string> = new Set(['Read'])

// A conversation that records no folder is placed by its steps (folderFromSteps).
function placedBySteps(workspace: AntigravityWorkspace, calls: readonly ParsedProviderCall[], filePath: string): AntigravityWorkspace {
  if (workspace.cwd) return workspace
  const folder = side(() => antigravitySideData.folderFromSteps(calls, filePath))
  return folder ? { ...workspace, path: folder, fromSteps: true } : workspace
}

function applyAntigravityProject(call: ParsedProviderCall, source: SessionSource, workspace: AntigravityWorkspace): void {
  if (workspace.branch) call.gitBranch = workspace.branch
  if (workspace.cwd) call.workingDirectory = workspace.cwd
  if (workspace.fromSteps) call.projectFromSteps = true
  else delete call.projectFromSteps
  const projectPath = workspace.path
  if (projectPath) {
    call.projectPath = projectPath
    call.project = sanitizeProject(projectPath)
    return
  }

  call.project = source.project
}

// gen_metadata rows and RPC entries without a real ChatStartMetadata.created_at
// carry no per-call timestamp. Left empty, those calls are dropped by the
// date-range filters in parser.ts (`if (!callTs) continue`), so each needs a
// fallback. The fallback must be *stable* across file rewrites: the generic
// session-cache persists whatever timestamp is emitted, and a non-durable
// source is cleared and reparsed whenever its mtime changes, so stamping the
// current mtime on every reparse would retro-date the whole session forward.
//
// assignStableTimestamps carries forward the timestamp already recorded for a
// dedup key (its first-seen time, held in the durable Antigravity cache) and
// only falls back to the current file mtime for genuinely new calls. Real
// timestamps (created_at) are preserved untouched. This runs on the fresh-parse
// paths whose result is written back to the cache.
function assignStableTimestamps(
  calls: ParsedProviderCall[],
  priorCalls: readonly ParsedProviderCall[] | undefined,
  firstSeenTimestamp: string,
): void {
  const priorByKey = new Map<string, string>()
  for (const prior of priorCalls ?? []) {
    if (prior.timestamp) priorByKey.set(prior.deduplicationKey, prior.timestamp)
  }
  for (const call of calls) {
    if (call.timestamp) continue
    call.timestamp = priorByKey.get(call.deduplicationKey) ?? firstSeenTimestamp
  }
}

// Emit-time safety net for cache-hit / cached-fallback paths, where the calls
// already carry stable timestamps from a prior parse. Applied to a copy so the
// cache is never mutated; only fills a still-empty timestamp defensively.
function withFallbackTimestamp(call: ParsedProviderCall, fallbackTimestamp: string): ParsedProviderCall {
  return call.timestamp ? call : { ...call, timestamp: fallbackTimestamp }
}

function createParser(source: SessionSource, seenKeys: Set<string>): SessionParser {
  return {
    async *parse(): AsyncGenerator<ParsedProviderCall> {
      if (isAntigravityStatusLineEventsPath(source.path)) {
        for (const call of await parseStatusLineCalls(source, seenKeys)) {
          seenKeys.add(call.deduplicationKey)
          yield call
        }
        return
      }

      const cascadeId = antigravityCascadeIdFromPath(source.path)
      const state = await loadCache(currentCacheDir())
      const cache = state.cache

      const s = await stat(source.path).catch(() => null)
      if (!s) return

      const workspace = await extractWorkspace(source.path)
      const fallbackTimestamp = new Date(s.mtimeMs).toISOString()

      const cached = cache.cascades[cascadeId]
      if (cached && cached.mtimeMs === s.mtimeMs && cached.sizeBytes === s.size && cached.calls.length > 0) {
        const placed = placedBySteps(workspace, cached.calls, source.path)
        for (const call of cached.calls) {
          applyAntigravityProject(call, source, placed)
          if (seenKeys.has(call.deduplicationKey)) continue
          seenKeys.add(call.deduplicationKey)
          yield withFallbackTimestamp(call, fallbackTimestamp)
        }
        return
      }

      const sqliteResults = await parseSqliteGenMetadataCalls(source.path, cascadeId)
      if (sqliteResults.length > 0) {
        assignStableTimestamps(sqliteResults, cached?.calls, fallbackTimestamp)
        const placed = placedBySteps(workspace, sqliteResults, source.path)
        for (const call of sqliteResults) {
          applyAntigravityProject(call, source, placed)
        }

        await keepReplacedCascade(currentCacheDir(), cascadeId, cached, sqliteResults)
        cache.cascades[cascadeId] = {
          mtimeMs: s.mtimeMs,
          sizeBytes: s.size,
          calls: sqliteResults,
        }
        state.dirty = true

        for (const call of sqliteResults) {
          if (seenKeys.has(call.deduplicationKey)) continue
          seenKeys.add(call.deduplicationKey)
          yield call
        }
        return
      }

      const server = await detectServer(antigravityAppDataDirFromSourcePath(source.path))
      if (!server) {
        const fallback = cached ?? (source.path.toLowerCase().endsWith('.pb')
          ? await adoptPreviousVersionCascade(currentCacheDir(), state, cascadeId)
          : undefined)
        if (fallback) {
          for (const call of fallback.calls) {
            applyAntigravityProject(call, source, workspace)
            if (seenKeys.has(call.deduplicationKey)) continue
            seenKeys.add(call.deduplicationKey)
            yield withFallbackTimestamp(call, fallbackTimestamp)
          }
        }
        return
      }

      const modelMap = await getModelMap(server)

      let metadata: GeneratorMetadata[]
      try {
        metadata = extractAntigravityGeneratorMetadata(
          await rpc(server, 'GetCascadeTrajectoryGeneratorMetadata', { cascadeId }),
        )
      } catch {
        if (cached) {
          for (const call of cached.calls) {
            applyAntigravityProject(call, source, workspace)
            if (seenKeys.has(call.deduplicationKey)) continue
            seenKeys.add(call.deduplicationKey)
            yield withFallbackTimestamp(call, fallbackTimestamp)
          }
        }
        return
      }

      const userMessage = await extractAntigravityUserPrompt(cascadeId, source.path)
      const results = buildCallsFromGeneratorMetadata(cascadeId, metadata, modelMap, userMessage)
      assignStableTimestamps(results, cached?.calls, fallbackTimestamp)
      for (const call of results) {
        applyAntigravityProject(call, source, workspace)
      }

      await keepReplacedCascade(currentCacheDir(), cascadeId, cached, results)
      cache.cascades[cascadeId] = {
        mtimeMs: s.mtimeMs,
        sizeBytes: s.size,
        calls: results,
      }
      state.dirty = true

      for (const call of results) {
        if (seenKeys.has(call.deduplicationKey)) continue
        seenKeys.add(call.deduplicationKey)
        yield call
      }
    },
  }
}

const modelDisplayNames: Record<string, string> = {
  'gemini-pro-agent': 'Gemini Pro',
  'gemini-3-pro': 'Gemini 3 Pro',
  'gemini-3.1-pro-high': 'Gemini 3.1 Pro',
  'gemini-3.1-pro-low': 'Gemini 3.1 Pro (Low)',
  'gemini-3-flash': 'Gemini 3 Flash',
  'gemini-3-flash-agent': 'Gemini 3 Flash',
  'gemini-3.5-flash': 'Gemini 3.5 Flash',
  'gemini-3.5-flash-high': 'Gemini 3.5 Flash',
  'gemini-3.5-flash-medium': 'Gemini 3.5 Flash',
  'gemini-3.5-flash-low': 'Gemini 3.5 Flash',
  'Gemini 3.5 Flash (High)': 'Gemini 3.5 Flash',
  'Gemini 3.5 Flash (Medium)': 'Gemini 3.5 Flash',
  'Gemini 3.5 Flash (Low)': 'Gemini 3.5 Flash',
  'gemini-3.8-flash': 'Gemini 3.8 Flash',
  'gemini-3.8-flash-high': 'Gemini 3.8 Flash',
  'gemini-3.8-flash-medium': 'Gemini 3.8 Flash',
  'gemini-3.8-flash-low': 'Gemini 3.8 Flash',
  'gemini-3.1-flash-image': 'Gemini 3.1 Flash',
  'gemini-3.1-flash-lite': 'Gemini 3.1 Flash Lite',
  'claude-opus-4-6-thinking': 'Opus 4.6',
  'claude-sonnet-4-6': 'Sonnet 4.6',
}

export function createAntigravityProvider(): Provider {
  return {
    name: 'antigravity',
    displayName: 'Antigravity',

    modelDisplayName(model: string): string {
      return ownValue(modelDisplayNames, model) ?? model
    },

    toolDisplayName(rawTool: string): string {
      return normalizeAntigravityToolCall(rawTool)
    },

    async probeRoots(): Promise<ProbeRoot[]> {
      // The summary stores (and the WAL a running app writes them through) hold
      // titles and helper links, so a change to one must count as new data.
      // The brain folders are left out: they change far more often than links do.
      const stores = [...new Set(conversationRoots().map(root => join(dirname(root.dir), 'conversation_summaries.db')))]
      return [
        ...conversationRoots().map(root => ({ path: root.dir, label: 'conversations' })),
        ...stores.flatMap(store => [{ path: store, label: 'summaries' }, { path: `${store}-wal`, label: 'summaries' }]),
        { path: getAntigravityStatusLineEventsPath(), label: 'statusline' },
      ]
    },

    async discoverSessions(): Promise<SessionSource[]> {
      return discoverAntigravitySessionSources()
    },

    createSessionParser(source: SessionSource, seenKeys: Set<string>): SessionParser {
      return createParser(source, seenKeys)
    },

    copyOrigin: antigravityCopyOrigin,
    sessionTitle: antigravityTitleForSource,
    copiedCallKeys: antigravityCopiedCallKeys,

    async sessionView(session, stored) {
      return (await import('./antigravity-session-why.js')).antigravitySessionWhy(session, stored)
    },
  }
}

export async function flushAntigravityCache(liveCascadeIds?: Set<string>, cacheDir?: string): Promise<void> {
  await flushCache(liveCascadeIds, cacheDir ? resolve(cacheDir) : currentCacheDir())
}

export const antigravity = createAntigravityProvider()
