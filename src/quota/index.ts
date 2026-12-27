// Provider capacity readers for `codeburn quota`.
//
// These adapters were ported from the Electron desktop app's copies under
// `app/electron/quota/*.ts`, which remain the origin and are still what the
// desktop app runs. They are deliberately left untouched by this change; the
// two trees will be deduped in a follow-up once every surface reads the CLI.

import { existsSync } from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'

import { textWidth, wrap as wrapText } from '../terminal/draw/text.js'
import { renderTable, tableWidth, terminalWidth, wrapLines, type TableColumn } from '../text-table.js'
import { filterProjectsByClaudeConfigSource, parseAllSessions } from '../parser.js'
import { getClaudeConfigDirs, type ClaudeConfigSource } from '../providers/claude.js'
import { buildPeriodData } from '../usage-aggregator.js'
import { readIdentityLog, recordClaudePlan } from '../claude-identity.js'
import { readConfig } from '../config.js'
import { accountLabel, accountName, claudeAccounts, cleanLabel, signedInMarker, tilde } from './accounts.js'
import { fetchAntigravityQuota } from './antigravity.js'
import { fetchClaudeQuota } from './claude.js'
import { fetchClinePassQuota } from './clinepass.js'
import { fetchCodexQuota } from './codex.js'
import { fetchCommandCodeQuota } from './commandcode.js'
import { copilotConfigDirs, fetchCopilotQuota } from './copilot.js'
import { fetchCursorQuota, type CursorKeychainReader } from './cursor.js'
import { fetchDevinQuota } from './devin.js'
import { fetchGeminiQuota } from './gemini.js'
import { fetchGrokQuota } from './grok.js'
import { fetchGrokbotQuota, grokbotInstalled } from './grokbot.js'
import { fetchKimiQuota } from './kimi.js'
import { CLAUDE_ACCOUNT_KEY, MAX_READING_AGE_MS, loadLastReadings, lockLastReadings, saveLastReadings, toLastReading, type LastReading } from './last-reading.js'
import { KEYCHAIN_TIMEOUT_MS, readKeychainPassword, type KeychainOutcome } from './security.js'
import { footerHasStep, type ProviderName, type QuotaProvider } from './types.js'
import type { DateRange } from '../types.js'
import { wslHomes } from '../wsl.js'
import { fetchZaiQuota } from './zai.js'
import { fetchZcodeQuota } from './zcode.js'

export type QuotaCommandWindow = { label: string; usedPct: number; resetsAt?: string }

/** A Claude account told apart by the tool's account marker: a hash, never the account id. */
export type ClaudeAccountRef = { id: string; label: string; /** Set when the label is one the person chose. */ named?: true }

/** Why a row has no live reading. Absent on a live row. */
export type QuotaState = 'noLogin' | 'appNotRunning' | 'requestRefused' | 'loginExpired' | 'unreadableAnswer' | 'accessDenied' | 'rejected' | 'unavailable'

export type QuotaCommandProvider = {
  id: ProviderName
  name: string
  available: boolean
  plan?: string
  windows: QuotaCommandWindow[]
  error?: string
  /** Set to 'loginExpired' when the stored login is past its expiry. */
  status?: 'loginExpired'
  state?: QuotaState
  /** What is wrong and what to do, in plain words. */
  message?: string
  /** Provider facts that are not a window, such as Codex's limit-reset credits.
   *  Printed under the provider's rows and carried in `--format json`. */
  notes?: string[]
  /** The last live reading, kept from an earlier run, when this one could not be read live. */
  lastReading?: LastReading
  /** Claude only, once more than one account or folder is known: which account this row is. */
  account?: ClaudeAccountRef
  /** Antigravity only: which source gave the reading. */
  source?: 'cli' | 'local'
}

/** One Claude config directory's entry in the quota payload. Without `--claude-profiles`
 *  only the identity fields are filled in (enough for the dock's settings row); with it,
 *  each directory's own windows and today totals are read. `providers[]` is unchanged
 *  either way. */
export type ClaudeProfileReport = {
  id: string
  label: string
  path: string
  available?: boolean
  plan?: string
  windows?: QuotaCommandWindow[]
  error?: string
  status?: 'loginExpired'
  state?: QuotaState
  message?: string
  today?: ClaudeProfileToday
  lastReading?: LastReading
  account?: ClaudeAccountRef
  notes?: string[]
}

/** A profile's today totals, scoped to that config directory's sessions only.
 *  Mirrors the fields the Capacity Dock's glance bubble already renders. */
export type ClaudeProfileToday = {
  cost: number
  calls: number
  sessions: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
}

/** A Claude account seen live before that no read folder shows now. `state` says whether another
 *  account is known to be signed in, or CodeBurn cannot tell which one is. */
export type RememberedAccount = { id: string; label: string; state: 'otherAccountSignedIn' | 'signedInAccountUnknown'; lastReading: LastReading }

export type QuotaReport = {
  providers: QuotaCommandProvider[]
  claudeProfiles?: ClaudeProfileReport[]
  /** Claude accounts seen live before that no folder is signed in to now, each with its last reading. */
  claudeAccounts?: RememberedAccount[]
}
export type ProviderReader = (signal: AbortSignal, readCursorKeychain: CursorKeychainReader) => Promise<QuotaProvider>

const READERS: { id: ProviderName; name: string; read: ProviderReader }[] = [
  { id: 'claude', name: 'Claude', read: async signal => {
    const configDirs = await getClaudeConfigDirs()
    const configDir = configDirs.find(dir => existsSync(dir)) ?? configDirs[0]
    return withClaudePlan(configDir, (await fetchClaudeQuota({ signal, allowKeychain: true, configDir })).quota)
  } },
  // No keychain for Codex: it would prefer the menubar's read-only cached token
  // over `~/.codex/auth.json`, which this process may refresh and write back.
  { id: 'codex', name: 'Codex', read: async signal => (await fetchCodexQuota({ signal })).quota },
  { id: 'gemini', name: 'Gemini', read: async signal => (await fetchGeminiQuota({ signal })).quota },
  { id: 'copilot', name: 'GitHub Copilot', read: async signal => (await fetchCopilotQuota({ signal })).quota },
  { id: 'antigravity', name: 'Antigravity', read: () => fetchAntigravityQuota() },
  { id: 'kimi', name: 'Kimi', read: async signal => (await fetchKimiQuota({ signal })).quota },
  { id: 'cursor', name: 'Grok Build', read: async (signal, readCursorKeychain) => (await fetchCursorQuota({ signal, allowKeychain: true, readKeychain: readCursorKeychain })).quota },
  { id: 'zai', name: 'Z.ai', read: async signal => (await fetchZaiQuota({ signal })).quota },
  { id: 'zcode', name: 'ZCode', read: async signal => (await fetchZcodeQuota({ signal })).quota },
  { id: 'grok', name: 'Grok Build CLI', read: async signal => (await fetchGrokQuota({ signal })).quota },
  { id: 'grokbot', name: 'Grok Bot', read: async (signal, readCursorKeychain) => (await fetchGrokbotQuota({ signal, allowKeychain: true, readKeychain: readCursorKeychain })).quota },
  { id: 'clinepass', name: 'ClinePass', read: async signal => (await fetchClinePassQuota({ signal })).quota },
  { id: 'devin', name: 'Devin', read: async () => (await fetchDevinQuota()).quota },
  { id: 'commandcode', name: 'Command Code', read: async signal => (await fetchCommandCodeQuota({ signal })).quota },
]

/** What `codeburn quota --provider` takes. */
export const QUOTA_PROVIDER_IDS: string[] = READERS.map(entry => entry.id)

/** Grok Bot is an optional desktop app rather than a signed-in account. With
 *  the app absent its reader would still answer — with the Cursor allowance of
 *  whoever is signed into Cursor, under a Grok Bot label — so the row is left
 *  out entirely. */
export function availableReaders(installed: () => boolean = grokbotInstalled): typeof READERS {
  return READERS.filter(entry => entry.id !== 'grokbot' || installed())
}

// Must cover the slowest documented per-reader allowance - Claude's keychain
// fallback waits up to KEYCHAIN_TIMEOUT_MS for the macOS "Allow" dialog - or
// this outer race aborts a reader that is still legitimately waiting and
// misreports it as disconnected. Derived rather than a separate literal so
// the two cannot drift apart; the margin covers the request itself.
const DEFAULT_TIMEOUT_MS = KEYCHAIN_TIMEOUT_MS + 5_000

function errorFor(quota: QuotaProvider): string | undefined {
  switch (quota.connection) {
    case 'accessDenied':
      return quota.footerLines[0] ?? 'Access to the stored credential was denied.'
    case 'terminalFailure':
      return quota.footerLines[0] ?? 'The provider rejected the request.'
    case 'transientFailure':
      return quota.footerLines[0] ?? 'Temporarily unavailable.'
    default:
      return undefined
  }
}

function toWindows(quota: QuotaProvider): QuotaCommandWindow[] {
  const rows = quota.details.length > 0 ? quota.details : quota.primary ? [quota.primary] : []
  return rows.map(row => ({
    label: row.label,
    usedPct: Math.round(row.percent * 1000) / 10,
    ...(row.resetsAt ? { resetsAt: row.resetsAt } : {}),
  }))
}

const NO_LOGIN: Partial<Record<ProviderName, string>> = {
  antigravity: 'The Antigravity CLI says you are not signed in. Run agy and sign in, then run this again.',
  codex: 'No Codex login found in ~/.codex or in the Codex app. Sign in with Codex, then run this again.',
  gemini: 'No Gemini CLI login found in ~/.gemini. Sign in with the Gemini CLI, then run this again.',
  kimi: 'No Kimi Code login found in ~/.kimi-code. Sign in with Kimi Code, then run this again.',
  cursor: "No Cursor login found in the Cursor app's data on this machine. Sign in to the Cursor app, then run this again.",
  zai: 'No Z.ai API key found in ZAI_API_KEY or in ~/.pi/agent/auth.json. Add one, then run this again.',
  zcode: "No ZCode sign-in found in the ZCode app's data on this machine. Sign in to the ZCode app, then run this again.",
  grok: 'No Grok login found in ~/.grok. Sign in with the Grok CLI, then run this again.',
  grokbot: 'No Cursor login found for Grok Bot. Sign in to the Cursor app with the account Grok Bot uses, then run this again.',
  clinepass: 'No Cline login found in ~/.cline. Sign in with Cline, then run this again.',
  devin: 'No Devin sign-in found in ~/.cache/devin. Run the Devin CLI once to sign in, then run this again.',
  commandcode: 'No Command Code login found in ~/.commandcode. Sign in with Command Code, then run this again.',
}

function noLoginMessage(id: ProviderName, name: string, claudeDir: string | undefined): string {
  if (id === 'claude') {
    const where = tilde(claudeDir ?? os.homedir() + '/.claude')
    return `No Claude Code login found in ${where}${process.platform === 'darwin' ? ' or in the macOS Keychain' : ''}. Sign in with Claude Code, then run this again.`
  }
  if (id === 'copilot') {
    return `No GitHub Copilot login found. CodeBurn looks for the login the Copilot plugin in your editor saves in ${copilotConfigDirs().map(tilde).join(' or ')}. `
      + 'Sign in to Copilot in your editor, then run this again.'
  }
  return NO_LOGIN[id] ?? `No ${name} login found on this machine. Sign in to ${name}, then run this again.`
}

function stateOf(quota: QuotaProvider): QuotaState | undefined {
  if (quota.loginExpired) return 'loginExpired'
  if (quota.reason) return quota.reason
  switch (quota.connection) {
    case 'connected': return undefined
    case 'disconnected': return 'noLogin'
    case 'accessDenied': return 'accessDenied'
    case 'terminalFailure': return 'rejected'
    default: return 'unavailable'
  }
}

function sentence(text: string): string {
  const trimmed = text.trim()
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`
}

/** Tools CodeBurn reaches with an API key rather than a sign-in. */
const KEY_BASED: ReadonlySet<ProviderName> = new Set(['zai', 'commandcode', 'clinepass'])

function messageFor(state: QuotaState, id: ProviderName, name: string, quota: QuotaProvider, claudeDir: string | undefined): string {
  // The adapter's own line says what happened; its desktop wording ("click Retry") gives way to the terminal's.
  const line = quota.footerLines[0]
  const detail = line?.replace(/,? then (click Retry|refresh)\.?$/i, ', then run this again.')
  // A line that already says what to do is printed as it is. Readers tag theirs; an untagged line
  // counts only when it ends in the desktop "then click Retry" or "then refresh" step.
  if (detail && state !== 'noLogin' && (footerHasStep(quota.footerLines) || detail !== line)) return detail
  // Antigravity's signed-out answer is agy's own, replayed for a short while with when it was given.
  if (detail && state === 'noLogin' && id === 'antigravity' && footerHasStep(quota.footerLines)) return detail
  switch (state) {
    case 'noLogin': return noLoginMessage(id, name, claudeDir)
    case 'appNotRunning': return `${name} is not running, or did not answer. Open ${name} and run this command again.`
    case 'requestRefused': return `${name} is running, but it refused CodeBurn's request. Open the ${name} desktop app, whose server CodeBurn can read, and run this command again.`
    case 'loginExpired': return `The ${name} login has expired. Sign in to ${name} again, then run this again.`
    case 'unreadableAnswer': return `${name} answered, but CodeBurn could not understand the answer. Its format may have changed: update CodeBurn and run this again.`
    case 'accessDenied': return `${sentence(detail ?? `CodeBurn was not allowed to read the ${name} login.`)} Run this again and allow access when your system asks.`
    // A sign-in step only when the reader gave no reason of its own: a 4xx with no line is the login.
    case 'rejected':
      if (detail && !KEY_BASED.has(id)) return sentence(detail)
      return `${sentence(detail ?? `${name} turned the request down.`)} ${KEY_BASED.has(id) ? `Check the ${name} API key CodeBurn reads` : `Sign in to ${name} again`}, then run this again.`
    case 'unavailable':
      if (!detail && quota.rateLimited) return `${name} answered that CodeBurn asked too often. Wait a few minutes, then run this again.`
      if (!detail && quota.unauthorized) return `${name} turned down its login, although the login has not expired. Run this again in a minute; if it still fails, sign in to ${name} again.`
      return `${sentence(detail ?? `${name} could not be reached just now.`)} Wait a minute, then run this again.`
  }
}

function timedOutRow(id: ProviderName, name: string): QuotaCommandProvider {
  return { id, name, available: false, windows: [], error: 'Timed out.', state: 'unavailable', message: `${name} did not answer in time. Run this again in a moment.` }
}

export function toCommandProvider(id: ProviderName, name: string, quota: QuotaProvider, claudeDir?: string): QuotaCommandProvider {
  const error = errorFor(quota)
  // errorFor() only surfaces footerLines on a non-connected state; a connected
  // read (e.g. Grok Bot's "this is the Cursor account's allowance" disclosure)
  // still needs its first line said out loud so it isn't shown as fact-free.
  const baseNotes = quota.notes ?? []
  const footerNote =
    quota.connection === 'connected' && quota.footerLines.length > 0 ? quota.footerLines[0] : undefined
  const notes = [
    ...baseNotes,
    ...(footerNote && !baseNotes.includes(footerNote) ? [footerNote] : []),
  ]
  const windows = toWindows(quota)
  const state = stateOf(quota)
  return {
    id,
    name,
    available: quota.connection === 'connected',
    ...(quota.planLabel ? { plan: quota.planLabel } : {}),
    windows,
    ...(error ? { error } : {}),
    ...(quota.loginExpired ? { status: 'loginExpired' as const } : {}),
    ...(state ? { state, message: messageFor(state, id, name, quota, claudeDir) } : {}),
    ...(notes.length ? { notes } : {}),
    ...(quota.source ? { source: quota.source } : {}),
  }
}

/** Reads one config directory's own quota from its `<dir>/.credentials.json`, falling back
 *  on macOS to that directory's own Keychain item. WSL credential aggregation is off
 *  because every WSL home is its own config source. */
function readClaudeProfile(source: ClaudeConfigSource, signal: AbortSignal): Promise<QuotaProvider> {
  return fetchClaudeQuota({
    signal,
    configDir: source.path,
    wslCredentialPaths: () => [],
    allowKeychain: true,
  }).then(result => withClaudePlan(source.path, result.quota))
}

async function withClaudePlan(configDir: string | undefined, quota: QuotaProvider): Promise<QuotaProvider> {
  if (configDir && quota.planLabel) await recordClaudePlan(configDir, quota.planLabel).catch(() => {})
  return quota
}

/** Each config directory's own today totals from one Claude-only parse of today's range
 *  (cache-backed), filtered per source id like the menubar's per-config payloads. Claude
 *  Desktop sessions belong to no config directory and match no source id. An empty map
 *  means "no answer" (parse failed), which leaves the rows without today — zeros are a
 *  real answer and only a successful parse may report them. */
export async function claudeTodayBySource(sources: ClaudeConfigSource[]): Promise<Map<string, ClaudeProfileToday>> {
  const now = new Date()
  const range: DateRange = { start: new Date(now.getFullYear(), now.getMonth(), now.getDate()), end: now }
  const projects = await parseAllSessions(range, 'claude').catch(() => null)
  const bySource = new Map<string, ClaudeProfileToday>()
  if (projects === null) return bySource
  for (const source of sources) {
    const data = buildPeriodData('Today', filterProjectsByClaudeConfigSource(projects, source.id))
    bySource.set(source.id, {
      cost: data.cost,
      calls: data.calls,
      sessions: data.sessions,
      inputTokens: data.inputTokens,
      outputTokens: data.outputTokens,
      cacheReadTokens: data.cacheReadTokens,
      cacheWriteTokens: data.cacheWriteTokens,
    })
  }
  return bySource
}

function toProfileRow(source: ClaudeConfigSource, quota: QuotaProvider | 'timeout'): ClaudeProfileReport {
  const row: QuotaCommandProvider = quota === 'timeout'
    ? timedOutRow('claude', 'Claude')
    : toCommandProvider('claude', 'Claude', quota, source.path)
  return {
    id: source.id,
    label: source.label,
    path: source.path,
    available: row.available,
    ...(row.plan ? { plan: row.plan } : {}),
    windows: row.windows,
    ...(row.error ? { error: row.error } : {}),
    ...(row.status ? { status: row.status } : {}),
    ...(row.state ? { state: row.state, message: row.message } : {}),
  }
}

export async function collectQuota(options: {
  readers?: { id: ProviderName; name: string; read: ProviderReader }[]
  timeoutMs?: number
  /** 'list' (default): identity only, no per-directory reads or parse. 'full': read each
   *  directory's own windows and today. The Windows dock passes 'full' only while its
   *  claudeProfiles preference is 'separate', so a combined rail costs nothing extra.
   *  'none': no Claude folder is looked for, for a run that reads another provider alone. */
  claudeProfileDetail?: 'none' | 'list' | 'full'
  /** Overridable so tests can pin the profile windows without credentials. */
  claudeProfileReader?: (source: ClaudeConfigSource, signal: AbortSignal) => Promise<QuotaProvider>
  /** Overridable so tests can answer today totals without a parse. */
  claudeToday?: (sources: ClaudeConfigSource[]) => Promise<Map<string, ClaudeProfileToday>>
  /** Keep each live reading in the cache folder and show the kept one when a live read fails. */
  remember?: boolean
  now?: () => Date
} = {}): Promise<QuotaReport> {
  const readers = options.readers ?? availableReaders()
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const detail = options.claudeProfileDetail ?? 'list'
  // Profiles exist only when two or more config directories are really on disk; a missing
  // directory in CLAUDE_CONFIG_DIRS is not a profile.
  const discovered = detail === 'none' ? [] : await claudeAccounts().catch(() => [])
  const sources = discovered.filter(source => existsSync(source.path))
  const profileSources = sources.length > 1 ? sources : []
  const firstSource = sources[0] ?? discovered[0]
  // The claude row may come from a login inside WSL instead, and then stands for no directory.
  const mayBeWslLogin = firstSource !== undefined && wslHomes().map(home => join(home, '.claude'))
    .some(dir => dir !== firstSource.path && existsSync(join(dir, '.credentials.json')))
  const rowSource = mayBeWslLogin ? undefined : firstSource
  // The claude row reads the first directory on disk, so that directory's profile is the
  // claude row itself.
  const claudeRowSource = profileSources.find(source => source === rowSource)
  const loginsBefore = new Map(await Promise.all(discovered.map(async ({ path }) => [path, await signedInMarker(path)] as const)))
  // Cursor and Grok Bot open the same Cursor session in one run: one keychain read, one prompt.
  let cursorKeychain: Promise<KeychainOutcome> | undefined
  const readCursorKeychain: CursorKeychainReader = (service, accounts) =>
    (cursorKeychain ??= readKeychainPassword(service, accounts))
  const providersTask = Promise.all(readers.map(async entry => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    const timedOut = new Promise<'timeout'>(resolve => { controller.signal.addEventListener('abort', () => resolve('timeout')) })
    try {
      const quota = await Promise.race([entry.read(controller.signal, readCursorKeychain), timedOut])
      if (quota === 'timeout') {
        return timedOutRow(entry.id, entry.name)
      }
      return toCommandProvider(entry.id, entry.name, quota, entry.id === 'claude' ? firstSource?.path : undefined)
    } finally {
      clearTimeout(timer)
    }
  }))
  const profilesTask: Promise<{ rows: ClaudeProfileReport[]; today: Map<string, ClaudeProfileToday> } | undefined> = profileSources.length === 0
    ? Promise.resolve(undefined)
    : (async () => {
      if (detail === 'list') {
        return { rows: profileSources.map(({ id, label, path }) => ({ id, label, path })), today: new Map() }
      }
      // The claude row's own profile reuses its result instead of a second request and (on
      // macOS) a second Keychain read.
      const reuseClaudeRow = readers.some(entry => entry.id === 'claude')
      const toRead = reuseClaudeRow && claudeRowSource
        ? profileSources.filter(source => source !== claudeRowSource)
        : profileSources
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      const timedOut = new Promise<'timeout'>(resolve => { controller.signal.addEventListener('abort', () => resolve('timeout')) })
      const read = options.claudeProfileReader ?? readClaudeProfile
      try {
        // The today parse is raced against the same timeout: a silent child must not cost
        // the dock every provider's quota. Losing the race answers an empty map.
        const emptyToday = new Map<string, ClaudeProfileToday>()
        const [rows, today] = await Promise.all([
          Promise.all(toRead.map(async source => {
            const quota = await Promise.race([read(source, controller.signal), timedOut])
            return toProfileRow(source, quota)
          })),
          Promise.race([
            (options.claudeToday ?? claudeTodayBySource)(profileSources).catch(() => emptyToday),
            new Promise<Map<string, ClaudeProfileToday>>(resolve => {
              setTimeout(() => resolve(emptyToday), timeoutMs)
            }),
          ]),
        ])
        for (const row of rows) {
          const rowToday = today.get(row.id)
          if (rowToday) row.today = rowToday
        }
        return { rows, today }
      } finally {
        clearTimeout(timer)
      }
    })()
  const [providers, profiles] = await Promise.all([providersTask, profilesTask])
  let claudeProfiles = profiles?.rows
  // The first dir's row is the claude provider row itself, spliced back into place.
  const claudeRow = providers.find(row => row.id === 'claude')
  if (profiles !== undefined && detail === 'full' && claudeRow && claudeRowSource && !profiles.rows.some(row => row.id === claudeRowSource.id)) {
    const reused: ClaudeProfileReport = {
      id: claudeRowSource.id,
      label: claudeRowSource.label,
      path: claudeRowSource.path,
      available: claudeRow.available,
      ...(claudeRow.plan ? { plan: claudeRow.plan } : {}),
      windows: claudeRow.windows,
      ...(claudeRow.error ? { error: claudeRow.error } : {}),
      ...(claudeRow.status ? { status: claudeRow.status } : {}),
      ...(claudeRow.state ? { state: claudeRow.state, message: claudeRow.message } : {}),
      ...(profiles.today.get(claudeRowSource.id) ? { today: profiles.today.get(claudeRowSource.id) } : {}),
    }
    claudeProfiles = profileSources.map(source =>
      source === claudeRowSource
        ? reused
        : profiles.rows.find(row => row.id === source.id) ?? { id: source.id, label: source.label, path: source.path },
    )
  }
  // ZCode and Z.ai read the same endpoint and report the same plan numbers
  // whenever both credentials belong to one z.ai account: showing both is a
  // duplicate row. The deliberately configured Z.ai credential (Keychain,
  // ZAI_API_KEY, Pi) wins and the ambient ZCode app login yields — but only
  // while Z.ai is actually connected, so a rejected or stale Z.ai state never
  // hides a working ZCode row.
  const zaiRow = providers.find(row => row.id === 'zai')
  if (zaiRow?.available) {
    const zcodeIndex = providers.findIndex(row => row.id === 'zcode')
    if (zcodeIndex !== -1 && providers[zcodeIndex].available) {
      providers.splice(zcodeIndex, 1)
      zaiRow.notes = [...(zaiRow.notes ?? []), 'A ZCode app login is also connected; it reads the same z.ai plan endpoint and is hidden as a duplicate.']
    }
  }
  let remembered: RememberedAccount[] = []
  if (options.remember) {
    const lock = await lockLastReadings()
    remembered = await rememberReadings(providers, claudeProfiles ?? [], rowSource, loginsBefore, profileSources.length > 0, options.now?.() ?? new Date(), lock !== null).catch(() => [])
    await lock?.release()
  }
  const report: QuotaReport = claudeProfiles === undefined ? { providers } : { providers, claudeProfiles }
  if (remembered.length > 0) report.claudeAccounts = remembered
  return report
}

/** What `codeburn quota` asks for. Each Claude folder's own login is read for the table only when a person
 *  runs it in a terminal; any other table run reads what origin/main read: the first folder alone. */
export function quotaCommandOptions(opts: { json: boolean; claudeProfiles?: boolean; tty: boolean; provider?: string }): Parameters<typeof collectQuota>[0] {
  const { provider, ...rest } = opts
  if (provider && provider !== 'all') {
    const readers = availableReaders().filter(entry => entry.id === provider)
    return { ...quotaCommandOptions(rest), readers, ...(provider === 'claude' ? {} : { claudeProfileDetail: 'none' as const }) }
  }
  if (opts.json) return { claudeProfileDetail: opts.claudeProfiles ? 'full' : 'list', remember: true }
  return opts.tty
    ? { claudeProfileDetail: 'full', claudeToday: async () => new Map(), remember: true }
    : { claudeProfileDetail: 'list', remember: true }
}

const REWRITE_AFTER_MS = 10 * 60_000

/** Provider rows are kept under the provider id. A Claude row is kept under the account Claude's
 *  settings file names for its folder now, or under the folder's source id when it names none or
 *  another login came during the read, and a stored reading is only ever shown under the key it was
 *  stored for. */
async function rememberReadings(
  providers: QuotaCommandProvider[],
  profiles: ClaudeProfileReport[],
  rowSource: ClaudeConfigSource | undefined,
  loginsBefore: Map<string, string | undefined>,
  severalFolders: boolean,
  now: Date,
  canSave: boolean,
): Promise<RememberedAccount[]> {
  const [{ readings, writable }, config, log] = await Promise.all([loadLastReadings(), readConfig(), readIdentityLog().catch(() => null)])
  const claude: { row: QuotaCommandProvider | ClaudeProfileReport; sourceId: string; path: string }[] = [
    ...providers.filter(row => row.id === 'claude' && rowSource)
      .map(row => ({ row, sourceId: rowSource!.id, path: rowSource!.path })),
    ...profiles.map(row => ({ row, sourceId: row.id, path: row.path })),
  ]
  // A folder that was not read this run says nothing about who is signed in there.
  const markers = new Map<string, string | undefined>()
  for (const { row, path } of claude) {
    if (row.windows === undefined || markers.has(path)) continue
    const marker = await signedInMarker(path)
    markers.set(path, marker === loginsBefore.get(path) ? marker : undefined)
  }
  const rows = [
    ...providers.filter(row => row.id !== 'claude' || !rowSource).map(row => ({ row, key: row.id as string })),
    ...claude.map(({ row, sourceId, path }) => {
      const marker = markers.get(path)
      return { row, marker, folder: marker ? sourceId : undefined, key: marker ? CLAUDE_ACCOUNT_KEY + marker : sourceId }
    }),
  ] as { row: QuotaCommandProvider | ClaudeProfileReport; marker?: string; folder?: string; key: string }[]
  const fresh = (key: string) => !!readings[key] && now.getTime() - Date.parse(readings[key].at) <= MAX_READING_AGE_MS
  const liveKeys = new Set(rows.filter(({ row }) => row.available).map(({ key }) => key))
  let changed = false
  for (const { row, key, folder } of rows) {
    if (row.windows === undefined) continue
    // Connected with no limit windows (an unlimited plan) is live: a capped reading kept from before no longer applies.
    if (row.available && row.windows.length === 0) {
      if (readings[key]) {
        delete readings[key]
        changed = true
      }
    } else if (row.available) {
      // A live Antigravity row without a source is the local server's: its JSON stays as it always was.
      const source = 'source' in row && row.source ? row.source : row.id === 'antigravity' ? 'local' as const : undefined
      const reading = toLastReading({ plan: row.plan, windows: row.windows, folder, ...(source ? { source } : {}) }, now)
      const stored = readings[key]
      const same = stored && JSON.stringify({ ...stored, at: '' }) === JSON.stringify({ ...reading, at: '' })
      if (!same || now.getTime() - Date.parse(stored.at) >= REWRITE_AFTER_MS) {
        readings[key] = reading
        changed = true
      }
    } else if (row.state === 'noLogin' && readings[key] && !liveKeys.has(key)) {
      delete readings[key]
      changed = true
    } else if (fresh(key)) {
      row.lastReading = readings[key]
      if (key.startsWith('claude-config:')) {
        row.message = `${row.message ?? ''} CodeBurn cannot tell which Claude account is signed in here; the reading below is the last one kept for this folder.`.trim()
      }
    }
  }
  // A cache folder that cannot be written loses only the new readings, not this run's account labels.
  if (changed && writable && canSave) await saveLastReadings(readings).catch(() => {})
  if (claude.length === 0) return []
  const current = new Set([...markers.values()].filter((m): m is string => !!m))
  const everyFolderKnown = claude.every(({ row, path }) => row.windows !== undefined && markers.get(path))
  const stored = Object.keys(readings).filter(key => key.startsWith(CLAUDE_ACCOUNT_KEY)).map(key => key.slice(CLAUDE_ACCOUNT_KEY.length))
  const known = new Set([...stored, ...current])
  // A folder read live without a known account may be showing one of the accounts last read there: those
  // are left out rather than shown twice, and the live row says so.
  const liveUnknown = new Map(claude
    .filter(({ row, path }) => row.available && (row.windows?.length ?? 0) > 0 && !markers.get(path))
    .map(({ row, sourceId }) => [sourceId, row]))
  const hidden = new Map<string, number>()
  // A run that reads only the first folder (the piped table, the dock's poll) cannot say an account is signed
  // in to no folder: it may be signed in to one that was not read, so none is listed.
  const someFolderUnread = claude.some(({ row }) => row.windows === undefined)
  const remembered = stored.filter(id => !someFolderUnread && !current.has(id) && fresh(CLAUDE_ACCOUNT_KEY + id)).filter(id => {
    const folder = readings[CLAUDE_ACCOUNT_KEY + id]!.folder
    if (!folder || !liveUnknown.has(folder)) return true
    hidden.set(folder, (hidden.get(folder) ?? 0) + 1)
    return false
  }).map((id): RememberedAccount => ({
    id,
    label: accountLabel(config.claudeConfigLabels, log, id, known),
    state: everyFolderKnown ? 'otherAccountSignedIn' : 'signedInAccountUnknown',
    lastReading: readings[CLAUDE_ACCOUNT_KEY + id]!,
  }))
  for (const [folder, count] of hidden) {
    const row = liveUnknown.get(folder)!
    row.notes = [...row.notes ?? [], hiddenAccountsNote(count)]
  }
  // One account and one folder keep today's output; past that, each read row says which account it is.
  if (remembered.length > 0 || severalFolders) {
    for (const { row, marker } of rows) {
      if (!marker || row.windows === undefined) continue
      const named = accountName(config.claudeConfigLabels, log, marker)
      row.account = named ? { id: marker, label: named, named: true } : { id: marker, label: accountLabel(config.claudeConfigLabels, log, marker, known) }
    }
  }
  return remembered
}

const KEPT_SOURCE = { cli: 'Source: Antigravity CLI', local: 'Source: Antigravity local server' }

// Notes this branch adds are wrapped; every other note prints on one line, as origin/main prints it.
const WRAPPED_NOTES = new Set<string>()

export function hiddenAccountsNote(count: number): string {
  const note = `CodeBurn cannot tell which Claude account this is, so ${count === 1 ? 'one remembered account' : `${count} remembered accounts`} last read here ${count === 1 ? 'is' : 'are'} not listed separately.`
  WRAPPED_NOTES.add(note)
  return note
}

function noteLines(note: string, room?: number): string[] {
  return WRAPPED_NOTES.has(note) || room !== undefined ? wrap(note, room) : [note]
}

function ageLabel(at: Date, now: Date): string {
  const minutes = Math.round((now.getTime() - at.getTime()) / 60_000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  return hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} days ago`
}

function resetLabel(iso: string | undefined): string {
  if (!iso) return ''
  const at = new Date(iso)
  return Number.isNaN(at.getTime()) ? '' : at.toLocaleString()
}

/** Message lines short enough that one long message does not widen the whole column. */
const wrap = (text: string, room = 60): string[] => wrapText(text, room)

type QuotaBlock = { id?: string; name: string; plan?: string; available?: boolean; windows: QuotaCommandWindow[]; error?: string; state?: QuotaState; message?: string; notes?: string[]; lastReading?: LastReading }

/** One row per account: the first live one, else the first. */
function firstPerAccount<T extends { account?: ClaudeAccountRef; available?: boolean }>(rows: T[]): T[] {
  const chosen = new Map<string, T>()
  for (const row of rows) {
    if (!row.account) continue
    const kept = chosen.get(row.account.id)
    if (!kept || (!kept.available && row.available)) chosen.set(row.account.id, row)
  }
  return rows.filter(row => !row.account || chosen.get(row.account.id) === row)
}

/** The table's rows. With `room`, no text in them is wider than that. */
function quotaRows(report: QuotaReport, now: Date, room?: number): { rows: string[][]; noLogin: string[] } {
  const rows: string[][] = []
  // Profiles carry windows only once each account was read; then they replace the single claude row.
  // The same account signed in through two folders is shown once.
  const accounts = firstPerAccount(report.claudeProfiles?.filter(profile => profile.windows !== undefined) ?? [])
  const remembered = (report.claudeAccounts ?? []).map((account): QuotaBlock => ({
    name: `Claude · ${cleanLabel(account.label)}`, windows: [], lastReading: account.lastReading,
    message: account.state === 'otherAccountSignedIn'
      ? 'Another account is signed in on this machine now.'
      : 'CodeBurn cannot tell which account is signed in now. This is the last reading for this account.',
  }))
  const blocks = report.providers.flatMap((provider): QuotaBlock[] => {
    if (provider.id !== 'claude') return [provider]
    const live: QuotaBlock[] = accounts.length > 0
      ? accounts.map(profile => ({ ...profile, name: `Claude · ${cleanLabel(profile.account?.named ? profile.account.label : profile.label)}`, windows: profile.windows! }))
      : [provider.account ? { ...provider, name: `Claude · ${cleanLabel(provider.account.label)}` } : provider]
    return [...live, ...remembered]
  })
  const noLogin: string[] = []
  for (const provider of blocks) {
    const last = provider.windows.length === 0 ? provider.lastReading : undefined
    if (last) {
      const at = new Date(last.at)
      const plan = provider.plan ?? last.plan
      wrap(`Not live: ${provider.message ?? provider.error ?? 'Not connected.'}`, room)
        .forEach((line, index) => rows.push([index === 0 ? (plan ? `${provider.name} (${plan})` : provider.name) : '', line, '', '']))
      rows.push(['', `As of ${at.toLocaleString()} (${ageLabel(at, now)}):`, '', ''])
      for (const window of last.windows) {
        const reset = window.resetsAt !== undefined && Date.parse(window.resetsAt) <= now.getTime()
        rows.push(['', window.label, reset ? '' : `${window.usedPct}%`, reset ? 'Has reset since this reading' : resetLabel(window.resetsAt)])
      }
      if (last.source) rows.push(['', KEPT_SOURCE[last.source], '', ''])
      continue
    }
    const title = provider.plan ? `${provider.name} (${provider.plan})` : provider.name
    if (provider.windows.length === 0) {
      // Simply no login found prints what origin/main printed, and the footer names it. Antigravity's is agy's own answer.
      const quiet = provider.state === 'noLogin' && provider.id !== 'antigravity'
      if (quiet) noLogin.push(provider.name)
      // An uncapped Codex workspace can report credits without a usage window.
      const lines = (provider.notes ?? []).flatMap(note => noteLines(note, room))
      const message = quiet ? undefined : provider.message ?? provider.error
      if (message) lines.unshift(...wrap(message, room))
      else if (!provider.available || lines.length === 0) lines.unshift('Not connected')
      lines.forEach((line, index) => rows.push([index === 0 ? title : '', line, '', '']))
      continue
    }
    provider.windows.forEach((window, index) => {
      rows.push([index === 0 ? title : '', window.label, `${window.usedPct}%`, resetLabel(window.resetsAt)])
    })
    for (const note of provider.notes ?? []) noteLines(note, room).forEach(line => rows.push(['', line, '', '']))
  }
  return { rows, noLogin }
}

const LEAST_ROOM = 24
const QUOTA_COLUMNS: TableColumn[] = [{ header: 'Provider', min: 12 }, { header: 'Window' }, { header: 'Used', right: true }, { header: 'Resets' }]

export function renderQuotaTable(report: QuotaReport, opts: { color?: boolean; now?: Date; width?: number } = {}): string {
  const { width = terminalWidth(), color, now = new Date() } = opts
  let { rows, noLogin } = quotaRows(report, now)
  const over = tableWidth(QUOTA_COLUMNS, rows) - width
  if (over > 0) {
    const texts = Math.max(...rows.map(row => textWidth(row[1]!)))
    rows = quotaRows(report, now, Math.max(LEAST_ROOM, texts - over)).rows
  }
  const table = renderTable(QUOTA_COLUMNS, rows, { color, width })
  return noLogin.length === 0 ? table
    : `${table}\n${wrapLines(`No login found for ${noLogin.join(', ')}. Run codeburn quota --format json to see where CodeBurn looked.`, width)}`
}
