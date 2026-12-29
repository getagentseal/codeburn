import { Chalk, type ChalkInstance } from 'chalk'

import { homedir } from 'os'

import { CATEGORY_LABELS, type ProjectSummary, type TaskCategory } from './types.js'
import { formatCost as baseCost, getCurrency } from './currency.js'
import { findUnpricedModels, modelRowKey, unpricedModelHint } from './models.js'
import { callBillableOutputTokens, countSessions, sessionBillableOutputTokens, sessionModelBillableOutputTokens } from './session-output.js'
import { markEstimated, excludedGatewayNote, isEstimatedCost, ESTIMATED_COST_LEGEND, withCommas } from './format.js'
import { AGGREGATE_ONLY_PROVIDER } from './parser.js'
import { toolOf } from './tools.js'
import { maxOf } from './math-utils.js'
import { helperSessions, sessionCacheHitPercent } from './sessions-report.js'
import { formatSessionCount, SESSION_COUNT_HELP, type SessionCountBasis } from './session-count-label.js'
import { CURSOR_IMPORT_KEY_PREFIX } from './cursor-import.js'
import { normalizeAbsProjectPathKey } from './parser.js'
import { dateKey } from './day-aggregator.js'
import type { DailyEntry } from './daily-cache.js'
import type { BudgetStatus, BudgetTier } from './budget.js'
import { folderNameOriginKey, isTemporaryProjectPath, linkedOriginKey, originRepoName, projectOriginKey, TEMPORARY_PROJECTS } from './git-origin.js'

// Display-only helpers. The shared formatters omit thousands separators and
// abbreviate; here we show full, comma-grouped numbers so the tables read like
// a precise statement. Aggregation uses raw numbers; these only affect render.
function formatCost(usd: number): string {
  return withCommas(baseCost(usd))
}
function formatDisplayCost(amount: number): string {
  const { rate } = getCurrency()
  return formatCost(rate > 0 ? amount / rate : amount)
}
function formatTokens(n: number): string {
  // Pin the locale so grouping is deterministic regardless of the host's
  // locale (e.g. en-IN groups as 2,00,20,00,000 instead of 2,002,000,000).
  return Math.round(n).toLocaleString('en-US')
}
// Integer counts (calls, sessions, turns, tool uses) — same locale pin so the
// overview output is byte-identical across machines.
function formatCount(n: number): string {
  return n.toLocaleString('en-US')
}
function isAbsoluteProjectPath(path: string): boolean {
  return path.startsWith('/') || path.startsWith('\\') || /^[a-zA-Z]:[/\\]/.test(path)
}
function projectName(p: ProjectSummary): string {
  const path = p.projectPath
  if (path) {
    if (path === homedir()) return 'Home'
    if (!isAbsoluteProjectPath(path)) return p.project || path
    const base = path.replace(/[/\\]+$/, '').split(/[/\\]/).filter(Boolean).pop()
    if (base) return base
  }
  return p.project.split('-').filter(Boolean).pop() || p.project
}

/** #1260: aggregate by abs path identity so /a/vault != /b/vault. */
function projectAggKey(p: ProjectSummary): string {
  return normalizeAbsProjectPathKey(p.projectPath ?? '') ?? `label:${projectName(p).toLowerCase()}`
}

function disambiguatedProjectLabel(key: string, sample: ProjectSummary, basenameCounts: Map<string, number>): string {
  const base = projectName(sample)
  if ((basenameCounts.get(base) ?? 0) <= 1) return base
  const path = (sample.projectPath ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '')
  if (path && isAbsoluteProjectPath(path)) {
    const parts = path.split('/').filter(Boolean)
    if (parts.length >= 2) return parts.slice(-2).join('/')
    return path
  }
  return sample.project || base || key
}

type Col = { header: string; right?: boolean }
type OverviewBudget = {
  tier: BudgetTier
  status: BudgetStatus
  inProgress: boolean
}

// Local Cursor rows are priced from IDE composer bubbles, which never see the
// context Cursor re-sends on every request, so their dollars are a local
// estimate that can sit far below the dashboard bill (#1545). Imported events
// are Cursor's own numbers; covered local rows are already dropped at serve
// time, so any non-imported Cursor call that survives is an uncovered estimate.
const CURSOR_LOCAL_PROVIDERS = new Set(['cursor', 'cursor-agent'])

// Visible width, ignoring ANSI color codes, so padding stays aligned.
function vlen(s: string): number {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\[[0-9;]*m/g, '').length
}

function renderTable(c: ChalkInstance, cols: Col[], rows: string[][]): string {
  const widths = cols.map((col, i) =>
    maxOf(rows.map((r) => vlen(r[i] ?? '')), vlen(col.header)),
  )
  const pad = (s: string, w: number, right?: boolean): string => {
    const fill = ' '.repeat(Math.max(0, w - vlen(s)))
    return right ? fill + s : s + fill
  }
  const gap = '  ' // 2-space cell padding so columns breathe
  const sep = gap + c.dim('│') + gap
  const edge = c.dim('│')
  const bar = (l: string, mid: string, r: string): string =>
    c.dim(l + widths.map((w) => '─'.repeat(w + 4)).join(mid) + r)
  const line = (cells: string[], header = false): string =>
    edge + gap + cells.map((cell, i) => {
      const padded = pad(cell, widths[i]!, cols[i]!.right)
      return header ? c.bold(padded) : padded
    }).join(sep) + gap + edge
  return [
    bar('┌', '┬', '┐'),
    line(cols.map((col) => col.header), true),
    bar('├', '┼', '┤'),
    ...rows.map((r) => line(r)),
    bar('└', '┴', '┘'),
  ].join('\n')
}

/// The durable slice renderOverview needs: headline totals + the day set behind
/// them + how much of the total came from carried (expired-source) days.
export type OverviewDurable = {
  cost: number
  savingsUSD: number
  calls: number
  sessions: number
  sessionCountBasis?: SessionCountBasis
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  days: DailyEntry[]
  carriedCostUSD: number
  /// Cost a --project/--exclude filter could not attribute (cached days with no
  /// per-project split). Optional so callers that never filter can omit it.
  unattributedCostUSD?: number
  /// Gateway spend shown as its own labelled `By tool` row but deliberately
  /// not in `cost`. Optional so callers that never build it can omit it.
  excludedGateway?: { costUSD: number; calls: number; tokens: number }
}

export function renderOverview(
  projects: ProjectSummary[],
  opts: { label: string; color: boolean; budget?: OverviewBudget; durable?: OverviewDurable },
): string {
  const c = new Chalk(opts.color ? {} : { level: 0 })
  const heading = (text: string): string => c.cyan.bold(text)
  const out: string[] = []
  const durable = opts.durable

  out.push(c.bold('CodeBurn') + c.dim('  ' + opts.label))
  out.push('')

  if (projects.length === 0 && !(durable && durable.cost > 0)) {
    out.push(c.dim(`No usage found for ${opts.label}.`))
    return out.join('\n') + '\n'
  }

  let cost = 0, savings = 0, calls = 0
  let inTok = 0, outTok = 0, cacheR = 0, cacheW = 0
  let cursorLocalEstimateUSD = 0
  const byProvider = new Map<string, { cost: number; tokens: number }>()
  const byModel = new Map<string, { cost: number; calls: number; tokens: number; estimatedCost: number; providers: Set<string> }>()
  const byCat = new Map<string, { cost: number; turns: number }>()
  const byTool = new Map<string, number>()
  const byDay = new Map<string, { cost: number; tokens: number; providers: Set<string> }>()
  const byProject = new Map<string, { cost: number; sessions: number; sample: ProjectSummary; repo?: string; byFolderName?: boolean }>()

  // A helper is part of the session that started it, as in the sessions list.
  const helpers = helperSessions(projects), all = countSessions(projects)
  const own = (project: ProjectSummary) => ({ sessions: project.sessions.filter(session => !helpers.has(session)) })
  // Days whose logs are gone may know of more, helpers among them.
  const unseen = durable !== undefined && durable.sessions > all
  const sessions = unseen ? durable.sessions : countSessions(projects.map(own)), helped = unseen ? 0 : all - sessions
  for (const p of projects) {
    cost += p.totalCostUSD
    savings += p.totalSavingsUSD
    calls += p.totalApiCalls
    const realOrigin = linkedOriginKey(p.projectPath) ?? projectOriginKey(p.projectPath)
    const origin = realOrigin ?? folderNameOriginKey(p.projectPath)
    const temporary = !origin && isTemporaryProjectPath(p.projectPath)
    const pkey = origin ? `origin:${origin}` : temporary ? TEMPORARY_PROJECTS : projectAggKey(p)
    const pe = byProject.get(pkey) ?? { cost: 0, sessions: 0, sample: p, ...(origin ? { repo: originRepoName(origin) } : temporary ? { repo: 'Temporary folders' } : {}) }
    pe.cost += p.totalCostUSD
    pe.sessions += own(p).sessions.length
    if (origin && !realOrigin) pe.byFolderName = true
    byProject.set(pkey, pe)
    for (const s of p.sessions) {
      inTok += s.totalInputTokens
      outTok += sessionBillableOutputTokens(s)
      cacheR += s.totalCacheReadTokens
      cacheW += s.totalCacheWriteTokens
      const sessionProvider = s.turns?.[0]?.assistantCalls?.[0]?.provider ?? ''
      for (const [m, d] of Object.entries(s.modelBreakdown)) {
        const e = byModel.get(m) ?? { cost: 0, calls: 0, tokens: 0, estimatedCost: 0, providers: new Set<string>() }
        e.cost += d.costUSD
        e.calls += d.calls
        e.estimatedCost += d.estimatedCostUSD ?? 0
        e.tokens += d.tokens.inputTokens + d.tokens.cacheReadInputTokens + d.tokens.cacheCreationInputTokens
        e.providers.add(sessionProvider)
        byModel.set(m, e)
      }
      // Output must be billed per call while provider identity is still known.
      // Join on the same key as parser modelBreakdown (getShortModelName), not raw call.model.
      for (const [m, output] of Object.entries(sessionModelBillableOutputTokens(s))) {
        const e = byModel.get(m) ?? { cost: 0, calls: 0, tokens: 0, estimatedCost: 0, providers: new Set<string>() }
        e.tokens += output
        e.providers.add(sessionProvider)
        byModel.set(m, e)
      }
      for (const [cat, d] of Object.entries(s.categoryBreakdown)) {
        const e = byCat.get(cat) ?? { cost: 0, turns: 0 }
        e.cost += d.costUSD
        e.turns += d.turns
        byCat.set(cat, e)
      }
      for (const [tool, d] of Object.entries(s.toolBreakdown)) {
        byTool.set(tool, (byTool.get(tool) ?? 0) + d.calls)
      }
      for (const t of s.turns) {
        const day = dateKey(t.timestamp || t.assistantCalls[0]?.timestamp || '')
        for (const call of t.assistantCalls) {
          const usage = call.usage
          const billableOut = callBillableOutputTokens(call)
          const tk = (usage?.inputTokens ?? 0) + billableOut + (usage?.cacheReadInputTokens ?? 0) + (usage?.cacheCreationInputTokens ?? 0)
          const tool = toolOf(call.provider)
          const pv = byProvider.get(tool) ?? { cost: 0, tokens: 0 }
          pv.cost += call.costUSD
          pv.tokens += tk
          byProvider.set(tool, pv)
          if (CURSOR_LOCAL_PROVIDERS.has(call.provider)
            && !(call.deduplicationKey ?? '').startsWith(CURSOR_IMPORT_KEY_PREFIX)) {
            cursorLocalEstimateUSD += call.costUSD
          }
          if (day) {
            const dd = byDay.get(day) ?? { cost: 0, tokens: 0, providers: new Set<string>() }
            dd.cost += call.costUSD
            dd.tokens += tk
            dd.providers.add(tool)
            byDay.set(day, dd)
          }
        }
      }
    }
  }

  // Headline totals and the day-resolved views (Daily, Highest-value days) come
  // from the durable daily cache so they match the menubar exactly, carried
  // (expired-source) days included. The per-tool / per-model / per-project
  // breakdowns above stay live: they need surviving session detail.
  if (durable) {
    cost = durable.cost
    savings = durable.savingsUSD
    calls = durable.calls
    inTok = durable.inputTokens
    outTok = durable.outputTokens
    cacheR = durable.cacheReadTokens
    cacheW = durable.cacheWriteTokens
    byDay.clear()
    for (const d of durable.days) {
      byDay.set(d.date, {
        cost: d.cost,
        tokens: d.inputTokens + d.outputTokens + d.cacheReadTokens + d.cacheWriteTokens,
        providers: new Set(Object.keys(d.providers)),
      })
    }
  }

  const totalTokens = inTok + outTok + cacheR + cacheW
  const cacheHit = sessionCacheHitPercent(inTok, cacheR, cacheW)

  // Totals
  out.push(heading('Totals'))
  const kv = (k: string, v: string): string => '  ' + c.dim(k.padEnd(11)) + v
  out.push(kv('Cost', c.bold(formatCost(cost))))
  out.push(kv('Tokens', formatTokens(totalTokens) + c.dim('   (breakdown below)')))
  out.push(kv('Calls', formatCount(calls) + c.dim('   ') + formatSessionCount(sessions, durable ? durable.sessionCountBasis : 'identity')
    + (helped ? c.dim(` and ${formatCount(helped)} helper${helped === 1 ? '' : 's'}`) : '')))
  if (durable && durable.sessionCountBasis !== 'identity' && sessions > 0) {
    out.push(kv('', c.dim(SESSION_COUNT_HELP)))
  }
  out.push(kv('Cache hit', cacheHit === null ? '-' : `${cacheHit.toFixed(1)}%`))
  if (savings > 0) out.push(kv('Savings', formatCost(savings) + c.dim(' (local models)')))
  const singleModelProvider = (providers: ReadonlySet<string>): string | undefined => {
    if (providers.size !== 1) return undefined
    const [only] = providers
    return only || undefined
  }
  const unpriced = findUnpricedModels(
    [...byModel.entries()].map(([model, d]) => ({
      model,
      calls: d.calls,
      cost: d.cost,
      tokens: d.tokens,
      provider: singleModelProvider(d.providers),
    })),
  )
  if (unpriced.length > 0) {
    const shown = unpriced.slice(0, 3)
      .map((u) => `${u.model} (${formatTokens(u.tokens)} tok)`)
      .join(', ')
    const more = unpriced.length > 3 ? ` +${unpriced.length - 3} more` : ''
    out.push(kv('Unpriced', c.yellow(`${unpriced.length} model${unpriced.length === 1 ? '' : 's'} at $0: `) + shown + more))
    out.push(kv('', c.dim(unpricedModelHint())))
  }
  if (opts.budget) {
    const label = opts.budget.tier === 'daily'
      ? 'Daily'
      : opts.budget.tier === 'weekly'
        ? 'Weekly'
        : 'Monthly'
    const status = opts.budget.status
    const pct = `${Math.floor(status.pct)}%`
    const statusColor = status.state === 'over' ? c.red : status.state === 'warn' ? c.yellow : c.green
    const projected = opts.budget.inProgress
      ? c.dim(`  projected ${formatDisplayCost(status.projected)} by ${opts.budget.tier === 'monthly' ? 'month' : opts.budget.tier === 'weekly' ? 'week' : 'day'} end`)
      : ''
    out.push('  ' + statusColor(`${label} budget: ${formatDisplayCost(status.spent)} of ${formatDisplayCost(status.budget)} (${pct})`) + projected)
  }
  out.push('')

  // Tokens breakdown: input / output / cache in (written) / cache out (read)
  if (totalTokens > 0) {
    const share = (n: number): string => `${Math.round((n / totalTokens) * 100)}%`
    out.push(heading('Tokens'))
    out.push(renderTable(c,
      [{ header: 'Type' }, { header: 'Tokens', right: true }, { header: 'Share', right: true }],
      [
        ['Input', formatTokens(inTok), share(inTok)],
        ['Output', formatTokens(outTok), share(outTok)],
        ['Cache in', formatTokens(cacheW), share(cacheW)],
        ['Cache out', formatTokens(cacheR), share(cacheR)],
        ['Total', formatTokens(totalTokens), '100%'],
      ],
    ))
    out.push('')
  }

  // By tool (provider). The aggregate-only gateway is never in `byProvider`
  // (the corpus filter dropped it) and never in `cost`, so the shares below
  // still sum over the counted tools only; it gets one labelled row of its own
  // with no share, because a share of a total it is not in is meaningless.
  const excludedGateway = durable?.excludedGateway
  const gatewayRow = excludedGateway && excludedGateway.costUSD > 0
    ? [[`${AGGREGATE_ONLY_PROVIDER} (not in total)`, formatCost(excludedGateway.costUSD), formatTokens(excludedGateway.tokens), '-']]
    : []
  const providerRows = [...byProvider.entries()]
    .filter(([, v]) => v.cost > 0 || v.tokens > 0)
    .sort((a, b) => b[1].cost - a[1].cost)
  if (providerRows.length || gatewayRow.length) {
    out.push(heading('By tool'))
    out.push(renderTable(c,
      [{ header: 'Tool' }, { header: 'Cost', right: true }, { header: 'Tokens', right: true }, { header: 'Share', right: true }],
      [
        ...providerRows.map(([name, v]) => [name, formatCost(v.cost), formatTokens(v.tokens), cost > 0 ? `${Math.round((v.cost / cost) * 100)}%` : '0%']),
        ...gatewayRow,
      ],
    ))
    out.push('')
  }

  // Top models
  const modelRows = [...byModel.entries()].filter(([, v]) => v.cost > 0 || v.tokens > 0).sort((a, b) => b[1].cost - a[1].cost).slice(0, 10)
  if (modelRows.length) {
    out.push(heading('Top models'))
    out.push(renderTable(c,
      [{ header: 'Model' }, { header: 'Cost', right: true }, { header: 'Calls', right: true }, { header: 'Tokens', right: true }],
      modelRows.map(([m, v]) => [modelRowKey(m, undefined, singleModelProvider(v.providers)), markEstimated(formatCost(v.cost), isEstimatedCost(v.cost, v.estimatedCost, formatCost(v.cost))), formatCount(v.calls), formatTokens(v.tokens)]),
    ))
    if (modelRows.some(([, v]) => isEstimatedCost(v.cost, v.estimatedCost, formatCost(v.cost)))) {
      out.push('  ' + c.dim(ESTIMATED_COST_LEGEND))
    }
    out.push('')
  }

  // Highest-value days
  const topDays = [...byDay.entries()].sort((a, b) => b[1].cost - a[1].cost).slice(0, 5)
  if (topDays.length) {
    out.push(heading('Highest-value days'))
    out.push(renderTable(c,
      [{ header: '#' }, { header: 'Date' }, { header: 'Cost', right: true }, { header: 'Tokens', right: true }],
      topDays.map(([d, v], i) => [String(i + 1), d, formatCost(v.cost), formatTokens(v.tokens)]),
    ))
    out.push('')
  }

  // Top projects (#1260: labels disambiguate when basename collides across abs paths)
  const projRows = [...byProject.entries()].sort((a, b) => b[1].cost - a[1].cost).slice(0, 10)
  if (projRows.length) {
    const basenameCounts = new Map<string, number>()
    for (const [, v] of projRows) {
      const b = projectName(v.sample)
      basenameCounts.set(b, (basenameCounts.get(b) ?? 0) + 1)
    }
    out.push(heading('Top projects'))
    out.push(renderTable(c,
      [{ header: 'Project' }, { header: 'Cost', right: true }, { header: 'Sessions', right: true }],
      projRows.map(([key, v]) => [(v.repo ?? disambiguatedProjectLabel(key, v.sample, basenameCounts)) + (v.byFolderName ? ' *' : ''), formatCost(v.cost), formatCount(v.sessions)]),
    ))
    if (projRows.some(([, v]) => v.byFolderName)) out.push(c.dim('* includes deleted folders matched by folder name'))
    out.push('')
  }

  // Daily
  const dailyRows = [...byDay.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  if (dailyRows.length) {
    out.push(heading('Daily'))
    out.push(renderTable(c,
      [{ header: 'Date' }, { header: 'Cost', right: true }, { header: 'Tokens', right: true }, { header: 'Providers' }],
      dailyRows.map(([d, v]) => [d, formatCost(v.cost), formatTokens(v.tokens), [...v.providers].sort().join(', ')]),
    ))
    out.push('')
  }

  // By activity
  const catRows = [...byCat.entries()].filter(([, v]) => v.cost > 0 || v.turns > 0).sort((a, b) => b[1].cost - a[1].cost)
  if (catRows.length) {
    out.push(heading('By activity'))
    out.push(renderTable(c,
      [{ header: 'Activity' }, { header: 'Cost', right: true }, { header: 'Turns', right: true }],
      catRows.map(([cat, v]) => [CATEGORY_LABELS[cat as TaskCategory] ?? cat, formatCost(v.cost), formatCount(v.turns)]),
    ))
    out.push('')
  }

  // Tools
  const toolRows = [...byTool.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12)
  if (toolRows.length) {
    out.push(heading('Tools'))
    out.push(renderTable(c,
      [{ header: 'Tool' }, { header: 'Calls', right: true }],
      toolRows.map(([t, n]) => [t, formatCount(n)]),
    ))
    out.push('')
  }

  const topTool = providerRows[0]?.[0]
  const topModel = modelRows[0] ? modelRowKey(modelRows[0][0], undefined, singleModelProvider(modelRows[0][1].providers)) : ''
  const mostly = topTool ? `, mostly ${topTool}${topModel ? ` / ${topModel}` : ''}` : ''
  out.push(c.dim('Bottom line: ') + `${opts.label} totals ${formatCost(cost)} across ${formatTokens(totalTokens)} tokens${mostly}.`)

  // When some of the period's total came from days whose session logs have since
  // expired, say so once. The figure is real (preserved in the durable daily
  // cache); it just can't be re-derived from surviving files anymore.
  if (durable && durable.carriedCostUSD > 0) {
    out.push(c.dim(`  includes ${formatCost(durable.carriedCostUSD)} preserved from expired session logs`))
  }

  // A project filter cannot claim days the cache holds without a project split
  // (recorded before that split existed), so they sit outside this total. Say how
  // much rather than let the filtered figure look inexplicably short.
  if (durable && (durable.unattributedCostUSD ?? 0) > 0) {
    out.push(c.dim(`  excludes ${formatCost(durable.unattributedCostUSD!)} from days with no per-project history`))
  }

  const gatewayNote = excludedGatewayNote(durable?.excludedGateway?.costUSD ?? 0)
  if (gatewayNote) out.push(c.dim(`  ${gatewayNote}`))

  // #1545: say so when Grok Build's Cursor dollars in this period are local estimates
  // rather than Cursor's bill, instead of letting the figure look exact.
  if (cursorLocalEstimateUSD > 0) {
    out.push(c.dim(
      `  includes ${formatCost(cursorLocalEstimateUSD)} of Grok Build priced from local files, not from its bill — ` +
      'codeburn import cursor <file.csv> replaces it with the dashboard\'s own totals',
    ))
  }

  return out.join('\n') + '\n'
}
