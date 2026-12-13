import { hello, pair, pairRequest, fetchUsage } from './client.js'
import { loadOrCreateIdentity } from './identity.js'
import { pairingCode } from './pairing.js'
import { sanitizeForSharing } from './sanitize.js'
import type { DiscoveredDevice } from './discovery.js'
import type { UsageQuery } from './share-server.js'
import { getSharingDir, loadRemotes, saveRemotes, type RemoteDevice } from './store.js'
import type { CombinedUsage, DeviceSummary, MenubarPayload } from '../menubar-json.js'
import { formatCost } from '../currency.js'
import { allProviderNames, providerDisplayName } from '../providers/index.js'
import { sessionCacheHitPercent } from '../sessions-report.js'
import type { SessionCountBasis } from '../session-count-label.js'
import { renderTable } from '../text-table.js'
import { Chalk } from 'chalk'

export type { CombinedUsage, DeviceSummary } from '../menubar-json.js'

// Minimal shape we read from a device's usage payload (the menubar payload).
// Cache read/write come from the period-scoped `current` (like input/output)
// when the peer sends them; older peers only carry cache in the daily history,
// so we fall back to summing that (scoped by `window` when provided).
type DevicePayload = {
  current?: { cost?: number; calls?: number; sessions?: number; sessionCountBasis?: SessionCountBasis; inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number }
  history?: { daily?: Array<{ date?: string; cacheReadTokens?: number; cacheWriteTokens?: number }> }
  providerFilter?: string
}

type SummaryWindow = {
  start: string
  end: string
}

export type DeviceUsage = {
  id: string // stable unique id (cert fingerprint for remotes, 'local' for this device)
  name: string
  local: boolean
  payload?: DevicePayload
  error?: string
}

const zeroUsage = {
  cost: 0,
  calls: 0,
  sessions: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheCreateTokens: 0,
  cacheReadTokens: 0,
  totalTokens: 0,
}

function num(n: number | undefined): number {
  return n ?? 0
}

function summarizeOneDevice(d: DeviceUsage, window?: SummaryWindow): DeviceSummary {
  const error = d.error !== undefined ? d.error : d.payload === undefined ? 'no usage payload' : undefined
  if (error !== undefined || d.payload === undefined) {
    return {
      id: d.id,
      name: d.name,
      local: d.local,
      error,
      ...zeroUsage,
    }
  }

  const cur = d.payload.current
  const daily = (d.payload.history?.daily ?? []).filter((e) => {
    if (window === undefined) return true
    return e.date !== undefined && window.start <= e.date && e.date <= window.end
  })
  const inputTokens = num(cur?.inputTokens)
  const outputTokens = num(cur?.outputTokens)
  // Prefer the period-scoped `current` counts (issue #583); fall back to the
  // windowed daily history for older peers that don't send them. `??` keeps a
  // genuine 0 and only falls back when the field is absent.
  const cacheCreateTokens = cur?.cacheWriteTokens ?? daily.reduce((s, e) => s + num(e.cacheWriteTokens), 0)
  const cacheReadTokens = cur?.cacheReadTokens ?? daily.reduce((s, e) => s + num(e.cacheReadTokens), 0)
  return {
    id: d.id,
    name: d.name,
    local: d.local,
    cost: num(cur?.cost),
    calls: num(cur?.calls),
    sessions: num(cur?.sessions),
    inputTokens,
    outputTokens,
    cacheCreateTokens,
    cacheReadTokens,
    totalTokens: inputTokens + outputTokens + cacheCreateTokens + cacheReadTokens,
  }
}

// Devices keep separate session logs, so a sum of per-device counts is exact
// when every reachable device counted its own sessions exactly; otherwise it is
// a lower bound like any partial count. Older peers send no basis: partial.
function combinedSessionCountBasis(currents: Array<{ sessionCountBasis?: SessionCountBasis } | undefined>): SessionCountBasis {
  return currents.length > 0 && currents.every((c) => c?.sessionCountBasis === 'identity') ? 'identity' : 'partial'
}

export function summarizeDeviceUsage(results: DeviceUsage[], window?: SummaryWindow): CombinedUsage {
  const perDevice = results.map((d) => summarizeOneDevice(d, window))
  const reachable = results.filter((d) => d.error === undefined && d.payload !== undefined)
  const combined = perDevice.reduce(
    (a, d) => {
      if (d.error !== undefined) return a
      return {
        cost: a.cost + d.cost,
        calls: a.calls + d.calls,
        sessions: a.sessions + d.sessions,
        inputTokens: a.inputTokens + d.inputTokens,
        outputTokens: a.outputTokens + d.outputTokens,
        cacheCreateTokens: a.cacheCreateTokens + d.cacheCreateTokens,
        cacheReadTokens: a.cacheReadTokens + d.cacheReadTokens,
        totalTokens: a.totalTokens + d.totalTokens,
        deviceCount: a.deviceCount,
        reachableCount: a.reachableCount + 1,
      }
    },
    { ...zeroUsage, deviceCount: perDevice.length, reachableCount: 0 },
  )
  return { perDevice, combined: { ...combined, sessionCountBasis: combinedSessionCountBasis(reachable.map((d) => d.payload!.current)) } }
}

type Current = MenubarPayload['current']

// Sum an add-only optional field. Absent on any contributor means the merged
// value is unknown, so it stays absent rather than under-reporting.
function sumOptional<T>(rows: T[], get: (row: T) => number | undefined): number | undefined {
  let total = 0
  for (const row of rows) {
    const v = get(row)
    if (v === undefined) return undefined
    total += v
  }
  return total
}

type ProviderDetailRow = Current['providerDetails'][number]
type ActivityRow = Current['topActivities'][number]

// Peers from before `providerDetails` (v0.9.14, v0.9.15) only send the legacy
// `providers` map, keyed by lowercased display name. Rebuild rows from it so
// their spend still surfaces a provider tab next to devices that send details.
// Calls, tokens and sessions are unknown there, so the rows carry none.
function providerDetailsOf(c: Partial<Current>): ProviderDetailRow[] {
  if (c.providerDetails !== undefined) return c.providerDetails
  const byDisplayName = new Map(allProviderNames().map((name) => [providerDisplayName(name).toLowerCase(), name]))
  return Object.entries(c.providers ?? {})
    .filter(([, cost]) => num(cost) > 0)
    .map(([key, cost]) => {
      const id = byDisplayName.get(key) ?? key
      return { id, label: providerDisplayName(id), cost: num(cost), calls: 0, hasUsage: true }
    })
}

// Producers omit a provider row's `estimatedCostUSD` when nothing was
// estimated, and peers predating the field cannot be told apart from that, so
// an absent value reads as 0: one fully priced device must not erase another
// device's `~` marker.
function sumEstimated(rows: ProviderDetailRow[]): number | undefined {
  const total = rows.reduce((s, r) => s + num(r.estimatedCostUSD), 0)
  return total > 0 ? total : undefined
}

// One-shot rate is one-shot edit turns over edit turns. It merges exactly only
// when every contributor sends those counts; a lone contributor keeps its own
// rate, and otherwise the merged rate is unknown.
function mergeOneShot<T extends { oneShotRate: number | null; editTurns?: number; oneShotTurns?: number }>(
  rows: T[],
): { oneShotRate: number | null; editTurns?: number; oneShotTurns?: number } {
  const editTurns = sumOptional(rows, (r) => r.editTurns)
  const oneShotTurns = sumOptional(rows, (r) => r.oneShotTurns)
  if (editTurns !== undefined && oneShotTurns !== undefined) {
    return { oneShotRate: editTurns > 0 ? oneShotTurns / editTurns : null, editTurns, oneShotTurns }
  }
  return { oneShotRate: rows.length === 1 ? rows[0]!.oneShotRate : null }
}

// Group rows by key, keeping the cost-descending order every producer emits.
function mergeRows<T, K>(rows: T[], key: (row: T) => K, merge: (group: T[]) => T, cost: (row: T) => number): T[] {
  const groups = new Map<K, T[]>()
  for (const row of rows) {
    const k = key(row)
    const g = groups.get(k)
    if (g) g.push(row)
    else groups.set(k, [row])
  }
  return [...groups.values()].map(merge).sort((a, b) => cost(b) - cost(a))
}

// The breakdowns behind the combined headline: the local `current`/`history`
// with every reachable device's aggregate rows folded in. Merged: the
// headline totals, one-shot rate, activities, models, providers, tools,
// skills, MCP servers and the daily history. Everything else stays this
// device's own: project, session, branch and PR rows (remote payloads are
// sanitized of them), subagents, the efficiency, workflow, retry and routing
// diagnostics, credits, savings, cost basis and the intraday timeline.
export function mergeDevicePayloads(local: MenubarPayload, results: DeviceUsage[]): Pick<MenubarPayload, 'current' | 'history'> {
  const payloads = [
    local,
    ...results.filter((d) => !d.local && d.error === undefined && d.payload !== undefined).map((d) => d.payload as unknown as MenubarPayload),
  ]
  const currents = payloads.map((p) => p.current ?? ({} as Partial<Current>))
  const all = <K extends keyof Current>(field: K): NonNullable<Current[K]> extends Array<infer R> ? R[] : never =>
    currents.flatMap((c) => (c[field] as unknown[] | undefined) ?? []) as never
  const sum = (field: 'cost' | 'calls' | 'sessions' | 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens'): number =>
    currents.reduce((s, c) => s + num(c[field]), 0)

  const providers: Record<string, number> = {}
  for (const c of currents) {
    for (const [name, cost] of Object.entries(c.providers ?? {})) providers[name] = (providers[name] ?? 0) + num(cost)
  }

  const inputTokens = sum('inputTokens')
  const cacheReadTokens = sum('cacheReadTokens')
  const cacheWriteTokens = sum('cacheWriteTokens')
  const estimatedCostUSD = sumOptional(currents, (c) => c.estimatedCostUSD)
  // With peers, this device's own one-shot counts must not pass for the
  // combined ones; mergeOneShot sets them only when every device sent them.
  const { editTurns: _editTurns, oneShotTurns: _oneShotTurns, ...localOnly } = local.current
  const current: Current = {
    ...(payloads.length > 1 ? localOnly : local.current),
    cost: sum('cost'),
    calls: sum('calls'),
    sessions: sum('sessions'),
    // Same rule as the combined headline (see combinedSessionCountBasis).
    ...(payloads.length > 1 ? { sessionCountBasis: combinedSessionCountBasis(currents) } : {}),
    inputTokens,
    outputTokens: sum('outputTokens'),
    cacheReadTokens,
    cacheWriteTokens,
    cacheHitPercent: sessionCacheHitPercent(inputTokens, cacheReadTokens, cacheWriteTokens) ?? 0,
    ...(estimatedCostUSD !== undefined ? { estimatedCostUSD } : {}),
    ...(payloads.length > 1
      ? mergeOneShot(currents.map((c) => ({ oneShotRate: c.oneShotRate ?? null, editTurns: c.editTurns, oneShotTurns: c.oneShotTurns })))
      : {}),
    topActivities: mergeRows(all('topActivities'), (a) => a.name, (g) => {
      const { editTurns: _e, oneShotTurns: _o, ...first } = g[0]!
      return {
        ...first,
        cost: g.reduce((s, a) => s + num(a.cost), 0),
        savingsUSD: g.reduce((s, a) => s + num(a.savingsUSD), 0),
        turns: g.reduce((s, a) => s + num(a.turns), 0),
        ...mergeOneShot<ActivityRow>(g),
      }
    }, (a) => a.cost),
    topModels: mergeRows(all('topModels'), (m) => m.name, (g) => {
      const { estimatedCostUSD: _e, inputTokens: _i, outputTokens: _o, cacheReadTokens: _r, cacheWriteTokens: _w, ...first } = g[0]!
      const optional = {
        estimatedCostUSD: sumOptional(g, (m) => m.estimatedCostUSD),
        inputTokens: sumOptional(g, (m) => m.inputTokens),
        outputTokens: sumOptional(g, (m) => m.outputTokens),
        cacheReadTokens: sumOptional(g, (m) => m.cacheReadTokens),
        cacheWriteTokens: sumOptional(g, (m) => m.cacheWriteTokens),
      }
      return {
        ...first,
        savingsBaselineModel: g.find((m) => m.savingsBaselineModel)?.savingsBaselineModel ?? '',
        cost: g.reduce((s, m) => s + num(m.cost), 0),
        savingsUSD: g.reduce((s, m) => s + num(m.savingsUSD), 0),
        calls: g.reduce((s, m) => s + num(m.calls), 0),
        ...Object.fromEntries(Object.entries(optional).filter(([, v]) => v !== undefined)),
      }
    }, (m) => m.cost),
    providers,
    providerDetails: mergeRows(currents.flatMap(providerDetailsOf), (p) => p.id, (g) => {
      // Per-provider token/session splits are only kept when every device sent them.
      const { inputTokens: _i, outputTokens: _o, sessions: _s, sessionCountBasis: _b, cacheReadTokens: _r, estimatedCostUSD: _e, ...first } = g[0]!
      const sessions = sumOptional(g, (p) => p.sessions)
      // A lone row keeps its own basis; a sum is exact only if every part is.
      const basis = g.length === 1 ? g[0]!.sessionCountBasis : combinedSessionCountBasis(g)
      const optional = {
        estimatedCostUSD: sumEstimated(g),
        inputTokens: sumOptional(g, (p) => p.inputTokens),
        outputTokens: sumOptional(g, (p) => p.outputTokens),
        cacheReadTokens: sumOptional(g, (p) => p.cacheReadTokens),
        sessions,
      }
      return {
        ...first,
        cost: g.reduce((s, p) => s + num(p.cost), 0),
        calls: g.reduce((s, p) => s + num(p.calls), 0),
        hasUsage: g.some((p) => p.hasUsage),
        ...Object.fromEntries(Object.entries(optional).filter(([, v]) => v !== undefined)),
        ...(sessions !== undefined && basis !== undefined ? { sessionCountBasis: basis } : {}),
      }
    }, (p) => p.cost),
    tools: mergeRows(all('tools'), (t) => t.name, (g) => ({ name: g[0]!.name, calls: g.reduce((s, t) => s + num(t.calls), 0) }), (t) => t.calls),
    skills: mergeRows(all('skills'), (k) => k.name, (g) => ({
      name: g[0]!.name,
      turns: g.reduce((s, k) => s + num(k.turns), 0),
      cost: g.reduce((s, k) => s + num(k.cost), 0),
    }), (k) => k.cost),
    mcpServers: mergeRows(all('mcpServers'), (m) => m.name, (g) => ({ name: g[0]!.name, calls: g.reduce((s, m) => s + num(m.calls), 0) }), (m) => m.calls),
  }

  const days = payloads.flatMap((p) => p.history?.daily ?? [])
  const daily = mergeRows(days, (d) => d.date, (g) => ({
    date: g[0]!.date,
    cost: g.reduce((s, d) => s + num(d.cost), 0),
    savingsUSD: g.reduce((s, d) => s + num(d.savingsUSD), 0),
    calls: g.reduce((s, d) => s + num(d.calls), 0),
    inputTokens: g.reduce((s, d) => s + num(d.inputTokens), 0),
    outputTokens: g.reduce((s, d) => s + num(d.outputTokens), 0),
    cacheReadTokens: g.reduce((s, d) => s + num(d.cacheReadTokens), 0),
    cacheWriteTokens: g.reduce((s, d) => s + num(d.cacheWriteTokens), 0),
    topModels: mergeRows(g.flatMap((d) => d.topModels ?? []), (m) => m.name, (ms) => ({
      name: ms[0]!.name,
      cost: ms.reduce((s, m) => s + num(m.cost), 0),
      savingsUSD: ms.reduce((s, m) => s + num(m.savingsUSD), 0),
      calls: ms.reduce((s, m) => s + num(m.calls), 0),
      inputTokens: ms.reduce((s, m) => s + num(m.inputTokens), 0),
      outputTokens: ms.reduce((s, m) => s + num(m.outputTokens), 0),
    }), (m) => m.cost),
  }), () => 0).sort((a, b) => a.date.localeCompare(b.date))

  return { current, history: { ...local.history, daily } }
}

function parseHostPort(input: string, defaultPort: number): { host: string; port: number } {
  const idx = input.lastIndexOf(':')
  if (idx > 0 && /^\d+$/.test(input.slice(idx + 1))) {
    return { host: input.slice(0, idx), port: Number(input.slice(idx + 1)) }
  }
  return { host: input, port: defaultPort }
}

// Pair with a device the user is currently sharing (PIN shown on that device),
// pin its fingerprint, store the issued token, and persist it.
export async function addRemote(
  input: string,
  pin: string,
  opts: { defaultPort: number; dir?: string },
): Promise<RemoteDevice> {
  const dir = opts.dir ?? getSharingDir()
  const identity = await loadOrCreateIdentity(dir)
  const { host, port } = parseHostPort(input, opts.defaultPort)

  const h = await hello({ identity, host, port })
  if (h.status !== 200) throw new Error(`could not reach a CodeBurn device at ${host}:${port}`)
  const info = h.json as { fingerprint: string; name: string }

  const pr = await pair({ identity, host, port, expectedFingerprint: info.fingerprint }, pin, identity.name)
  if (pr.status !== 200) {
    const err = (pr.json as { error?: string })?.error ?? `HTTP ${pr.status}`
    throw new Error(`pairing failed: ${err}`)
  }
  const token = (pr.json as { token: string }).token

  const device: RemoteDevice = { name: info.name, host, port, fingerprint: info.fingerprint, token, addedAt: Date.now() }
  const remotes = (await loadRemotes(dir)).filter((r) => r.fingerprint !== device.fingerprint)
  remotes.push(device)
  await saveRemotes(remotes, dir)
  return device
}

// Pair with a discovered device using approve-style pairing (no PIN). The owner
// of that device approves on their screen after confirming the matching code.
export async function linkRemote(
  d: DiscoveredDevice,
  opts: { dir?: string; onCode?: (code: string) => void } = {},
): Promise<RemoteDevice> {
  const dir = opts.dir ?? getSharingDir()
  const identity = await loadOrCreateIdentity(dir)
  const code = pairingCode(identity.fingerprint, d.fingerprint)
  opts.onCode?.(code)
  const r = await pairRequest({ identity, host: d.host, port: d.port, expectedFingerprint: d.fingerprint }, identity.name)
  if (r.status !== 200) {
    throw new Error(r.status === 403 ? 'the other device declined' : `pairing failed (HTTP ${r.status})`)
  }
  const token = (r.json as { token: string }).token
  const device: RemoteDevice = { name: d.name, host: d.host, port: d.port, fingerprint: d.fingerprint, token, addedAt: Date.now() }
  const remotes = (await loadRemotes(dir)).filter((x) => x.fingerprint !== device.fingerprint)
  remotes.push(device)
  await saveRemotes(remotes, dir)
  return device
}

// Pull this machine's usage plus every paired remote's, each kept separate.
export async function pullDevices(
  localGetUsage: (q: UsageQuery) => Promise<DevicePayload>,
  query: UsageQuery,
  localName: string,
  opts: { dir?: string } = {},
): Promise<DeviceUsage[]> {
  const dir = opts.dir ?? getSharingDir()
  const identity = await loadOrCreateIdentity(dir)
  const remotes = await loadRemotes(dir)

  const local: DeviceUsage = { id: 'local', name: localName, local: true, payload: await localGetUsage(query) }
  // Pull every remote concurrently and isolate failures, so one slow or
  // powered-off device degrades to an error row instead of blocking the rest.
  const remoteResults = await Promise.all(
    remotes.map(async (r): Promise<DeviceUsage> => {
      try {
        const res = await fetchUsage({ identity, host: r.host, port: r.port, expectedFingerprint: r.fingerprint }, r.token, query)
        // Re-sanitize on receipt: do not trust the sender to have stripped its
        // own project names/sessions (it may run an older build). Belt and
        // suspenders alongside the sender-side sanitize.
        if (res.status === 200) {
          const payload = sanitizeForSharing(res.json as MenubarPayload)
          // An older peer ignores `provider` and answers with every provider;
          // counting that under a single provider would overstate it.
          if (query.provider && query.provider !== 'all' && payload.providerFilter !== query.provider) {
            return { id: r.fingerprint, name: r.name, local: false, error: 'cannot filter by provider (update codeburn there)' }
          }
          return { id: r.fingerprint, name: r.name, local: false, payload }
        }
        return { id: r.fingerprint, name: r.name, local: false, error: res.status === 401 ? 'not authorized (re-pair?)' : `HTTP ${res.status}` }
      } catch (e) {
        return { id: r.fingerprint, name: r.name, local: false, error: e instanceof Error ? e.message : String(e) }
      }
    }),
  )
  return [local, ...remoteResults]
}

// Joined "Totals by machine" report: one row per device plus a bold Combined
// row. Tokens are shown as full, comma-grouped numbers.
export function renderDevices(results: DeviceUsage[]): string {
  const n = (x: number): string => Math.round(x).toLocaleString()
  const money = (x: number): string => formatCost(x).replace(/(?<!\.\d*)(\d)(?=(\d{3})+(\.|$))/g, '$1,')
  const summary = summarizeDeviceUsage(results)
  const rows = summary.perDevice.map((d) => ({
    name: d.name + (d.local ? ' (this Mac)' : ''),
    error: d.error,
    cost: d.cost,
    input: d.inputTokens,
    output: d.outputTokens,
    cacheCreate: d.cacheCreateTokens,
    cacheRead: d.cacheReadTokens,
    total: d.totalTokens,
  }))
  const combined = summary.combined

  const tableRows = [
    ...rows.map((r) =>
      r.error
        ? [r.name, r.error, '-', '-', '-', '-', '-']
        : [r.name, money(r.cost), n(r.total), n(r.input), n(r.output), n(r.cacheCreate), n(r.cacheRead)],
    ),
    ['Combined', money(combined.cost), n(combined.totalTokens), n(combined.inputTokens), n(combined.outputTokens), n(combined.cacheCreateTokens), n(combined.cacheReadTokens)],
  ]
  const table = renderTable(
    [
      { header: 'Host' },
      { header: 'Cost', right: true },
      { header: 'Total tokens', right: true },
      { header: 'Input', right: true },
      { header: 'Output', right: true },
      { header: 'Cache create', right: true },
      { header: 'Cache read', right: true },
    ],
    tableRows,
    { boldRows: new Set([tableRows.length - 1]) },
  )
  const heading = new Chalk({}).cyan('Totals by machine')
  return heading + '\n' + table + '\n'
}
