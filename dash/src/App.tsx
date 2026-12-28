import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'

import {
  approvePairing,
  fetchDevices,
  PERIODS,
  shareStatus,
  startShare,
  stopShare,
  type DeviceUsage,
  type Payload,
  type Period,
} from '@/lib/api'
import { cn, fmtNum, fmtTokens, formatSessionCount, usd } from '@/lib/utils'
import { Card } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { MetricCard } from '@/components/MetricCard'
import { BarList, type BarItem } from '@/components/BarList'
import { DataTable } from '@/components/DataTable'
import { GranularUsageChart, DeviceUsageChart, type Unit } from '@/components/UsageChart'
import { DeviceSearchModal } from '@/components/DeviceSearchModal'
import { ContextExplorer } from '@/components/ContextExplorer'
import { WorkflowPanel, hasWorkflowContent } from '@/components/WorkflowPanel'
import { Punchcard } from '@/components/Punchcard'

const n = (v: number | undefined): number => v ?? 0

function Panel({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Card className="px-5 py-4">
      <h2 className="mb-3.5 text-[11px] font-semibold uppercase tracking-[0.12em] text-heading">{title}</h2>
      {children}
    </Card>
  )
}

function SideLink({ active, onClick, children }: { active: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'flex items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[13.5px] transition-colors max-md:min-h-9',
        active ? 'bg-interactive-secondary font-medium text-foreground' : 'font-light text-muted-foreground hover:text-foreground',
      )}
    >
      <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full', active ? 'bg-primary' : 'bg-transparent')} />
      <span className="truncate">{children}</span>
    </button>
  )
}

function Switch({ on }: { on: boolean }) {
  return (
    <span
      className={cn(
        'relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors',
        on ? 'bg-primary' : 'bg-interactive-secondary ring-1 ring-inset ring-border',
      )}
    >
      <span className={cn('inline-block h-3 w-3 transform rounded-full bg-card shadow-sm transition-transform', on ? 'translate-x-3.5' : 'translate-x-0.5')} />
    </span>
  )
}

function Stat({ label: lbl, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between text-sm">
      <span className="text-tertiary-foreground">{lbl}</span>
      <span className="tabular-nums text-foreground">{value}</span>
    </div>
  )
}

// One device's full dashboard. Remote devices arrive sanitized, so their
// project and session detail is intentionally absent.
/** Honest partiality: a payload from a producer that answers a cold start from
 *  the files the period needs and indexes the rest behind it says so with
 *  `hydration.complete: false`. Absent (every one-shot CLI output, and any
 *  older CLI) means a full parse, so nothing is shown. */
function IndexingNotice({ payload }: { payload?: Payload }) {
  const hydration = payload?.hydration
  if (!hydration || hydration.complete) return null
  return (
    <div role="status" className="mb-3 border-l-2 border-primary px-2.5 py-1 text-[12px] text-muted-foreground">
      Indexing history · {Math.min(hydration.indexedFiles, hydration.totalFiles)}/{hydration.totalFiles} files · totals below cover what is indexed so far
    </div>
  )
}

function DeviceView({ payload, isRemote, unit }: { payload?: Payload; isRemote: boolean; unit: Unit }) {
  const c = payload?.current
  // Cache cards read the period-scoped `current` totals, matching Cost/Calls/
  // Tokens. `history.daily` is the 365-day backfill that feeds the trend chart
  // only; summing it here over-counted the cards for shorter periods (issue 583).
  const cacheWrite = c?.cacheWriteTokens ?? 0
  const cacheRead = c?.cacheReadTokens ?? 0
  const toolBars: BarItem[] = c
    ? Object.entries(c.providers).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).map(([k, v]) => ({ name: k, value: v, display: usd(v) }))
    : []
  const activityBars: BarItem[] = c
    ? c.topActivities.filter((a) => a.cost > 0).map((a) => ({ name: a.name, value: a.cost, display: usd(a.cost) }))
    : []
  // Workflow rides beside Model efficiency only when it carries data. Without
  // it the row is a single full-width Model efficiency panel, so an older peer
  // (no workflow block) renders exactly as the dashboard did before.
  const workflowPanel = c && hasWorkflowContent(c) ? (
    <Panel title="Workflow">
      <WorkflowPanel current={c} />
    </Panel>
  ) : null
  const timeline = payload?.history.timeline

  return (
    <>
      <Card className="mb-3 overflow-hidden">
        <div className="flex items-end justify-between px-5 pt-4">
          <div>
            <div className="text-xs text-tertiary-foreground">
              {c ? `${fmtNum(c.calls)} calls · ${formatSessionCount(c.sessions, c.sessionCountBasis)}` : ' '}
            </div>
            <div className="mt-1 font-display text-4xl tracking-tight tabular-nums text-primary">
              {c ? (unit === 'tokens' ? fmtTokens(c.inputTokens + c.outputTokens) : usd(c.cost)) : <Skeleton className="h-10 w-36" />}
            </div>
          </div>
        </div>
        <div className="mt-3 h-64 px-2 pb-2">
          {!payload ? <Skeleton className="mx-3 mb-3 h-[228px]" /> : (
            <GranularUsageChart daily={payload.history.daily} timeline={payload.history.timeline} unit={unit} />
          )}
        </div>
      </Card>

      <div className="mb-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
        {c ? (
          <>
            <MetricCard label="Cost" value={usd(c.cost)} accent />
            <MetricCard
              label="Tokens"
              value={fmtTokens(c.inputTokens + c.outputTokens)}
              sub={`in ${fmtTokens(c.inputTokens)} / out ${fmtTokens(c.outputTokens)}`}
            />
            <MetricCard label="Calls" value={fmtNum(c.calls)} />
            <MetricCard label="Sessions" value={formatSessionCount(c.sessions, c.sessionCountBasis)} />
            <MetricCard label="Cache hit" value={`${(c.cacheHitPercent || 0).toFixed(1)}%`} />
            <MetricCard label="Cache write" value={fmtTokens(cacheWrite)} />
            <MetricCard label="Cache read" value={fmtTokens(cacheRead)} />
            <MetricCard label="One-shot" value={c.oneShotRate == null ? '—' : `${Math.round(c.oneShotRate * 100)}%`} />
          </>
        ) : (
          Array.from({ length: 8 }).map((_, i) => <Skeleton key={i} className="h-20" />)
        )}
      </div>

      <div className="mb-3 grid gap-3 lg:grid-cols-2">
        <Panel title="By tool">
          <BarList items={toolBars} total={c?.cost} />
        </Panel>
        <Panel title="Top models">
          <DataTable
            columns={[
              { key: 'name', label: 'Model' },
              { key: 'cost', label: 'Cost', num: true },
              { key: 'calls', label: 'Calls', num: true },
              { key: 'savings', label: 'Savings', num: true },
            ]}
            rows={(c?.topModels ?? []).filter((m) => m.cost > 0).slice(0, 8).map((m) => ({
              name: m.name,
              cost: usd(m.cost),
              calls: fmtNum(m.calls),
              savings: usd(m.savingsUSD),
            }))}
          />
          {/* $0 rows never make the table (the cost sort buries them), so the
              panel names them instead: usage ran, the figure is unknown, not
              zero. Same "counted at $0" wording every other consumer uses. */}
          {(c?.unpricedModels ?? []).length > 0 && (() => {
            const unpriced = c!.unpricedModels!
            const tokens = unpriced.reduce((s, m) => s + m.tokens, 0)
            const headline = unpriced.length === 1
              ? `1 model counted at $0 · ${fmtTokens(tokens)} tokens — cost unknown, not zero: ${unpriced[0].model}`
              : `${unpriced.length} models counted at $0 · ${fmtTokens(tokens)} tokens — cost unknown, not zero`
            return (
              <div className="mt-3 border-t border-border pt-3 text-xs text-tertiary-foreground">
                {headline}
                <span className="text-tertiary-foreground/80">
                  {' '}(fix with <code>codeburn model-alias</code> / <code>price-override</code>)
                </span>
              </div>
            )
          })()}
        </Panel>
      </div>

      <div className={cn('mb-3 grid gap-3', workflowPanel && 'lg:grid-cols-2')}>
        <Panel title="Model efficiency">
          <DataTable
            columns={[
              { key: 'name', label: 'Model' },
              { key: 'costPerEdit', label: 'Cost/edit', num: true },
              { key: 'oneShot', label: 'One-shot', num: true },
            ]}
            rows={(c?.modelEfficiency ?? []).slice(0, 10).map((m) => ({
              name: m.name,
              costPerEdit: usd(m.costPerEdit),
              // modelEfficiency.oneShotRate arrives as a PERCENT (0-100),
              // unlike current.oneShotRate which is a fraction - the TUI and
              // menubar render it verbatim; multiplying again showed 10000%.
              oneShot: `${Math.round(m.oneShotRate)}%`,
            }))}
          />
        </Panel>
        {workflowPanel}
      </div>

      {timeline && (
        <div className="mb-3">
          <Panel title="Spend punchcard">
            <Punchcard timeline={timeline} />
          </Panel>
        </div>
      )}

      <div className="mb-3 grid gap-3 lg:grid-cols-2">
        <Panel title="Top projects">
          {isRemote ? (
            <p className="py-6 text-center text-sm text-tertiary-foreground">
              Project and session detail stays on that device. Only totals are shared.
            </p>
          ) : (
            <DataTable
              columns={[
                { key: 'name', label: 'Project' },
                { key: 'cost', label: 'Cost', num: true },
                { key: 'sessions', label: 'Sessions', num: true },
                { key: 'avgCost', label: 'Avg/session', num: true },
              ]}
              rows={(c?.topProjects ?? []).slice(0, 10).map((p) => ({
                name: p.name,
                cost: usd(p.cost),
                sessions: formatSessionCount(p.sessions, p.sessionCountBasis),
                avgCost: p.sessionCountBasis === 'identity' && p.avgCostPerSession != null ? usd(p.avgCostPerSession) : '—',
              }))}
            />
          )}
        </Panel>
        <Panel title="By activity">
          <BarList items={activityBars} total={c?.cost} />
        </Panel>
      </div>

      <div className="mb-3 grid gap-3 lg:grid-cols-2">
        <Panel title="Subagents">
          <DataTable
            columns={[
              { key: 'name', label: 'Subagent' },
              { key: 'calls', label: 'Calls', num: true },
              { key: 'cost', label: 'Cost', num: true },
            ]}
            rows={(c?.subagents ?? []).slice(0, 10).map((s) => ({ name: s.name, calls: fmtNum(s.calls), cost: usd(s.cost) }))}
          />
        </Panel>
        <Panel title="Skills">
          <DataTable
            columns={[
              { key: 'name', label: 'Skill' },
              { key: 'turns', label: 'Turns', num: true },
              { key: 'cost', label: 'Cost', num: true },
            ]}
            rows={(c?.skills ?? []).slice(0, 10).map((s) => ({ name: s.name, turns: fmtNum(s.turns), cost: usd(s.cost) }))}
          />
        </Panel>
      </div>

      <div className="mb-3 grid gap-3 lg:grid-cols-2">
        <Panel title="MCP servers">
          <DataTable
            columns={[
              { key: 'name', label: 'Server' },
              { key: 'calls', label: 'Calls', num: true },
            ]}
            rows={(c?.mcpServers ?? []).slice(0, 10).map((m) => ({ name: m.name, calls: fmtNum(m.calls) }))}
          />
        </Panel>
        <Panel title="Savings & waste">
          {c ? (
            <div className="flex flex-col gap-3 py-1">
              <Stat label="Local-model savings" value={usd(c.localModelSavings?.totalUSD)} />
              <Stat
                label={`Retry tax${c.retryTax?.retries ? ` (${fmtNum(c.retryTax.retries)} retries)` : ''}`}
                value={usd(c.retryTax?.totalUSD)}
              />
              <Stat label="Routing waste (potential)" value={usd(c.routingWaste?.totalSavingsUSD)} />
            </div>
          ) : (
            <Skeleton className="h-20" />
          )}
        </Panel>
      </div>

      <Panel title="Tools">
        <DataTable
          columns={[
            { key: 'name', label: 'Tool' },
            { key: 'calls', label: 'Calls', num: true },
          ]}
          rows={(c?.tools ?? []).slice(0, 14).map((t) => ({ name: t.name, calls: fmtNum(t.calls) }))}
        />
      </Panel>
    </>
  )
}

// The "All devices" view: combined totals plus a per-device breakdown. Devices
// are summed for display only; nothing is merged on the server.
function CombinedView({ devices, unit,synced }: { devices: DeviceUsage[]; unit: Unit; synced?:import('./lib/api').SyncSummary }) {
  const rows = devices.map((d) => {
    const c = d.payload?.current
    return {
      name: d.name,
      local: d.local,
      cost: n(c?.cost),
      tokens: n(c?.inputTokens) + n(c?.outputTokens)+n(c?.cacheReadTokens)+n(c?.cacheWriteTokens),
      calls: n(c?.calls),
      sessions: n(c?.sessions),
      error: d.error,
    }
  })
  const rawTotal = rows.reduce(
    (a, r) => ({ cost: a.cost + r.cost, tokens: a.tokens + r.tokens, calls: a.calls + r.calls, sessions: a.sessions + r.sessions }),
    { cost: 0, tokens: 0, calls: 0, sessions: 0 },
  )
  const saved = synced?.aligned && synced.daily?.length===devices.length ? synced : undefined
  const total = saved ?? rawTotal
  const chartDevices = saved ? devices.map((device,i)=>({...device,payload:device.payload?{...device.payload,history:{...device.payload.history,daily:saved.daily![i].map(d=>({...d,topModels:[]}))}}:device.payload})) : devices
  const reachable = devices.filter((d) => d.payload).length

  const providers = new Map<string, number>()
  const models = new Map<string, number>()
  const activities = new Map<string, number>()
  let inTok = 0
  let outTok = 0
  let cacheWrite = 0
  let cacheRead = 0
  for (const d of devices) {
    const c = d.payload?.current
    if (!c) continue
    inTok += c.inputTokens
    outTok += c.outputTokens
    // Period-scoped per device (was summing each device's 365-day backfill, issue 583).
    // `?? 0` mirrors DeviceView and guards the un-normalized bootstrap payload,
    // where an older peer may not carry these fields yet (avoids NaN).
    cacheWrite += c.cacheWriteTokens ?? 0
    cacheRead += c.cacheReadTokens ?? 0
    for (const [k, v] of Object.entries(c.providers)) providers.set(k, (providers.get(k) ?? 0) + v)
    for (const m of c.topModels) models.set(m.name, (models.get(m.name) ?? 0) + m.cost)
    for (const a of c.topActivities) activities.set(a.name, (activities.get(a.name) ?? 0) + a.cost)
  }
  if(saved){
    inTok=saved.inputTokens
    outTok=saved.outputTokens
    cacheRead=saved.cacheReadTokens
    cacheWrite=saved.cacheWriteTokens
  }
  const toolBars: BarItem[] = [...providers.entries()]
    .filter(([, v]) => v > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => ({ name: k, value: v, display: usd(v) }))
  const modelBars: BarItem[] = [...models.entries()]
    .filter(([, v]) => v > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([k, v]) => ({ name: k, value: v, display: usd(v) }))
  const taskBars: BarItem[] = [...activities.entries()]
    .filter(([, v]) => v > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => ({ name: k, value: v, display: usd(v) }))

  return (
    <>
      <Card className="mb-3 overflow-hidden">
        <div className="flex items-end justify-between px-5 pt-4">
          <div>
            <div className="text-xs text-tertiary-foreground">{`${reachable} device${reachable === 1 ? '' : 's'} · ${fmtNum(total.calls)} calls`}</div>
            <div className="mt-1 font-display text-4xl tracking-tight tabular-nums text-primary">
              {unit === 'tokens' ? fmtTokens(total.tokens) : usd(total.cost)}
            </div>
          </div>
        </div>
        {synced&&!saved&&<p className="px-5 pt-2 text-xs text-tertiary-foreground">Synced · {new Date(synced.oldest).toLocaleString()} · {usd(synced.cost)} · {fmtNum(synced.calls)} calls · {fmtTokens(synced.tokens)} tokens incl. cache{synced.coverage.includes('sessions')?' · '+fmtNum(synced.sessions)+' linked sessions':''}</p>}
        <div className="mt-3 h-64 px-2 pb-2">
          <DeviceUsageChart devices={chartDevices} unit={unit} />
        </div>
      </Card>

      <div className="mb-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
        <MetricCard label="Total cost" value={usd(total.cost)} accent />
        <MetricCard label="Tokens" value={fmtTokens(total.tokens)} sub={`in ${fmtTokens(inTok)} / out ${fmtTokens(outTok)}`} />
        <MetricCard label="Calls" value={fmtNum(total.calls)} />
        <MetricCard label={saved?"Linked sessions":"Sessions"} value={fmtNum(total.sessions)} />
        <MetricCard label="Cache write" value={fmtTokens(cacheWrite)} />
        <MetricCard label="Cache read" value={fmtTokens(cacheRead)} />
        <MetricCard label="Devices" value={String(reachable)} />
      </div>

      <Panel title="By device">
        <DataTable
          columns={[
            { key: 'device', label: 'Device' },
            { key: 'cost', label: 'Cost', num: true },
            { key: 'tokens', label: 'Tokens', num: true },
            { key: 'calls', label: 'Calls', num: true },
            { key: 'sessions', label: 'Sessions', num: true },
          ]}
          rows={rows.map((r) => ({
            device: r.name + (r.local ? ' · this Mac' : ''),
            cost: r.error ? <span className="text-tertiary-foreground">unreachable</span> : usd(r.cost),
            tokens: r.error ? '—' : fmtTokens(r.tokens),
            calls: r.error ? '—' : fmtNum(r.calls),
            sessions: r.error ? '—' : fmtNum(r.sessions),
          }))}
        />
      </Panel>

      <div className="mt-3 grid gap-3 lg:grid-cols-2">
        <Panel title="By task (all devices)">
          <BarList items={taskBars} total={total.cost} />
        </Panel>
        <Panel title="By tool (all devices)">
          <BarList items={toolBars} total={total.cost} />
        </Panel>
      </div>

      <div className="mt-3">
        <Panel title="Top models (all devices)">
          <BarList items={modelBars} total={total.cost} />
        </Panel>
      </div>
    </>
  )
}

// Theme toggle: mirrors the .dark class set by the index.html pre-paint script
// and persists the choice to the same localStorage key.
function ThemeToggle() {
  const [dark, setDark] = useState(() => document.documentElement.classList.contains('dark'))
  const toggle = () => {
    const next = !dark
    setDark(next)
    document.documentElement.classList.toggle('dark', next)
    try {
      localStorage.setItem('codeburn-theme', next ? 'dark' : 'light')
    } catch {
      // storage disabled (some embeds/webviews): persist nothing, OS theme wins next load
    }
  }
  return (
    <button
      type="button"
      onClick={toggle}
      aria-label={dark ? 'Switch to light mode' : 'Switch to dark mode'}
      title={dark ? 'Switch to light mode' : 'Switch to dark mode'}
      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-border bg-card text-tertiary-foreground transition-colors hover:bg-interactive-secondary hover:text-foreground max-md:h-9 max-md:w-9 max-md:shrink-0"
    >
      {dark ? (
        <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
          <path d="M14 8.53A6 6 0 1 1 7.47 2 4.67 4.67 0 0 0 14 8.53Z" />
        </svg>
      ) : (
        <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
          <circle cx="8" cy="8" r="3.1" />
          <path d="M8 1.8v1.7M8 12.5v1.7M1.8 8h1.7M12.5 8h1.7M3.5 3.5l1.2 1.2M11.3 11.3l1.2 1.2M12.5 3.5l-1.2 1.2M4.7 11.3l-1.2 1.2" />
        </svg>
      )}
    </button>
  )
}

export function App() {
  const [page, setPage] = useState<'usage' | 'context'>('usage')
  const [period, setPeriod] = useState<Period>('today')
  const [provider, setProvider] = useState('all')
  const [view, setView] = useState<string>('all')
  const [unit, setUnit] = useState<Unit>('cost')
  const [searchOpen, setSearchOpen] = useState(false)
  // Mobile only: the sidebar collapses to an off-canvas drawer below md.
  // On desktop this flag is inert (the max-md: transform classes don't apply).
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [responded, setResponded] = useState<Set<string>>(new Set())

  const qc = useQueryClient()

  const { data, isError, error, refetch } = useQuery({
    queryKey: ['devices', period, provider],
    queryFn: () => fetchDevices(period, provider),
    initialData: () => (period === 'today' && provider === 'all' ? window.__CODEBURN_BOOTSTRAP__ : undefined),
    // Bootstrap paints instantly but is stale by definition, so refetch at once
    // (the default 30s staleTime would otherwise hide a live peer until then).
    initialDataUpdatedAt: 0,
    // When devices are paired, re-pull periodically so a device that briefly
    // dropped (asleep/network blip) reappears on its own instead of staying
    // gone until you switch tabs.
    refetchInterval: (q) => ((q.state.data?.devices?.some((d) => !d.local) ?? false) ? 20000 : false),
  })

  const { data: shareInfo } = useQuery({
    queryKey: ['share'],
    queryFn: shareStatus,
    refetchInterval: (q) => (q.state.data?.sharing ? 2500 : 8000),
  })

  const refreshShare = () => qc.invalidateQueries({ queryKey: ['share'] })
  const toggleShare = async () => {
    if (shareInfo?.sharing) await stopShare()
    else await startShare(shareInfo?.always ?? false)
    refreshShare()
  }
  const toggleAlways = async () => {
    await startShare(!(shareInfo?.always ?? false))
    refreshShare()
  }
  const respondPairing = async (id: string, approve: boolean) => {
    setResponded((s) => new Set(s).add(id)) // drop it from the prompt at once so it can't be double-clicked
    await approvePairing(id, approve)
    refreshShare()
    void refetch()
  }
  const pending = (shareInfo?.pending ?? []).filter((p) => !responded.has(p.id))

  // Only show devices we could actually reach; an unreachable paired device is
  // hidden entirely rather than shown as an error row.
  const devices = (data?.devices ?? []).filter((d) => d.payload)
  const local = devices.find((d) => d.local)
  const multi = devices.some((d) => !d.local)
  const viewing = view === 'all' ? undefined : devices.find((d) => d.id === view)
  const primary = viewing ?? local
  const c0 = primary?.payload?.current

  // #1111: the dashboard opens on Today and falls back to 7 days once, when the
  // first local payload shows today still has no sessions. Disarmed by the
  // period picker, so it can never move a period the user chose.
  const autoPeriod = useRef(true)
  useEffect(() => {
    const sessions = local?.payload?.current?.sessions
    if (!autoPeriod.current || sessions === undefined) return
    autoPeriod.current = false
    if (period === 'today' && sessions === 0) setPeriod('week')
  }, [local, period])

  const providerOptions = useMemo(
    () =>
      (c0?.providerDetails ?? Object.entries(c0?.providers ?? {}).map(([id, cost]) => ({ id, label: id, cost })))
        .filter((p) => p.cost > 0)
        .sort((a, b) => b.cost - a.cost),
    [c0],
  )

  // If the device you're viewing drops off (slept/unreachable), fall back to
  // All devices instead of showing an empty panel with nothing selected.
  useEffect(() => {
    if (view !== 'all' && data && !devices.some((d) => d.id === view)) setView('all')
  }, [view, devices, data])

  // If the selected provider isn't present on the current view, reset to all
  // (otherwise a healthy device shows empty under a filter it has no data for).
  useEffect(() => {
    if (provider !== 'all' && c0 && !providerOptions.some((p) => p.id === provider)) setProvider('all')
  }, [provider, providerOptions, c0])

  // Follow the OS theme live while the user has no explicit preference, so
  // flipping the system theme updates the dashboard without a reload.
  useEffect(() => {
    const mql = window.matchMedia('(prefers-color-scheme: dark)')
    const apply = () => {
      let saved: string | null = null
      try {
        saved = localStorage.getItem('codeburn-theme')
      } catch {
        // storage disabled: OS theme only
      }
      if (saved !== 'dark' && saved !== 'light') {
        document.documentElement.classList.toggle('dark', mql.matches)
      }
    }
    mql.addEventListener('change', apply)
    return () => mql.removeEventListener('change', apply)
  }, [])

  const showCombined = multi && view === 'all'
  const viewTitle = showCombined ? 'All devices' : (primary ? primary.name + (primary.local ? ' · this Mac' : '') : 'Loading…')
  const label = local?.payload?.current?.label ?? ''

  return (
    <div className="min-h-screen bg-outer-background p-2.5 max-md:min-h-[100dvh]">
      <div className="flex h-[calc(100vh-20px)] flex-col gap-2.5 max-md:h-[calc(100dvh-20px)]">
        <header className="flex h-12 shrink-0 items-center gap-4 rounded-md border border-border bg-card px-5 shadow-[0_2px_8px_rgba(0,0,0,0.03)] dark:shadow-[0_2px_8px_rgba(0,0,0,0.5)] max-md:h-auto max-md:flex-wrap max-md:gap-3 max-md:px-3 max-md:py-2">
          <button
            type="button"
            onClick={() => setSidebarOpen(true)}
            aria-label="Open menu"
            aria-expanded={sidebarOpen}
            aria-controls="dashboard-sidebar"
            className="-ml-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-foreground transition-colors hover:bg-interactive-secondary md:hidden"
          >
            <svg viewBox="0 0 16 16" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
              <path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" />
            </svg>
          </button>
          <div className="flex shrink-0 items-center gap-2">
            <img src="/codeburn-logo.png" alt="CodeBurn" className="h-6 w-6" />
            <span className="text-lg font-semibold tracking-[-0.02em] text-foreground">
              Code<span className="text-brand">Burn</span>
            </span>
            <span className="ml-1 text-[11px] font-light uppercase tracking-[0.14em] text-tertiary-foreground max-sm:hidden">usage</span>
          </div>

          <div className="ml-6 flex shrink-0 rounded-md border border-border bg-interactive-secondary p-0.5 max-md:ml-2">
            {(['usage', 'context'] as const).map((pg) => (
              <button
                key={pg}
                type="button"
                onClick={() => setPage(pg)}
                className={cn(
                  'rounded-[5px] px-3 py-1 text-xs font-medium whitespace-nowrap transition-colors',
                  page === pg ? 'bg-active-primary text-foreground shadow-sm' : 'text-tertiary-foreground hover:text-foreground',
                )}
              >
                {pg === 'usage' ? 'Usage' : 'Context'}
              </button>
            ))}
          </div>

          {/* All widths: min-w-0 + overflow-x-auto contain mid-width overflow. Below md: full-width second row so ~390px isn't a ~22px clip. */}
          <div className="ml-auto flex min-w-0 items-center gap-2 overflow-x-auto [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden max-md:ml-0 max-md:w-full max-md:basis-full">
            {page === 'usage' && (
            <>
            <div className="flex shrink-0 rounded-md border border-border bg-interactive-secondary p-0.5">
              {PERIODS.map((p) => (
                <button
                  key={p.key}
                  type="button"
                  onClick={() => { autoPeriod.current = false; setPeriod(p.key) }}
                  className={cn(
                    'rounded-[5px] px-3 py-1 text-xs font-medium whitespace-nowrap transition-colors max-md:inline-flex max-md:min-h-9 max-md:items-center max-md:justify-center',
                    period === p.key ? 'bg-active-primary text-foreground shadow-sm' : 'text-tertiary-foreground hover:text-foreground',
                  )}
                >
                  {p.label}
                </button>
              ))}
            </div>
            <div className="flex shrink-0 rounded-md border border-border bg-interactive-secondary p-0.5">
              {(['cost', 'tokens'] as Unit[]).map((u) => (
                <button
                  key={u}
                  type="button"
                  onClick={() => setUnit(u)}
                  className={cn(
                    'rounded-[5px] px-3 py-1 text-xs font-medium whitespace-nowrap transition-colors max-md:inline-flex max-md:min-h-9 max-md:items-center max-md:justify-center',
                    unit === u ? 'bg-active-primary text-foreground shadow-sm' : 'text-tertiary-foreground hover:text-foreground',
                  )}
                >
                  {u === 'cost' ? 'Cost' : 'Tokens'}
                </button>
              ))}
            </div>
            <select
              value={provider}
              onChange={(e) => setProvider(e.target.value)}
              className="shrink-0 rounded-md border border-border bg-card px-3 py-1.5 text-xs text-foreground outline-none max-md:min-h-9"
            >
              <option value="all">All tools</option>
              {providerOptions.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </select>
            </>
            )}
            <ThemeToggle />
          </div>
        </header>

        <div className="flex min-h-0 flex-1 gap-2.5">
          {sidebarOpen && (
            <button
              type="button"
              aria-label="Close menu"
              onClick={() => setSidebarOpen(false)}
              className="fixed inset-0 z-30 bg-black/40 md:hidden"
            />
          )}
          <aside
            id="dashboard-sidebar"
            className={cn(
              'flex w-60 shrink-0 flex-col gap-5 overflow-y-auto rounded-md border border-border bg-card p-5',
              'max-md:fixed max-md:inset-y-0 max-md:left-0 max-md:z-40 max-md:rounded-none max-md:shadow-2xl max-md:transition-[transform,visibility] max-md:duration-200 max-md:ease-out',
              // Closed below md: slide off-canvas AND go visibility:hidden so its
              // links leave the tab order / a11y tree (not just visually hidden).
              sidebarOpen ? 'max-md:visible max-md:translate-x-0' : 'max-md:invisible max-md:-translate-x-full',
            )}
          >
            <button
              type="button"
              aria-label="Close menu"
              onClick={() => setSidebarOpen(false)}
              className="absolute right-3 top-3 flex h-9 w-9 items-center justify-center rounded-md text-tertiary-foreground transition-colors hover:bg-interactive-secondary hover:text-foreground md:hidden"
            >
              <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
                <path d="M4 4l8 8M12 4l-8 8" />
              </svg>
            </button>
            {page === 'usage' && (
            <>
            <div className="flex flex-col gap-1">
              <p className="mb-1 px-2.5 text-[11px] font-semibold uppercase tracking-[0.12em] text-heading">Devices</p>
              {multi && (
                <SideLink active={view === 'all'} onClick={() => { setView('all'); setSidebarOpen(false) }}>
                  All devices
                </SideLink>
              )}
              {devices.map((d) => (
                <SideLink
                  key={d.id}
                  active={view === d.id || (!multi && view === 'all' && d.local)}
                  onClick={() => { setView(d.id); setSidebarOpen(false) }}
                >
                  {d.name}
                  {d.local ? ' · this Mac' : ''}
                </SideLink>
              ))}
              {devices.length === 0 && <p className="px-2.5 py-1 text-xs text-tertiary-foreground">Loading…</p>}
            </div>

            <button
              type="button"
              onClick={() => { setSearchOpen(true); setSidebarOpen(false) }}
              className="flex items-center justify-center gap-2 rounded-md border border-border px-3 py-2 text-xs font-medium text-foreground transition-colors hover:bg-interactive-secondary max-md:min-h-9"
            >
              <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
                <circle cx="7" cy="7" r="4.5" />
                <path d="M10.5 10.5L14 14" />
              </svg>
              Search local devices
            </button>
            </>
            )}

            <div className="border-t border-border pt-4">
              <p className="mb-2 px-2.5 text-[11px] font-semibold uppercase tracking-[0.12em] text-heading">Share</p>
              <button
                type="button"
                onClick={() => void toggleShare()}
                className="flex w-full items-center justify-between rounded-md px-2.5 py-1.5 text-[13.5px] text-foreground transition-colors hover:bg-interactive-secondary max-md:min-h-9"
              >
                <span>Share this device</span>
                <Switch on={!!shareInfo?.sharing} />
              </button>
              {shareInfo?.sharing && (
                <div className="mt-1.5 px-2.5">
                  <p className="text-[11px] leading-relaxed text-tertiary-foreground">
                    Discoverable as &ldquo;{shareInfo.name}&rdquo; · {shareInfo.peers} paired
                  </p>
                  <label className="mt-2 flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                    <input
                      type="checkbox"
                      checked={shareInfo.always}
                      onChange={() => void toggleAlways()}
                      className="h-3.5 w-3.5 accent-primary"
                    />
                    Keep sharing always
                  </label>
                </div>
              )}
            </div>

            <div className="mt-auto border-t border-border pt-4">
              <p className="text-[11px] leading-relaxed text-tertiary-foreground">
                Local only. Nothing leaves your machine; only totals are shared between your devices.
              </p>
              <div className="mt-3 flex items-center gap-1">
                <a
                  href="https://codeburn.app/"
                  target="_blank"
                  rel="noreferrer"
                  title="codeburn.app"
                  className="flex h-7 w-7 items-center justify-center rounded-md text-tertiary-foreground transition-colors hover:bg-interactive-secondary hover:text-foreground"
                >
                  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.6">
                    <circle cx="12" cy="12" r="9" />
                    <path d="M3 12h18" />
                    <path d="M12 3c2.5 2.7 2.5 15.3 0 18M12 3c-2.5 2.7-2.5 15.3 0 18" />
                  </svg>
                </a>
                <a
                  href="https://discord.com/invite/w2sw8mCqep"
                  target="_blank"
                  rel="noreferrer"
                  title="Discord"
                  className="flex h-7 w-7 items-center justify-center rounded-md text-tertiary-foreground transition-colors hover:bg-interactive-secondary hover:text-foreground"
                >
                  <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor">
                    <path d="M20.317 4.369A19.79 19.79 0 0 0 16.558 3c-.2.36-.43.85-.59 1.23a18.27 18.27 0 0 0-5.93 0A12.6 12.6 0 0 0 9.44 3 19.7 19.7 0 0 0 5.68 4.37C2.9 8.46 2.14 12.45 2.52 16.38a19.9 19.9 0 0 0 6.07 3.08c.49-.67.93-1.38 1.3-2.13-.71-.27-1.4-.6-2.04-.99.17-.13.34-.26.5-.4 3.93 1.84 8.18 1.84 12.06 0 .17.14.33.27.5.4-.65.39-1.33.72-2.05.99.38.75.81 1.46 1.3 2.13a19.9 19.9 0 0 0 6.07-3.08c.45-4.55-.77-8.5-3.2-12.01zM9.69 14.5c-1.18 0-2.15-1.08-2.15-2.42 0-1.33.95-2.42 2.15-2.42 1.2 0 2.17 1.09 2.15 2.42 0 1.34-.95 2.42-2.15 2.42zm4.62 0c-1.18 0-2.15-1.08-2.15-2.42 0-1.33.95-2.42 2.15-2.42 1.2 0 2.17 1.09 2.15 2.42 0 1.34-.94 2.42-2.15 2.42z" />
                  </svg>
                </a>
                <a
                  href="https://x.com/_codeburn"
                  target="_blank"
                  rel="noreferrer"
                  title="X"
                  className="flex h-7 w-7 items-center justify-center rounded-md text-tertiary-foreground transition-colors hover:bg-interactive-secondary hover:text-foreground"
                >
                  <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor">
                    <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24h-6.65l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
                  </svg>
                </a>
              </div>
            </div>
          </aside>

          <main className="min-w-0 flex-1 overflow-y-auto pr-0.5">
            <div className="mb-3 flex items-baseline justify-between">
              <h1 className="font-display text-xl tracking-tight text-foreground">{page === 'context' ? 'Context' : viewTitle}</h1>
              <span className="text-xs text-tertiary-foreground">{page === 'usage' ? label : ''}</span>
            </div>

            {page === 'usage' && <IndexingNotice payload={primary?.payload} />}

            {page === 'context' ? (
              <ContextExplorer />
            ) : showCombined ? (
              <CombinedView devices={devices} unit={unit} synced={data?.synced} />
            ) : (
              <DeviceView payload={primary?.payload} isRemote={!!viewing && !viewing.local} unit={unit} />
            )}

            {page === 'usage' && isError && (
              <div className="mt-4 text-sm text-tertiary-foreground">Failed to load: {String((error as Error)?.message)}</div>
            )}
          </main>
        </div>
      </div>

      {searchOpen && <DeviceSearchModal onClose={() => setSearchOpen(false)} onPaired={() => void refetch()} />}

      {pending.length > 0 && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4">
          <div className="w-full max-w-sm overflow-hidden rounded-lg border border-border bg-card shadow-[0_24px_60px_-20px_rgba(0,0,0,0.35)]">
            <div className="border-b border-border px-5 py-3.5">
              <h2 className="text-sm font-semibold text-foreground">Incoming pairing request</h2>
            </div>
            <div className="flex flex-col gap-3 px-5 py-4">
              {pending.map((p) => (
                <div key={p.id} className="rounded-md border border-border px-3.5 py-3">
                  <p className="text-sm text-foreground">
                    &ldquo;{p.name}&rdquo; wants to pair with this device.
                  </p>
                  <p className="mt-1 text-xs text-tertiary-foreground">
                    Confirm this code matches on that device: <span className="font-mono text-foreground">{p.code}</span>
                  </p>
                  <div className="mt-3 flex gap-2">
                    <button
                      type="button"
                      onClick={() => void respondPairing(p.id, true)}
                      className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90"
                    >
                      Approve
                    </button>
                    <button
                      type="button"
                      onClick={() => void respondPairing(p.id, false)}
                      className="rounded-md border border-border px-3 py-1.5 text-xs text-tertiary-foreground transition-colors hover:text-foreground"
                    >
                      Deny
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
