import { createHash, randomBytes } from 'crypto'
import { mkdir, readFile, rename, stat, writeFile } from 'fs/promises'
import { homedir } from 'os'
import { dirname, join, resolve } from 'path'

import { behavioralCallWeight } from './behavioral-weight.js'
import { readExistingTextFile } from './cache-dir.js'
import { getConfigDir } from './config.js'
import { getClaudeConfigDirs } from './providers/claude.js'
import { readClaudePlan } from './quota/claude.js'
import { inferSessionProvider } from './session-output.js'
import type { ProjectSummary, RunFacts, SessionSummary } from './types.js'

export type IdentityEntry = { accountHash: string; orgHash?: string; label: string; email?: string; plan?: string; observedAt: string; configDir: string }
export type IdentityLog = { version: 1; entries: IdentityEntry[]; labels: Record<string, string> }
export type IdentitySplitRow = { hash: string; label: string; plan?: string; cost: number; calls: number; sessions: number }

export const UNATTRIBUTED = 'unattributed'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function identityLogPath(): string {
  return join(getConfigDir(), 'identity-log.v1.json')
}

// 12 hex (48 bits) keeps a few local accounts apart without storing anything that maps back to the raw id.
export function shortHash(uuid: string): string {
  return createHash('sha256').update(uuid).digest('hex').slice(0, 12)
}

export function cleanUuid(value: unknown): string | undefined {
  return typeof value === 'string' && UUID_RE.test(value.trim()) ? value.trim().toLowerCase() : undefined
}

function cleanName(value: unknown): string | undefined {
  const name = typeof value === 'string' ? value.trim() : ''
  return name && name.length <= 256 && !/[\x00-\x1f\x7f]/.test(name) ? name : undefined
}

/** Printable ASCII around one @, so no address can steer a terminal; anything else is no email. */
function cleanEmail(value: unknown): string | undefined {
  const email = cleanName(value)
  return email && email.length <= 254 && /^[!-?A-~]+@[!-?A-~]+\.[!-?A-~]+$/.test(email) ? email : undefined
}

function claudeJsonCandidates(configDir: string): string[] {
  return resolve(configDir) === resolve(join(homedir(), '.claude'))
    ? [join(homedir(), '.claude.json'), join(configDir, '.claude.json')]
    : [join(configDir, '.claude.json')]
}

type ClaudeAccount = { accountUuid: string; organizationUuid?: string; organizationName?: string; email?: string }

export async function readClaudeAccount(file: string): Promise<ClaudeAccount | null> {
  try {
    const account = (JSON.parse(await readFile(file, 'utf-8')) as { oauthAccount?: Record<string, unknown> | null })?.oauthAccount
    const accountUuid = cleanUuid(account?.accountUuid)
    if (!accountUuid) return null
    const email = cleanEmail(account?.emailAddress)
    return { accountUuid, organizationUuid: cleanUuid(account?.organizationUuid), organizationName: cleanName(account?.organizationName), ...(email ? { email } : {}) }
  } catch {
    return null
  }
}

function markerOf(account: ClaudeAccount): string {
  const accountHash = shortHash(account.accountUuid)
  return account.organizationUuid ? shortHash(account.organizationUuid).slice(0, 6) + accountHash.slice(0, 6) : accountHash
}

/** The identity id (see `identityId`) of the account Claude's settings file names for this folder now; undefined when it names none. */
export async function currentClaudeMarker(configDir: string): Promise<string | undefined> {
  for (const file of claudeJsonCandidates(configDir)) {
    const account = await readClaudeAccount(file)
    if (account) return markerOf(account)
  }
  return undefined
}

/** Identity id to signed-in email, from the identity log and each folder's Claude settings file; for local display only. */
export async function claudeAccountEmails(): Promise<Map<string, string>> {
  const emails = new Map<string, string>()
  for (const entry of (await readIdentityLog().catch(() => null))?.entries ?? []) {
    const email = cleanEmail(entry.email)
    if (email) emails.set(identityId(entry), email)
  }
  for (const configDir of await getClaudeConfigDirs()) {
    for (const file of claudeJsonCandidates(configDir)) {
      const account = await readClaudeAccount(file)
      if (!account) continue
      if (account.email) emails.set(markerOf(account), account.email)
      break
    }
  }
  return emails
}

export async function readIdentityLog(): Promise<IdentityLog | null> {
  const file = await readExistingTextFile(identityLogPath())
  if (file.status === 'absent') return { version: 1, entries: [], labels: {} }
  if (file.status === 'unreadable') return null
  try {
    const parsed = JSON.parse(file.text) as IdentityLog
    return parsed?.version === 1 && Array.isArray(parsed.entries) ? { ...parsed, labels: parsed.labels ?? {} } : null
  } catch {
    return null
  }
}

async function writeIdentityLog(log: IdentityLog): Promise<void> {
  const path = identityLogPath()
  await mkdir(dirname(path), { recursive: true })
  const tmp = `${path}.${randomBytes(8).toString('hex')}.tmp`
  await writeFile(tmp, JSON.stringify(log, null, 2) + '\n', { mode: 0o600 })
  await rename(tmp, path)
}

const observedStats = new Map<string, string>()

export async function observeClaudeIdentities(now = new Date()): Promise<void> {
  for (const configDir of await getClaudeConfigDirs()) {
    const files = claudeJsonCandidates(configDir)
    const key = (await Promise.all(files.map(f => stat(f).then(s => `${s.mtimeMs}:${s.size}`, () => '-')))).join('|')
    if (observedStats.get(configDir) === key) continue
    observedStats.set(configDir, key)
    let account = null
    for (const file of files) if ((account = await readClaudeAccount(file))) break
    if (!account) continue
    const log = await readIdentityLog()
    if (!log) return
    const accountHash = shortHash(account.accountUuid)
    const orgHash = account.organizationUuid ? shortHash(account.organizationUuid) : undefined
    const plan = await readClaudePlan(configDir)
    const last = log.entries.filter(e => e.configDir === configDir).at(-1)
    if (last?.accountHash === accountHash && last.orgHash === orgHash && (!plan || last.plan === plan)) continue
    log.entries.push({ accountHash, ...(orgHash ? { orgHash } : {}), label: account.organizationName ?? '', ...(plan ? { plan } : {}), observedAt: now.toISOString(), configDir })
    await writeIdentityLog(log)
  }
}

export async function recordClaudePlan(configDir: string, name: string, now = new Date()): Promise<void> {
  const plan = cleanName(name)
  if (!plan) return
  await observeClaudeIdentities(now)
  const log = await readIdentityLog()
  const last = log?.entries.filter(e => e.configDir === configDir).at(-1)
  if (!log || !last || last.plan === plan) return
  log.entries.push({ ...last, plan, observedAt: now.toISOString() })
  await writeIdentityLog(log)
}

/** An identity is one account in one organization, or the account when Claude reports no organization. */
export function identityId(entry: IdentityEntry): string {
  return entry.orgHash ? entry.orgHash.slice(0, 6) + entry.accountHash.slice(0, 6) : entry.accountHash
}

function identityIds(log: IdentityLog): string[] {
  return [...new Set(log.entries.map(identityId))]
}

export async function multipleIdentities(): Promise<boolean> {
  const log = await readIdentityLog().catch(() => null)
  return !!log && identityIds(log).length >= 2
}

function baseLabel(log: IdentityLog, hash: string): string {
  const entries = log.entries.filter(e => identityId(e) === hash)
  const orgHash = entries.at(-1)?.orgHash
  return log.labels[hash] || (orgHash && log.labels[orgHash]) || entries.filter(e => e.label).at(-1)?.label || hash
}

export function identityLabel(log: IdentityLog, hash: string): string {
  if (hash === UNATTRIBUTED) return UNATTRIBUTED
  const label = baseLabel(log, hash)
  const account = log.entries.find(e => identityId(e) === hash)?.accountHash
  const shared = identityIds(log).some(id => id !== hash && baseLabel(log, id) === label)
  return shared && account ? `${label} (${account.slice(0, 4)})` : label
}

type Identity = { hash: string; label: string; plan?: string }

/// Label and plan of an identity hash, read from the log when asked for: a held partial keyed by hash picks up a rename.
export function identityDescriber(log: IdentityLog): (hash: string) => Identity {
  const known = new Map<string, Identity>()
  return hash => {
    let identity = known.get(hash)
    if (!identity) {
      const plan = log.entries.filter(e => identityId(e) === hash && e.plan).at(-1)?.plan
      known.set(hash, identity = { hash, label: identityLabel(log, hash), ...(plan ? { plan } : {}) })
    }
    return identity
  }
}

export function identityResolver(log: IdentityLog): (configDir: string | undefined, timestamp: string) => Identity {
  const marks = log.entries.map(e => ({ configDir: e.configDir, at: Date.parse(e.observedAt), hash: identityId(e) }))
  const describe = identityDescriber(log)
  return (configDir, timestamp) => {
    const at = Date.parse(timestamp)
    let hash = UNATTRIBUTED
    for (const mark of marks) if (mark.configDir === configDir && mark.at <= at) hash = mark.hash
    return describe(hash)
  }
}

/// What credit depends on: each switch time and the account it names. Labels and plans are left out, so editing them keeps held partials.
export function identityMarksKey(log: IdentityLog): string {
  return JSON.stringify(log.entries.map(e => [e.configDir, Date.parse(e.observedAt), identityId(e)]))
}

export function identityAt(log: IdentityLog, configDir: string | undefined, startedAt: string): Identity {
  return identityResolver(log)(configDir, startedAt)
}

function sessionConfigDir(session: SessionSummary): string | undefined {
  return session.source?.kind === 'claude-config' ? session.source.path : undefined
}

function archiveRuns(session: SessionSummary): RunFacts[] | undefined {
  return session.archive?.runs
}

/** Turnless sessions that must be decoded before `identitySplit`: a run time does not parse, or the run's folder logged an account after its first call and by its last. */
export function identityDecodeSessions(log: IdentityLog, sessions: SessionSummary[]): SessionSummary[] {
  const marks = log.entries.map(e => ({ configDir: e.configDir, at: Date.parse(e.observedAt) }))
  return sessions.filter(session => {
    const configDir = sessionConfigDir(session)
    return archiveRuns(session)?.some(run => {
      const first = Date.parse(run.firstTs)
      const last = Date.parse(run.lastTs)
      return Number.isNaN(first) || Number.isNaN(last) || marks.some(m => m.configDir === configDir && m.at > first && m.at <= last)
    })
  })
}

let appliedResolver: ReturnType<typeof identityResolver> | undefined
let appliedLog: IdentityLog | undefined

/** Observes, then stamps every Claude session with the account active at its start. Without `always`, a log of fewer than two accounts leaves sessions untouched. */
export async function applyClaudeIdentities(projects: ProjectSummary[], always = false): Promise<ProjectSummary[]> {
  await observeClaudeIdentities().catch(() => {})
  const log = await readIdentityLog().catch(() => null)
  if (!log || (!always && identityIds(log).length < 2)) return projects
  const resolver = appliedResolver = identityResolver(log)
  appliedLog = log
  const attribute = (session: SessionSummary): SessionSummary => inferSessionProvider(session) !== 'claude' ? session : {
    ...session,
    identity: resolver(sessionConfigDir(session), session.firstTimestamp),
  }
  return projects.map(project => ({
    ...project,
    sessions: project.sessions.map(attribute),
    ...(project.subagentAnchors ? { subagentAnchors: project.subagentAnchors.map(attribute) } : {}),
  }))
}

type IdentityCredit = { cost: number; calls: number; ids: Set<string> }
/// Cost, calls and user-started session ids per identity hash. Labels are left to `finishIdentities`.
export type IdentityPartial = Map<string, IdentityCredit>

/** Credits each call to the account active at its own time: a decoded call by its timestamp, an archive run by its first call (runs holding a switch are decoded first, see `identityDecodeSessions`). */
export function accumulateIdentities(
  sessions: Iterable<SessionSummary>,
  resolve: ((configDir: string | undefined, timestamp: string) => { hash: string }) | undefined = appliedResolver,
): IdentityPartial {
  const rows: IdentityPartial = new Map()
  const credit = (session: SessionSummary, hash: string, cost: number, calls: number) => {
    let row = rows.get(hash)
    if (!row) rows.set(hash, row = { cost: 0, calls: 0, ids: new Set<string>() })
    row.cost += cost
    row.calls += calls
    if (!session.isSidechain) row.ids.add(session.sessionId)
  }
  for (const session of sessions) {
    if (!session.identity) continue
    const calls = (session.turns ?? []).flatMap(turn => turn.assistantCalls)
    const runs = calls.length === 0 ? archiveRuns(session) : undefined
    if (resolve && runs) for (const run of runs) credit(session, resolve(sessionConfigDir(session), run.firstTs).hash, run.cost, run.calls)
    else if (!resolve || calls.length === 0) credit(session, session.identity.hash, session.totalCostUSD, session.apiCalls)
    else for (const call of calls) credit(session, resolve(sessionConfigDir(session), call.timestamp).hash, call.costUSD, behavioralCallWeight(call))
  }
  return rows
}

/// A new partial; neither input is changed.
export function mergeIdentities(a: IdentityPartial, b: IdentityPartial): IdentityPartial {
  const out: IdentityPartial = new Map([...a].map(([hash, row]) => [hash, { cost: row.cost, calls: row.calls, ids: new Set(row.ids) }]))
  for (const [hash, row] of b) {
    const into = out.get(hash)
    if (!into) {
      out.set(hash, { cost: row.cost, calls: row.calls, ids: new Set(row.ids) })
      continue
    }
    into.cost += row.cost
    into.calls += row.calls
    for (const id of row.ids) into.ids.add(id)
  }
  return out
}

/** Per-identity rows, labelled from `log` now; undefined when fewer than `min` identities. Equal costs rank by hash, which a rename does not move. */
export function finishIdentities(
  partial: IdentityPartial,
  log: IdentityLog | undefined = appliedLog,
  min = 2,
  describe: (hash: string) => Identity = log ? identityDescriber(log) : hash => ({ hash, label: hash }),
): IdentitySplitRow[] | undefined {
  if (partial.size < min) return undefined
  return [...partial]
    .map(([hash, row]) => ({ ...describe(hash), cost: row.cost, calls: row.calls, sessions: row.ids.size }))
    .sort((a, b) => b.cost - a.cost || (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0))
}

/** Per-identity totals, each call credited to the account active at its own time; undefined when fewer than `min` identities. */
export function identitySplit(projects: ProjectSummary[], min = 2): IdentitySplitRow[] | undefined {
  const sessions = projects.flatMap(project => project.sessions)
  if (appliedLog) return finishIdentities(accumulateIdentities(sessions), appliedLog, min)
  // Nothing applied in this process: the identities stamped on the sessions name themselves.
  const stamped = new Map<string, Identity>()
  for (const session of sessions) if (session.identity && !stamped.has(session.identity.hash)) stamped.set(session.identity.hash, session.identity)
  return finishIdentities(accumulateIdentities(sessions), undefined, min, hash => stamped.get(hash)!)
}

/** Resolves an identity hash or label (case-insensitive) to its identity hash; an organization hash or a shared label resolves to every account it covers. */
export async function resolveIdentity(value: string): Promise<string[] | null> {
  if (value === UNATTRIBUTED) return [UNATTRIBUTED]
  const log = await readIdentityLog()
  if (!log) return null
  const hashes = identityIds(log)
  const lower = value.toLowerCase()
  const one = hashes.find(h => h === value) ?? hashes.find(h => identityLabel(log, h).toLowerCase() === lower)
  if (one) return [one]
  const group = hashes.filter(h => log.entries.some(e => e.orgHash === value && identityId(e) === h) || baseLabel(log, h).toLowerCase() === lower)
  return group.length > 0 ? group : null
}

export async function setIdentityLabel(hash: string, name: string): Promise<void> {
  const log = await readIdentityLog()
  if (!log) throw new Error(`cannot read ${identityLogPath()}`)
  if (!identityIds(log).includes(hash) && !log.entries.some(e => e.orgHash === hash)) throw new Error(`no Claude identity ${hash} in the identity log; see \`codeburn identity list\``)
  const label = cleanName(name)
  if (!label) throw new Error('label must be 1-256 printable characters')
  log.labels[hash] = label
  await writeIdentityLog(log)
}
