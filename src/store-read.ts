import { join, sep } from 'node:path'

import { cachedCallToApiCall, parseClaudeFileFull } from './parser.js'
import { dateKey } from './day-aggregator.js'
import { behavioralCallWeight } from './behavioral-weight.js'
import { billableOutputTokens, calculateCost, calculateLocalModelSavings, getModelCosts, hasPriceDiscounts, pricingModelAt } from './models.js'
import type { ParsedApiCall, Speed } from './types.js'
import { classifyTurn } from './classifier.js'
import { cleanName } from './store-snapshot.js'
import { matchesCorrection } from './workflow-insights.js'
import {
  BASH_TOOLS, cleanCommit, cleanTs, commandWord, configRootName, fileExt, idOf, newCapture, prOf, projectOf,
  type Capture, type NameKind, type Prompt,
} from './store-snapshot.js'

const PROVIDER = 'claude'

export type PriceInputs = { model: string; ts: string; input: number; output: number; cacheWrite: number; cacheRead: number; cacheWrite1h: number; webSearch: number; speed: Speed; provider: string }

/// The token price the session cache serves for a call (cachedCallToApiCall):
/// dated pricing model, plan discount, then local-model savings at $0. Null
/// when the price list does not price the model.
export function tokenPrice(c: PriceInputs): number | null {
  if (calculateLocalModelSavings(c.model, c.input, c.output, c.cacheWrite, c.cacheRead, c.webSearch, c.speed, c.cacheWrite1h)) return 0
  const model = pricingModelAt(c.model, c.ts)
  if (!getModelCosts(model)) return null
  return calculateCost(model, c.input, c.output, c.cacheWrite, c.cacheRead, c.webSearch, c.speed, c.cacheWrite1h, c.provider, hasPriceDiscounts())
}

export class NameRef {
  constructor(readonly kind: NameKind, readonly name: string | null) {}
}
const ref = ([kind, name]: [NameKind, string | null]) => new NameRef(kind, name)
const nm = (kind: NameKind, name: string | null | undefined) => name == null ? null : new NameRef(kind, name)

export type Snapshot = {
  session: unknown[]
  calls: unknown[][]
  claims: string[]
  uses: unknown[][]
  commits: unknown[][]
  turns: unknown[][]
  turnPrs: unknown[][]
  events: unknown[][]
  ids: [kind: 'tool' | 'turn' | 'event', key: string][]
}

export type FileContext = { secret: string; configDirs: string[] }

function sourceOf(path: string, configDirs: string[]): { kind: string; root: string | null } {
  for (const dir of configDirs) if (path.startsWith(join(dir, 'projects') + sep)) return { kind: 'config', root: dir }
  return { kind: path.includes(`${sep}.claude${sep}projects${sep}`) && path.includes(`${sep}local_`) ? 'desktop-agent' : 'desktop', root: null }
}

const msMs = (ts: string) => { const t = Date.parse(ts); return Number.isFinite(t) ? t : NaN }

/// One file's snapshot: its calls as `report` prices and dates them, and every
/// fact the privacy rule keeps, or null when the read did not reach the end of
/// the file. The message id is the claim; a key repeated inside the file gets a
/// `#n` ordinal on its own key only.
export async function readSnapshot(path: string, fileId: number, ctx: FileContext): Promise<Snapshot | null> {
  const testMax = process.env['CODEBURN_STORE_TEST_MAX_BYTES']
  const read = { whole: false, ...(testMax ? { maxBytes: Number(testMax) } : {}) }
  const cap: Capture = newCapture(ctx.secret)
  const parsed = await parseClaudeFileFull(path, new Set(), read, cap.collector)
  if (!read.whole) return null
  return snapshotRows(path, fileId, ctx, cap, parsed)
}

function snapshotRows(path: string, fileId: number, ctx: FileContext, cap: Capture, parsed: Awaited<ReturnType<typeof parseClaudeFileFull>>): Snapshot {
  const out: Snapshot = { session: [], calls: [], claims: [], uses: [], commits: [], turns: [], turnPrs: [], events: [], ids: [] }

  type TurnDraft = { prompt: Prompt | null; ts: string; day: string; calls: number; branch: NameRef | null; category?: string; retries?: number; edits?: boolean
    correction?: boolean; skill?: string; prs: string[]; carried?: string[]; durationMs: number | null; compacted: boolean }
  const turns: TurnDraft[] = cap.prompts.map(p => ({ prompt: p, ts: p.ts, day: p.ts ? dateKey(p.ts) : '', calls: 0, branch: ref(p.branch), prs: [], durationMs: null, compacted: false }))
  const byStart = new Map<string, number[]>()
  turns.forEach((t, i) => { const k = `${t.prompt!.sessionId}\u0000${t.ts}`; byStart.set(k, [...byStart.get(k) ?? [], i]) })

  const seen = new Map<string, number>()
  let ord = 0
  let branch: string | undefined
  let cwd: string | undefined
  let firstPromptTurn = true
  let carried: string[] | null = null
  for (const turn of parsed?.turns ?? []) {
    if (turn.gitBranch) branch = turn.gitBranch
    if (turn.calls.length === 0) continue
    const turnDay = dateKey(turn.timestamp || turn.calls[0]!.timestamp)
    const claimed = byStart.get(`${turn.sessionId}\u0000${turn.timestamp}`)?.shift()
    const turnNo = claimed ?? turns.push({ prompt: null, ts: turn.timestamp || turn.calls[0]!.timestamp, day: turnDay, calls: 0, branch: nm('branch', branch), prs: [], durationMs: null, compacted: false }) - 1
    const draft = turns[turnNo]!
    const apiCalls: ParsedApiCall[] = []
    for (const cached of turn.calls) {
      const call = cachedCallToApiCall(cached)
      if (call.provider !== PROVIDER) continue
      apiCalls.push(call)
      const day = Number.isNaN(new Date(call.timestamp).getTime()) ? turnDay : dateKey(call.timestamp)
      const raw = call.deduplicationKey
      const base = raw.replace(/:advisor:\d+$/, '')
      const id = base.startsWith('claude:') ? null : idOf(base, ctx.secret)
      const ts = cleanTs(call.timestamp) || cleanTs(turn.timestamp) || '1970-01-01T00:00:00Z'
      const stored = `${id ?? `claude:${ts}`}${raw.slice(base.length)}`
      const repeat = seen.get(stored) ?? 0
      seen.set(stored, repeat + 1)
      const key = repeat === 0 ? stored : `${stored}#${repeat}`
      const idless = id === null
      const claim = idless ? key : id
      const msg = cap.msgs.get(base)
      if (msg?.cwd) cwd = msg.cwd
      const u = call.usage
      const inputs: PriceInputs = {
        model: call.model, ts: call.timestamp, input: u.inputTokens,
        output: billableOutputTokens(call.provider, u.outputTokens, u.reasoningTokens),
        cacheWrite: u.cacheCreationInputTokens, cacheRead: u.cacheReadInputTokens,
        cacheWrite1h: call.cacheCreationOneHourTokens ?? 0, webSearch: u.webSearchRequests, speed: call.speed, provider: call.provider,
      }
      const recorded = call.costBasis === 'recorded' || call.costBasis === 'included'
      const price = recorded ? undefined : tokenPrice(inputs)
      const repriceable = !recorded && (price === null || price === call.costUSD) ? 1 : 0
      const callOrd = ord++
      const loc = { added: 0, removed: 0 }
      if (raw === base) for (const ids of msg?.toolIds.values() ?? []) for (const id of ids) { const r = cap.results.get(id); if (r) { loc.added += r.added; loc.removed += r.removed } }
      out.claims.push(claim)
      out.calls.push([
        fileId, call.provider, key, claim, idless ? 1 : 0, day, ts, cleanName('model', call.model) ?? 'other', call.speed,
        inputs.input, inputs.output, raw === base ? msg?.thinkingTokens ?? u.reasoningTokens : u.reasoningTokens, inputs.cacheRead, inputs.cacheWrite, inputs.cacheWrite1h, inputs.webSearch,
        behavioralCallWeight(call), call.costUSD, call.costBasis ?? null, repriceable,
        callOrd, turnNo, msg?.entrypoint ? ref(msg.entrypoint) : null, msg?.stop ? ref(msg.stop) : null, nm('effort', call.effort),
        msg?.tier ? ref(msg.tier) : null, msg?.geo ? ref(msg.geo) : null, msg?.requested ? ref(msg.requested) : null, msg?.webFetch ?? null,
        msg?.attrSkill ? ref(msg.attrSkill) : null, msg?.attrMcp ? ref(msg.attrMcp) : null, msg?.attrAgent ? ref(msg.attrAgent) : null,
        msg?.attrPlugin ? ref(msg.attrPlugin) : null, msg?.thinking ?? null, msg?.apiError ?? null, call.activeDurationMs ?? null, call.toolWaitMs ?? null,
        loc.added || null, loc.removed || null, call.isEstimated ? 1 : 0, call.savingsUSD ?? null, nm('project', projectOf(cwd, ctx.secret).leaf), 1,
      ])
      draft.calls++
      const skills = [...call.skills]
      const subagents = [...call.subagentTypes]
      for (const [seq, tc] of (call.toolSequence ?? []).flat().entries()) {
        const id = msg?.toolIds.get(tc.tool)?.shift() ?? null
        const result = id ? cap.results.get(id) : undefined
        if (id) out.ids.push(['tool', id])
        out.uses.push([
          fileId, callOrd, seq, id, 1, nm('tool', tc.tool), tc.tool.startsWith('mcp__') ? nm('mcp', tc.tool.split('__')[1] ?? null) : null,
          tc.tool === 'Skill' ? nm('skill', skills.shift()) : null, tc.tool === 'Agent' || tc.tool === 'Task' ? nm('subagent', subagents.shift()) : null,
          !result ? null : result.interrupted ? 'interrupted' : result.error || result.failed ? 'error' : 'ok', result?.ms ?? null, result?.bytes ?? null,
          tc.file ? nm('ext', fileExt(tc.file)) : null, tc.command !== undefined && BASH_TOOLS.has(tc.tool) ? nm('command', commandWord(tc.command)) : null,
        ])
        for (const [list, kind] of [[tc.commits, 'made'], [tc.printed, 'printed']] as const) {
          for (const c of list ?? []) { const commit = cleanCommit(c); if (commit) out.commits.push([fileId, callOrd, seq, commit, kind]) }
        }
      }
    }
    if (apiCalls.length === 0) continue
    const classified = classifyTurn({ userMessage: turn.userMessage, assistantCalls: apiCalls, timestamp: turn.timestamp, sessionId: turn.sessionId })
    draft.category = classified.category
    draft.retries = classified.retries
    draft.edits = classified.hasEdits
    draft.skill = classified.subCategory
    draft.correction = !firstPromptTurn && !!turn.userMessage.trim() && matchesCorrection(turn.userMessage)
    if (turn.userMessage.trim()) firstPromptTurn = false
    // As attributeSessionPrSpend: a turn without references carries the last
    // referenced set, and each turn's cost is split evenly across its set.
    draft.prs = turn.prRefs ?? []
    if (draft.prs.length) carried = draft.prs
    else if (carried) draft.carried = carried
  }

  const starts = turns.map((t, i) => [msMs(t.ts), i] as const).filter(([t]) => Number.isFinite(t)).sort((a, b) => a[0] - b[0])
  const turnAt = (ts: string): number | null => {
    const at = msMs(ts)
    let hit: number | null = null
    for (const [t, i] of starts) { if (t <= at) hit = i; else break }
    return hit
  }
  for (const [i, e] of cap.events.entries()) {
    const turnNo = e.ts ? turnAt(e.ts) : null
    const t = turnNo === null ? undefined : turns[turnNo]
    if (t && e.kind === 'turn_duration' && t.durationMs === null) t.durationMs = e.n1
    if (t && e.kind === 'compaction') t.compacted = true
    if (e.uuid) out.ids.push(['event', e.uuid])
    out.events.push([fileId, i, e.uuid, 1, e.ts || null, e.ts ? dateKey(e.ts) : null, e.kind, turnNo, e.n1, e.n2, e.label ? ref(e.label) : null])
  }
  for (const [i, t] of turns.entries()) {
    const uuid = t.prompt?.uuid ?? null
    if (uuid) out.ids.push(['turn', uuid])
    out.turns.push([
      fileId, i, uuid, 1, t.ts || null, t.day || null, t.calls, nm('category', t.category), t.retries ?? null, t.edits === undefined ? null : t.edits ? 1 : 0,
      t.correction === undefined ? null : t.correction ? 1 : 0, t.prompt ? ref(t.prompt.source) : null, t.prompt ? ref(t.prompt.permission) : null,
      t.prompt?.bytes ?? null, t.prompt?.images ?? null, t.durationMs, t.compacted ? 1 : 0, t.branch, nm('skill', t.skill), t.prompt ? (t.prompt.meta ? 1 : 0) : null,
    ])
    const set = t.prs.length ? t.prs : t.carried ?? []
    for (const url of set) {
      const pr = prOf(url)
      if (pr) out.turnPrs.push([fileId, i, nm('host', pr.host), nm('repo', pr.repo), pr.number, !t.prs.length ? 'carried' : cap.prLinks.has(url) ? 'link' : 'prompt', 1 / set.length])
    }
  }
  const source = sourceOf(path, ctx.configDirs)
  const project = projectOf(parsed?.workingDirectory, ctx.secret)
  const times = [...out.calls.map(c => String(c[6])), ...turns.map(t => t.ts)].filter(Boolean).sort()
  out.session = [
    fileId, cap.sessionId ?? idOf(parsed?.turns[0]?.sessionId, ctx.secret), cap.agentId, idOf(parsed?.parentSessionId, ctx.secret), nm('agent_type', parsed?.agentType), nm('version', cap.version),
    source.kind, nm('config_root', source.root === null ? null : configRootName(source.root, ctx.secret)), nm('project', project.leaf), project.digest, times[0] ?? null, times.at(-1) ?? null,
    out.turns.length, out.calls.length, out.uses.length, out.events.length, parsed?.isSidechain ? 1 : 0,
  ]
  return out
}


/// A snapshot as text for another thread: names travel as tagged pairs.
export const snapshotToJson = (snap: Snapshot | null) => JSON.stringify(snap, (_k, v) => v instanceof NameRef ? { $n: [v.kind, v.name] } : v)
export const snapshotFromJson = (json: string): Snapshot | null =>
  JSON.parse(json, (_k, v) => v && typeof v === 'object' && Array.isArray(v.$n) ? new NameRef(v.$n[0], v.$n[1]) : v) as Snapshot | null
