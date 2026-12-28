import { recapPrompt } from '../recap.js'
import { hasStories } from './sync-types.js'
import { measurePrompts } from '../compare-prompts.js'
import { extractCohortObservations } from '../compare-cohorts.js'
import { hasObservations } from './sync-types.js'
import { precise } from './sync-view.js'
import { modelRowKey } from '../models.js'
import { AGGREGATE_ONLY_PROVIDER, mergeProjectSplits } from '../parser.js'
import { behavioralCallWeight, isBehavioralCall } from '../behavioral-weight.js'
import { CORRECTIONS, PLANNING_TOOLS, scanFileCorrections } from '../compare-stats.js'
import { fileFacts } from '../scan-facts.js'
import { quality, type Quality } from './sync-types.js'
import { sources } from './sync-text.js'
import { sessionKey } from './sync-text.js'
import { dateKey } from '../day-aggregator.js'
import { getDateRange } from '../cli-date.js'
import { buildDurablePeriod, buildMenubarPayloadForRange } from '../usage-aggregator.js'
import { aggregateSessions, buildPrAttribution } from '../sessions-report.js'
import { withContributions, foldContributionRows } from '../session-contributions.js'
import { callBillableOutputTokens, helperKinds, sessionTool } from '../session-output.js'
import { resolveWorkUnits } from '../work-units.js'
import type { ProjectSummary } from '../types.js'
import type { DailyEntry } from '../daily-cache.js'
import { add, numbers, type Category, type Metrics, type RecordRow, type Day } from './sync-types.js'

const leaf = (name: string) => name.split(/[\\/]/).filter(Boolean).at(-1)?.slice(0, 160) || '—'
const branch = (s: string) => (/^(?:[a-z]:|[~/\\])/i.test(s) ? leaf(s) : s.slice(0, 160))
const pr = (s: string) =>
  s
    .match(/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)\/?$/i)
    ?.slice(1)
    .join('#')

const canonical = (name: string, route?: string) =>
  /^[a-z0-9._-]+(?:\/[a-z0-9._:-]+)+$/i.test(name) && !name.startsWith('.') ? name.slice(0, 160) : leaf(modelRowKey(name, route))

export function projectDays(days: DailyEntry[], projects: ProjectSummary[], allow: Category[], local = false): Day[] {
  const paths = new Map<string, Set<string>>()
  const register = (path: string) => {
    const key = leaf(path)
    if (!paths.has(key)) paths.set(key, new Set())
    paths.get(key)!.add(path)
  }
  for (const p of projects) for (const s of p.sessions) register(s.project || p.project)
  for (const d of days) for (const [k, v] of Object.entries(d.projects ?? {})) if (v.path) register(v.path)
  const suffix = (path: string) => sessionKey('project', path).slice(0, 10)
  const projectName = (path: string) =>
    (paths.get(leaf(path))?.size ?? 0) > 1 ? leaf(path).slice(0, 144) + ' · ' + suffix(path) : leaf(path)
  const multiple = [...paths.values()].reduce((n, s) => n + s.size, 0) > 1
  const branchName = (name: string, path: string) =>
    allow.includes('projects') && multiple ? branch(name).slice(0, 144) + ' · ' + suffix(path) : branch(name)
  const stories = hasStories(allow)
  const accounts = new Map<string, string>()
  if (allow.includes('accounts'))
    for (const p of projects)
      for (const s of p.sessions) {
        const provider = sessionTool(s)
        const account = s.identity?.hash ?? s.source?.id
        if (account) accounts.set(sessionKey(provider, s.sessionId), sessionKey('account:' + provider, account).slice(0, 16))
      }
  const parents = new Map<string, string>()
  const table = new Map<string, Map<string, RecordRow>>()
  function put(date: string, kind: Category, name: string, value: Partial<Metrics>) {
    if (!table.has(date)) table.set(date, new Map())
    const rows = table.get(date)!
    const key = kind + ':' + name
    const row = rows.get(key) ?? { kind, name, ...numbers({}) }
    add(row, numbers(value))
    rows.set(key, row)
    return row
  }
  for (const d of days) {
    if (allow.includes('usage')) {
      const row = put(d.date, 'usage', 'total', d)
      if (d.carried) row.carried = true
    }
    if (allow.includes('models')) for (const [k, v] of Object.entries(d.models)) put(d.date, 'models', leaf(k), v)
    if (allow.includes('tools')) for (const [k, v] of Object.entries(d.providers)) put(d.date, 'tools', leaf(k), v)
    if (allow.includes('tasks')) for (const [k, v] of Object.entries(d.categories)) put(d.date, 'tasks', leaf(k), v)
    if (allow.includes('projects'))
      for (const [k, v] of Object.entries(d.projects ?? {})) put(d.date, 'projects', v.path ? projectName(v.path) : leaf(k), v)
    if (allow.includes('results')) {
      put(d.date, 'results', 'edits', { calls: d.editTurns })
      put(d.date, 'results', 'one-shot', { calls: d.oneShotTurns })
    }
  }
  if (allow.some((k) => ['sessions', 'branches', 'pulls'].includes(k))) {
    const resolution = resolveWorkUnits(
      projects.flatMap((p) =>
        p.sessions.map((s) => ({
          sessionId: s.sessionId,
          provider: sessionTool(s),
          lineage: s.lineage,
        })),
      ),
    )
    const rows = foldContributionRows(withContributions(aggregateSessions(projects), projects), resolution)
    for (const s of rows) {
      const id = sessionKey(s.provider, s.sessionId)
      for (const helper of s.subagents ?? []) parents.set(sessionKey(helper.provider, helper.sessionId), id)
      const parts = s.contributions?.segments ?? []
      const start = dateKey(s.startedAt)
      function session(date: string, value: Partial<Metrics>) {
        const r = put(date, 'sessions', id, value)
        if (allow.includes('accounts')) r.account = accounts.get(id)
        if (allow.includes('projects')) r.projectKey = sessionKey('project', s.project).slice(0, 16)
        if (local) r.localId = s.sessionId
        r.turns = s.turns
        r.start = new Date(s.startedAt).toISOString()
        r.end = new Date(s.endedAt).toISOString()
        if (allow.includes('projects')) r.project = projectName(s.project)
        if (allow.includes('tools')) r.tool = leaf(s.provider)
        if (allow.includes('models')) r.models = s.models.map((m) => canonical(m))
      }
      if (allow.includes('sessions')) {
        if (!parts.length) session(start, s)
        else {
          for (const part of parts) {
            session(part.day, part)
            const record = table.get(part.day)!.get('sessions:' + id)!
            const segment: import('./sync-types.js').Slice = numbers(part)
            if (allow.includes('tasks') && part.category) segment.category = leaf(part.category)
            if (allow.includes('branches') && part.branch) segment.branch = branchName(part.branch, s.project)
            if (allow.includes('pulls')) segment.prs = part.prs.map(pr).filter((v): v is string => !!v)
            if (allow.includes('models'))
              segment.models = Object.fromEntries(Object.entries(part.models).map(([m, c]) => [leaf(m), c]))
            ;(record.segments ??= []).push(segment)
          }
        }
      }
      for (const part of parts) {
        if (allow.includes('branches') && part.branch) put(part.day, 'branches', branchName(part.branch, s.project), part)
        if (allow.includes('pulls'))
          for (const url of part.prs) {
            const label = pr(url)
            if (label) put(part.day, 'pulls', label, { cost: part.cost / part.prs.length, calls: part.calls / part.prs.length })
          }
      }
    }
  }
  if (allow.includes('delivery') && allow.includes('pulls') && allow.includes('results') && allow.includes('hours')) {
    const details = new Map<string, RecordRow[]>()
    for (const rows of table.values())
      for (const row of rows.values())
        if (row.kind === 'pulls') {
          const list = details.get(row.name) ?? []
          list.push(row)
          details.set(row.name, list)
        }
    for (const item of buildPrAttribution(mergeProjectSplits(projects)).rows) {
      for (const row of details.get(pr(item.url) ?? '') ?? [])
        row.delivery = {
          openedAt: item.openedAt ?? undefined,
          mergedAt: item.mergedAt ?? undefined,
          followUpRounds: item.followUpRounds ?? undefined,
          followUpPushes: item.followUpPushes,
          reviewCostUSD: item.reviewCostUSD,
          oneShot: item.oneShot ?? undefined,
        }
    }
  }
  if (allow.includes('hours') || allow.includes('quality') || allow.includes('sessions') || allow.includes('actions')) {
    for (const project of projects)
      for (const session of project.sessions) {
        const own = sessionKey(sessionTool(session), session.sessionId),
          id = parents.get(own) ?? own
        let previous: string | undefined
        for (const turn of session.turns) {
          const primaryCall = turn.assistantCalls.find(isBehavioralCall)
          let primaryFact: import('./sync-types.js').Fact | undefined
          for (const call of turn.assistantCalls) {
            if (
              call.provider === AGGREGATE_ONLY_PROVIDER ||
              !Number.isFinite(Date.parse(call.timestamp)) ||
              call.model === '<synthetic>'
            )
              continue
            const date = dateKey(call.timestamp)
            const record = table.get(date)?.get('sessions:' + id)
            if (record) {
              if (stories && isBehavioralCall(call)) {
                const story = (record.story ??= { steps: [], prompts: [] })
                const helper = call.helperRun
                  ? sessionKey(own, call.helperRun)
                  : id !== own ||
                      session.isSidechain ||
                      session.lineage?.role === 'child' ||
                      session.agentType !== undefined ||
                      session.agentName !== undefined
                    ? own
                    : undefined
                const at = Date.parse(call.timestamp)
                if (!helper && call === primaryCall) {
                  const typed = recapPrompt(turn)
                  if (typed) {
                    const when = Date.parse(turn.timestamp)
                    story.prompts.push([Number.isFinite(when) ? when : at, typed.word, previous === typed.text])
                    previous = typed.text
                  }
                }
                const name = leaf(modelRowKey(call.model))
                story.steps.push(helper ? [at, name, helper] : [at, name])
              }
              if (
                !stories &&
                allow.includes('hours') &&
                allow.includes('actions') &&
                isBehavioralCall(call) &&
                (id !== own ||
                  call.helperRun ||
                  session.isSidechain ||
                  session.lineage?.role === 'child' ||
                  session.agentType !== undefined ||
                  session.agentName !== undefined)
              )
                (record.helpers ??= []).push([call.helperRun ? sessionKey(own, call.helperRun) : own, Date.parse(call.timestamp)])
              const model = allow.includes('models') ? canonical(call.model, call.route) : undefined
              const hour = allow.includes('hours') ? new Date(call.timestamp).getHours() : undefined
              const task = allow.includes('tasks') && turn.category ? leaf(turn.category) : undefined
              const list = (record.facts ??= [])
              let fact = list.find((f) => f.model === model && f.hour === hour && f.task === task)
              if (!fact) {
                fact = { model, hour, task, ...numbers({}) }
                list.push(fact)
              }
              if (call === primaryCall) primaryFact = fact
              add(
                fact,
                numbers({
                  calls: behavioralCallWeight(call),
                  inputTokens: call.usage.inputTokens,
                  outputTokens: callBillableOutputTokens(call),
                  cacheReadTokens: call.usage.cacheReadInputTokens,
                  cacheWriteTokens: call.usage.cacheCreationInputTokens,
                  cost: call.costUSD,
                }),
              )
            }
            if (!allow.includes('actions')) continue
            function use(group: import('./sync-types.js').Action['group'], raw: string) {
              const name = leaf(raw)
                .replace(/[\x00-\x1f]/g, '')
                .slice(0, 144)
              if (!name) return
              const cost = group === 'skill' ? call.costUSD : 0
              put(date, 'actions', group + ' · ' + name, { calls: 1, cost })
              if (!record) return
              const list = (record.actions ??= [])
              let action = list.find((x) => x.group === group && x.name === name)
              if (!action) {
                action = { group, name, count: 0, cost: 0 }
                list.push(action)
              }
              action.count++
              action.cost += cost
            }
            for (const name of call.tools ?? []) if (!name.startsWith('lang:') && !name.startsWith('mcp__')) use('command', name)
            for (const name of call.mcpTools?.length ? call.mcpTools : (call.tools ?? []).filter((n) => n.startsWith('mcp__')))
              use('server', name.split('__')[1] ?? name)
            for (const name of call.skills ?? []) use('skill', name)
            for (const name of helperKinds(call)) use('helper', name)
          }
          if (allow.includes('hours'))
            for (const call of turn.assistantCalls) {
              if (call.provider === AGGREGATE_ONLY_PROVIDER || !Number.isFinite(Date.parse(call.timestamp))) continue
              const row = put(dateKey(call.timestamp), 'hours', String(new Date(call.timestamp).getHours()), {
                calls: behavioralCallWeight(call),
                inputTokens: call.usage.inputTokens,
                outputTokens: callBillableOutputTokens(call),
                cacheReadTokens: call.usage.cacheReadInputTokens,
                cacheWriteTokens: call.usage.cacheCreationInputTokens,
                cost: call.costUSD,
              })
              if (call.isEstimated) row.estimated = (row.estimated ?? 0) + (call.estimatedCostUSD ?? call.costUSD)
            }
          const calls = turn.assistantCalls.filter(isBehavioralCall),
            primary = calls[0]
          if (!allow.includes('quality') || !primary || primary.model === '<synthetic>') continue
          const name = allow.includes('models') ? canonical(primary.model, primary.route) : 'total'
          const row = put(dateKey(primary.timestamp), 'quality', name, {})
          function increment(q: Quality) {
            q.totalTurns++
            for (const call of turn.assistantCalls) if (call.model !== '<synthetic>') q.promptCost += call.costUSD
            q.retries += turn.retries ?? 0
            if (turn.hasEdits) {
              q.editTurns++
              if (turn.retries === 0) q.oneShotTurns++
              for (const c of turn.assistantCalls) if (c.model !== '<synthetic>') q.editCost += c.costUSD
            }
            if (calls.some((c) => c.hasPlanMode || c.tools.some((t) => PLANNING_TOOLS.has(t)))) q.plans++
            for (const call of calls) {
              q.toolCalls += call.tools.length
              if (call.hasAgentSpawn) q.delegations++
              if (call.speed === 'fast') q.fast++
            }
          }
          if (primaryFact) increment((primaryFact.quality ??= quality()))
          increment((row.quality ??= quality()))
          if (allow.includes('tasks') && turn.category)
            increment(((row.tasks ??= Object.create(null))[leaf(turn.category)] ??= quality()))
        }
      }
  }
  if (hasObservations(allow)) {
    const sessionRow = (provider: string, id: string, at: string) => {
      const key = sessionKey(provider, id)
      return table.get(dateKey(at))?.get('sessions:' + (parents.get(key) ?? key))
    }
    measurePrompts(projects, (session, turn, lead, cost, estimated) => {
      const row = sessionRow(sessionTool(session), session.sessionId, turn.assistantCalls[0]?.timestamp ?? turn.timestamp)
      if (row) (row.promptsMeasured ??= []).push([canonical(lead), leaf(turn.category ?? 'unknown'), cost, estimated])
    })
    for (const [model, edits] of extractCohortObservations({ projects }).perModel)
      for (const e of edits) {
        const row = sessionRow(e.provider, e.sessionId, e.timestamp)
        if (row)
          (row.editsMeasured ??= []).push([
            canonical(model),
            leaf(e.category ?? 'unknown'),
            e.costUSD,
            e.costKnown,
            e.retries ?? 0,
            e.inputTokens,
            e.outputTokens,
            e.cacheReadTokens,
            e.cacheWriteTokens,
          ])
      }
  }
  const output = [...table].sort(([a], [b]) => a.localeCompare(b)).map(([date, rows]) => ({ date, rows: [...rows.values()] }))
  for (const d of output) {
    for (const r of d.rows)
      if (r.facts && allow.includes('models')) r.models = [...new Set(r.facts.flatMap((f) => (f.model ? [f.model] : [])))]
    precise(d, allow)
  }
  return output
}

export async function collect(allow: Category[], local = false, quick = false) {
  if (!allow.length) return []
  const period = getDateRange(quick ? 'today' : 'lifetime')
  // Include yesterday so crossing midnight cannot strand late calls.
  if (quick) period.range.start.setDate(period.range.start.getDate() - 1)
  const { days, liveProjects, cache } = await buildDurablePeriod(period)
  if (cache.complete === false) throw new Error('History still loading')
  // Aggregate-only refresh never opens session transcripts for analytics,
  // runs optimization detection or traverses Git.
  if (allow.every((k) => ['usage', 'tools', 'models', 'projects', 'tasks', 'results'].includes(k)))
    return projectDays(days, [], allow, local)
  const attributed = allow.includes('accounts')
    ? await (await import('../claude-identity.js')).applyClaudeIdentities(liveProjects, true)
    : liveProjects
  const result = projectDays(days, attributed, allow, local)
  if (allow.includes('quality')) {
    const refs = await sources()
    const seen = new Set<string>()
    const byDate = new Map(result.map((d) => [d.date, d]))
    for (const project of liveProjects)
      for (const session of project.sessions) {
        const ref = refs.get(sessionKey('claude', session.sessionId))
        if (!ref) continue
        const hits = await fileFacts<import('../compare-stats.js').CorrectionHit[]>(CORRECTIONS, ref.path, (resume) =>
          scanFileCorrections(ref.path, resume),
        ).catch(() => [])
        for (const [model, ts, at] of hits) {
          if (at === null || seen.has(model + ':' + ts)) continue
          seen.add(model + ':' + ts)
          const day = byDate.get(dateKey(ts))
          if (!day) continue
          const name = allow.includes('models') ? canonical(model) : 'total'
          let row = day.rows.find((r) => r.kind === 'quality' && r.name === name)
          if (!row) {
            row = { kind: 'quality', name, ...numbers({}), quality: quality() }
            day.rows.push(row)
          }
          row.quality!.selfCorrections++
        }
      }
  }
  if (allow.includes('optimize')) {
    const { optimize } = await buildMenubarPayloadForRange(getDateRange('today'), { provider: 'all', optimize: true })
    const date = dateKey(new Date().toISOString())
    const today = result.find((d) => d.date === date) ?? { date, rows: [] as RecordRow[] }
    for (const f of optimize?.topFindings ?? []) {
      const id = f.id?.match(/^[a-z0-9_-]+$/i)?.[0] ?? 'finding'
      today.rows.push({ kind: 'optimize', name: id + ' · ' + f.impact, ...numbers({ savingsUSD: f.savingsUSD }) })
    }
    if (!result.includes(today) && today.rows.length) result.push(today)
  }
  if (allow.includes('git') || allow.includes('archive')) {
    const { readAnalysis } = await import('./analysis.js')
    for (const d of await readAnalysis(allow)) {
      const day = result.find((v) => v.date === d.date)
      if (day) day.rows.push(...d.rows)
      else result.push(d)
    }
    result.sort((a, b) => a.date.localeCompare(b.date))
  }
  return result
}
