import { z } from 'zod'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { answerFromArchive, archiveAuto, archiveOnly, autoAnswering, autoNotebook, NewerNotebookError, notebookProgress, withOldWay, type PeriodProgress } from '../archive/only.js'
import { trace, traceError, traceOn, withTraceContext } from '../archive/trace.js'
import { getDateRange } from '../cli-date.js'
import { toDateString } from '../daily-cache.js'
import { loadPricing } from '../models.js'
import { rescueGoneTools, withArchiveRead } from '../parser.js'
import { buildMenubarPayloadForRange, type PeriodInfo } from '../usage-aggregator.js'
import type { MenubarPayload } from '../menubar-json.js'
import { redactProjectNames } from './redact.js'
import { renderSummaryTable, renderBreakdownTable, renderSavingsTable, type BreakdownBy } from './tables.js'

const PERIOD = { today: 'today', last_7_days: 'week', last_30_days: '30days', month_to_date: 'month', last_6_months: 'all' } as const
type McpPeriod = keyof typeof PERIOD
const periodSchema = z.enum(['today', 'last_7_days', 'last_30_days', 'month_to_date', 'last_6_months'])

type Aggregate = (periodInfo: PeriodInfo, opts: { provider?: string; optimize?: boolean }) => Promise<MenubarPayload>

/// Notebook-only: how long a tool waits for a period the notebook is still being built for before it answers with
/// the build's progress instead. The read goes on behind it, and the next call takes its answer.
const NOTEBOOK_WAIT_MS = 3000
/// How long a payload the notebook answered after its tool call had already returned progress is handed out.
const LATE_ANSWER_MS = 60_000

type Building = { period: string; percent: number; ready: string[]; periods: Record<string, PeriodProgress> }

const buildingSchema = z.object({
  period: z.string(),
  percent: z.number(),
  ready: z.array(z.string()),
  periods: z.record(z.string(), z.object({ ready: z.boolean(), percent: z.number() })),
}).optional()

function buildingText(building: Building): string {
  const ready = building.ready.length ? ` Ready now: ${building.ready.join(', ')}.` : ''
  return `CodeBurn is still building its notebook from your logs: ${building.period} is ${building.percent}% done.${ready} Ask again in a moment.`
}

const INSTRUCTIONS =
  'CodeBurn exposes local AI-coding spend data. Use get_usage for spend/usage and breakdowns (fast); ' +
  'use get_savings to find cost reductions (slower — runs a deeper analysis). Project names are pseudonymized ' +
  'unless include_project_names is true. All data is read locally from this machine; last_6_months is the widest ' +
  'window. Numbers reflect the most recent scan and may lag the current session by up to a few minutes.'

function breakdownRows(p: MenubarPayload, by: BreakdownBy, limit: number): Array<{ name: string; costUSD: number; estimatedCostUSD?: number }> {
  const c = p.current
  if (by === 'model') return c.topModels.slice(0, limit).map(m => ({ name: m.name, costUSD: m.cost, estimatedCostUSD: m.estimatedCostUSD ?? 0 }))
  if (by === 'project') return c.topProjects.slice(0, limit).map(x => ({ name: x.name, costUSD: x.cost }))
  if (by === 'task') return c.topActivities.slice(0, limit).map(a => ({ name: a.name, costUSD: a.cost }))
  return Object.entries(c.providers).sort(([, a], [, b]) => b - a).slice(0, limit).map(([name, cost]) => ({ name, costUSD: cost }))
}

export function createServer(deps: { version: string; aggregate?: Aggregate; notebookWaitMs?: number }): McpServer {
  const aggregate = deps.aggregate ?? buildMenubarPayloadForRange
  const inflight = new Map<string, Promise<MenubarPayload>>()
  const late = new Map<string, { payload: MenubarPayload; at: number }>()

  const read = (period: McpPeriod, optimize: boolean): Promise<MenubarPayload> => {
    const { range, label } = getDateRange(PERIOD[period])
    // One notebook read for the whole payload, declared from the period's first day, as `status` reads it.
    const notebook = () => answerFromArchive(() => withArchiveRead(() => aggregate({ range, label }, { provider: 'all', optimize }), false, true, true, toDateString(range.start)), undefined, () => {})
    // Auto: the built notebook answers the payload, else the old way, with nothing said either way.
    if (archiveAuto() && !autoAnswering()) {
      return autoNotebook(async () => {
        const read = await notebook()
        try { await rescueGoneTools(read.toolPaths) } catch { /* the builder's feed rescues it */ }
        return read.value
      }).then(answer => 'value' in answer ? answer.value : withOldWay(() => aggregate({ range, label }, { provider: 'all', optimize })))
    }
    if (!archiveOnly()) return aggregate({ range, label }, { provider: 'all', optimize })
    return notebook()
      .then(async read => {
        await rescueGoneTools(read.toolPaths)
        return read.value
      }, (error: unknown) => {
        // A newer CodeBurn's notebook turned notebook-only off: the old way answers.
        if (error instanceof NewerNotebookError) return aggregate({ range, label }, { provider: 'all', optimize })
        throw error
      })
  }

  const getPayload = (period: McpPeriod, optimize: boolean): Promise<MenubarPayload> => {
    const key = `${optimize ? 'sav' : 'use'}:${period}`
    const existing = inflight.get(key)
    if (existing) return existing
    const p = read(period, optimize).finally(() => inflight.delete(key))
    inflight.set(key, p)
    return p
  }

  /// The payload, or in notebook-only mode while the notebook is still being built and the read takes longer than
  /// a few seconds, the build's progress: never a number from days the notebook does not hold yet.
  let calls = 0
  /// Each tool call in the trace: which tool and period, and whether it answered or showed the build's progress.
  const payloadOrBuilding = (period: McpPeriod, optimize: boolean): Promise<{ payload: MenubarPayload } | { building: Building }> => {
    if (!traceOn()) return payloadOrBuildingUntraced(period, optimize)
    const call = ++calls
    const started = performance.now()
    const tool = optimize ? 'get_savings' : 'get_usage'
    return withTraceContext({ call }, () => {
      trace('mcp.call', { tool, period })
      return payloadOrBuildingUntraced(period, optimize).then(answer => {
        trace('mcp.reply', { tool, period, answer: 'building' in answer ? 'building' : 'payload', ms: Math.round(performance.now() - started) })
        return answer
      }, (error: unknown) => {
        trace('mcp.reply', { tool, period, answer: 'error', ms: Math.round(performance.now() - started) })
        traceError('mcp', error)
        throw error
      })
    })
  }

  const payloadOrBuildingUntraced = async (period: McpPeriod, optimize: boolean): Promise<{ payload: MenubarPayload } | { building: Building }> => {
    const key = `${optimize ? 'sav' : 'use'}:${period}`
    if (!archiveOnly()) return { payload: await getPayload(period, optimize) }
    const kept = late.get(key)
    if (kept && !inflight.has(key) && Date.now() - kept.at < LATE_ANSWER_MS) {
      late.delete(key)
      return { payload: kept.payload }
    }
    const firstDays = Object.fromEntries(Object.entries(PERIOD).map(([name, named]) => [name, toDateString(getDateRange(named).range.start)]))
    const progress = await notebookProgress({ ...firstDays, all: '' })
    const pending = getPayload(period, optimize)
    if (progress.all!.ready) return { payload: await pending }
    const timer = new Promise<'waiting'>(resolve => setTimeout(() => resolve('waiting'), deps.notebookWaitMs ?? NOTEBOOK_WAIT_MS).unref())
    const first = await Promise.race([pending, timer])
    if (first !== 'waiting') return { payload: first }
    // The read goes on; its answer waits for the next call.
    pending.then(payload => { late.set(key, { payload, at: Date.now() }) }, () => {})
    const { all: _all, ...periods } = progress
    const own = periods[period]!
    return {
      building: {
        period,
        // A period whose days are in still waits on the read itself.
        percent: Math.min(own.percent, 99),
        ready: Object.entries(periods).filter(([, state]) => state.ready).map(([name]) => name),
        periods,
      },
    }
  }

  const server = new McpServer({ name: 'codeburn', version: deps.version }, { instructions: INSTRUCTIONS })

  server.registerTool(
    'get_usage',
    {
      title: 'CodeBurn — usage & cost',
      description:
        'Show AI coding token spend and usage for a period. Omit `by` for a headline summary; set `by` to break ' +
        'it down by project, model, task, or provider (Claude Code / Cursor / Codex). Fast. Local to this machine.',
      inputSchema: {
        period: periodSchema.default('today'),
        by: z.enum(['project', 'model', 'task', 'provider']).optional(),
        limit: z.number().int().min(1).max(100).default(20),
        include_project_names: z.boolean().default(false),
      },
      outputSchema: {
        period: z.string(),
        empty: z.boolean(),
        totals: z.object({ costUSD: z.number(), estimatedCostUSD: z.number(), costBasis: z.object({ recorded: z.number().optional(), calculated: z.number().optional(), estimated: z.number().optional() }).optional(), calls: z.number(), sessions: z.number(), cacheHitPercent: z.number(), oneShotRate: z.number().nullable() }).nullable(),
        breakdown: z.array(z.object({ name: z.string(), costUSD: z.number(), estimatedCostUSD: z.number().optional() })).nullable(),
        building: buildingSchema,
      },
      annotations: { title: 'CodeBurn — usage & cost', readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    },
    async ({ period, by, limit, include_project_names }) => {
      try {
        const answer = await payloadOrBuilding(period, false)
        if ('building' in answer) {
          return {
            content: [{ type: 'text' as const, text: buildingText(answer.building) }],
            structuredContent: { period, empty: true, totals: null, breakdown: null, building: answer.building },
          }
        }
        const payload = redactProjectNames(answer.payload, include_project_names)
        const c = payload.current
        const totals = { costUSD: c.cost, estimatedCostUSD: c.estimatedCostUSD ?? 0, ...(c.costBasis ? { costBasis: c.costBasis } : {}), calls: c.calls, sessions: c.sessions, cacheHitPercent: c.cacheHitPercent, oneShotRate: c.oneShotRate }
        if (c.calls === 0) {
          return {
            content: [{ type: 'text' as const, text: `No usage recorded for ${c.label} yet — run some coding sessions and try again.` }],
            structuredContent: { period: c.label, empty: true, totals, breakdown: null },
          }
        }
        const text = by ? renderBreakdownTable(payload, by, limit) : renderSummaryTable(payload)
        const breakdown = by ? breakdownRows(payload, by, limit) : null
        return {
          content: [{ type: 'text' as const, text }],
          structuredContent: { period: c.label, empty: false, totals, breakdown },
        }
      } catch (err) {
        return {
          content: [{ type: 'text' as const, text: `codeburn: failed to read usage — ${err instanceof Error ? err.message : String(err)}` }],
          structuredContent: { period: 'unknown', empty: true, totals: { costUSD: 0, estimatedCostUSD: 0, calls: 0, sessions: 0, cacheHitPercent: 0, oneShotRate: null }, breakdown: null },
          isError: true,
        }
      }
    },
  )

  server.registerTool(
    'get_savings',
    {
      title: 'CodeBurn — savings opportunities',
      description:
        'Find ways to reduce AI coding cost for a period: optimization findings, retry tax (money spent re-doing ' +
        'work), and routing waste (what you would have saved on a cheaper model). Slower than get_usage.',
      inputSchema: { period: periodSchema.default('last_7_days'), include_project_names: z.boolean().default(false) },
      outputSchema: {
        period: z.string(),
        optimize: z.object({ findingCount: z.number(), savingsUSD: z.number(), topFindings: z.array(z.object({ title: z.string(), impact: z.string(), savingsUSD: z.number() })) }).nullable(),
        retryTaxUSD: z.number().nullable(),
        routingWasteUSD: z.number().nullable(),
        building: buildingSchema,
      },
      annotations: { title: 'CodeBurn — savings opportunities', readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    },
    async ({ period, include_project_names }) => {
      try {
        const answer = await payloadOrBuilding(period, true)
        if ('building' in answer) {
          return {
            content: [{ type: 'text' as const, text: buildingText(answer.building) }],
            structuredContent: { period, optimize: null, retryTaxUSD: null, routingWasteUSD: null, building: answer.building },
          }
        }
        const payload = redactProjectNames(answer.payload, include_project_names)
        const c = payload.current
        return {
          content: [{ type: 'text' as const, text: renderSavingsTable(payload) }],
          structuredContent: { period: c.label, optimize: payload.optimize, retryTaxUSD: c.retryTax.totalUSD, routingWasteUSD: c.routingWaste.totalSavingsUSD },
        }
      } catch (err) {
        return {
          content: [{ type: 'text' as const, text: `codeburn: failed to compute savings — ${err instanceof Error ? err.message : String(err)}` }],
          structuredContent: { period: 'unknown', optimize: { findingCount: 0, savingsUSD: 0, topFindings: [] }, retryTaxUSD: 0, routingWasteUSD: 0 },
          isError: true,
        }
      }
    },
  )

  return server
}

export async function startStdioServer(version: string): Promise<void> {
  await loadPricing()
  const server = createServer({ version })
  await server.connect(new StdioServerTransport())
}
