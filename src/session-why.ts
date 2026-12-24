import { closeSync, openSync, readFileSync } from 'fs'
import { readdir } from 'fs/promises'
import { basename, join } from 'path'

import { isBackgroundKey } from './claude-background.js'
import { calculateCost, discountFactors, getShortModelName, NO_DISCOUNT } from './models.js'
import {
  claudeBackgroundCalls,
  collectSessionMeta,
  compactEntry,
  dedupeStreamingMessageIds,
  emptySessionMeta,
  groupIntoTurns,
} from './parser.js'
import { callCommands, createHead, ghPrCommands, isCommit, namedPrNumber, pushes, readPrNumbers, readsCode, rounds } from './pr-signals.js'
import { eachEntry, entryAt, type LinePlace } from './session-lines.js'
import { cleanSessionProjectLabel, sessionCacheHitPercent } from './sessions-report.js'
import { estimateTokensFromChars } from './token-estimate.js'
import { currentUsageSnapshot } from './db/context.js'
import type { PageQuestion } from './db/session-page.js'
import type { CallFailure, CostBasis, JournalEntry, ParsedApiCall } from './types.js'

// One Claude Code session, read on demand: where its money went, prompt by
// prompt and step by step. Money comes from the parser's own dedupe, turn
// grouping and calculateCost, so totals match `codeburn sessions`. Transcript
// content (prompts, commands, output, diffs) is redacted, capped, and never
// cached, persisted or sent anywhere: the caller prints it and exits.

export const WHY_RULES = {
  hotspotTopShare: 0.2,
  hotspotMedianX: 2,
  hotspotMinShare: 0.1,
  helperShare: 0.1,
  coordinationMinCalls: 5,
  coordinationToolShare: 0.75,
  rereadShare: 0.5,
  rereadMinCalls: 10,
  carryTokens: 10_000,
  prefixTokens: 40_000,
  idleMs: 60_000,
  slowCallMs: 60_000,
}

export type WhyParts = { input: number; output: number; cacheRead: number; cacheWrite: number; webSearch: number }
export type WhyTokens = { input: number; output: number; cacheRead: number; cacheWrite: number }
export type WhyAlt = { model: string; cost: number }
export type WhyError = { exitCode: number | null; cause: string | null; location: string | null; secondary: string[] }
export type WhyHelper = { id: string; description: string; agentType: string; models: string[]; calls: number; cost: number; nested: boolean; loose: boolean }
export type WhyAgent = WhyHelper & {
  parentId: string | null; model: string; background: boolean; state: 'running' | 'done' | 'stopped'; task: string
  delegatedAt: string | null; firstCallAt: string | null; lastCallAt: string | null; handedBackAt: string | null; handedBackIn: number | null
  taskTokensEst: number; reportTokensEst: number; handBackCost: number; cacheSaving: number
  requests: number; toolCalls: number; parts: WhyParts; tokens: WhyTokens; steps: WhyStep[]; truncatedSteps?: number
}
export type WhyDetail = {
  command?: string
  description?: string
  output?: string
  path?: string
  diff?: string
  lines?: number
  input?: string
  helper?: WhyHelper
}
export type WhyStep =
  | {
    kind: 'model'; start: number; end: number; model: string; cost: number; basis?: CostBasis; parts: WhyParts; tokens: WhyTokens; startedBy: 'prompt' | 'tool' | 'message'
    /** The call failed and recorded no tokens (Antigravity), for this reason. */
    failure?: CallFailure
    cachedPct: number | null; toolCalls: number; answer?: true
  }
  | {
    kind: 'tool'; start: number; end: number; name: string; label: string; isError: boolean; error?: WhyError; helperCost?: number; detail: WhyDetail | null
    parent: number; parallel?: { index: number; of: number }; resultChars: number
  }
export type WhyTurn = {
  i: number
  ts: string
  prompt: { text: string; kind: 'text' | 'pasted' | 'system' }
  cost: number
  parts: WhyParts
  tokens: WhyTokens
  calls: number
  models: string[]
  helperCost: number
  helpers: WhyAgent[]
  wallMs: number
  steps: WhyStep[]
  compactions: string[]
  /// The mode the prompt ran in (Grok Build), unless the normal one.
  mode?: string
  /// How often the prompt was run (Grok Build), when more than once.
  attempts?: number
  truncatedSteps?: number
  /// Its steps and helpers are left out, and `--prompt` gives them.
  later?: true
  /// Opened by itself, it was still too large for the detail of every step.
  detailsOmitted?: true
}
type Base = { id: string; turn?: number; step?: number; usd: number | null; share: number | null }
export type WhyFinding = Base & (
  | { kind: 'helpers'; direct: number; nested: number; loose: number; models: string[]; descriptions: string[]; parts: WhyParts; tokens: WhyTokens; calls: number; minCalls: number; maxCalls: number; alt: WhyAlt | null }
  | { kind: 'hotspot'; calls: number; toolCalls: number; models: string[]; median: number; parts: WhyParts; tokens: WhyTokens; alt: WhyAlt | null }
  | { kind: 'coordination'; calls: number; toolCalls: number; model: string; parts: WhyParts; alt: WhyAlt | null }
  | { kind: 'reread'; calls: number; avgTokens: number }
  | { kind: 'failed'; tool: string; label: string; description: string; error: WhyError; userStopped: boolean; afterCalls: number | null }
  | { kind: 'carry'; estimate: true; source: 'tool' | 'paste'; tool: string; label: string; chars: number; tokens: number; calls: number
    /** No call of the session wrote to the cache: `writeUsd` is the price of new input. */
    asInput?: true
    writeUsd: number; readUsd: number }
  | { kind: 'prefix'; estimate: true; tokens: number; cached: number; uncached: number; writeUsd: number; readUsd: number; laterCalls: number; readCalls: number }
  | { kind: 'idle'; timeMs: number; endedBy: 'prompt' | 'tool' | 'message' | 'helper' }
  | { kind: 'slowCall'; timeMs: number; model: string; outputTokens: number }
)
/// PR work seen in this session and its helpers, from commands and their
/// results. `opened`: each `gh pr create` whose output printed a PR URL, with
/// follow-up pushes after it (naming its --head branch, or from a helper whose
/// description names that PR) in 10-minute rounds; rounds is null when the head
/// branch is unknown. `reviewRuns`: helpers that read a PR (gh pr
/// view/diff/checkout/review, or git diff under a description naming one) and
/// made no commit or push. Failed pushes count: only the command is read.
export type WhyPrWork = {
  opened: Array<{ url: string; at: string; head: string | null; followUpRounds: number | null; followUpPushes: number }>
  reviewRuns: Array<{ helperId: string; description: string; models: string[]; cost: number; pr: number | null }>
  reviewCost: number
}
export type WhyContext = { used: number; window: number | null; parts: Array<{ id: string; label: string; tokens: number }> }
export type WhyGoal = { objective: string; status: string; activeMs: number; continuations: number }
export type SessionWhy = {
  sessionId: string
  /// A helper session: the id of the session that started it.
  parentId?: string
  title: string
  project: string
  startedAt: string
  endedAt: string
  cost: number
  /// The part of `cost` no prompt holds: calls Claude Code billed but left out
  /// of the transcript. Absent when there is none to show.
  backgroundCost?: number
  calls: number
  parts: WhyParts
  tokens: WhyTokens
  models: Array<{ model: string; cost: number }>
  helperCost: number
  helperCount: number
  median: number
  turns: WhyTurn[]
  findings: WhyFinding[]
  rules: typeof WHY_RULES
  detailsOmitted: boolean
  prWork: WhyPrWork
  /// What fills the context at the last call (Grok Build), as the tool counts it.
  context?: WhyContext
  /// The goal set in the chat (Grok Build).
  goal?: WhyGoal
  /// The log is deleted: this is what the database holds.
  textGone?: true
}

/// `--by-prompt`: the steps of a prompt come when it is opened. The PR work of a
/// session with very many helper calls has a question of its own.
export type SessionPage = Omit<SessionWhy, 'prWork'> & { prWork?: WhyPrWork }
/// `--stored`: the figures of the last update, shown while a very long log is read. Its prompts are not known yet.
export type SessionFacts = Pick<SessionWhy, 'sessionId' | 'title' | 'project' | 'startedAt' | 'endedAt' | 'cost' | 'backgroundCost' | 'calls' | 'parts' | 'tokens' | 'models' | 'helperCost' | 'helperCount'>

// ── redaction and caps ──────────────────────────────────────────────────

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/\bsk-[A-Za-z0-9_-]{12,}/g, 'sk-••••'],
  [/\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g, '$1_••••'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, 'github_pat_••••'],
  [/\bglpat-[A-Za-z0-9_-]{16,}/g, 'glpat-••••'],
  [/\b([sr]k_(?:live|test)_)[A-Za-z0-9]{10,}/g, '$1••••'],
  [/\b(aws_secret_access_key|aws_session_token)(["']?\s*[:=]\s*["']?)[^\s"',;]+/gi, '$1$2••••'],
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:)[^\s@/]+@/gi, '$1••••@'],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, 'xox•-••••'],
  [/\b(AKIA|ASIA)[0-9A-Z]{16}\b/g, '$1••••'],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, 'AIza••••'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, 'eyJ••••'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[private key omitted]'],
  [/(authorization|bearer|x-api-key|api[_-]?key|access[_-]?token|token|secret|password|passwd)(["']?\s*[:=]\s*["']?|\s+)(?!•)[^\s"',;]{8,}/gi, '$1$2••••'],
  [/^([A-Z][A-Z0-9_]*(KEY|TOKEN|SECRET|PASSWORD|PASS|PWD|DSN|CREDENTIALS?)[A-Z0-9_]*\s*=\s*).+$/gm, '$1••••'],
  [/\b[A-Za-z0-9+/]{120,}={0,2}/g, '[base64 omitted]'],
]

export function redact(text: string): string {
  return SECRET_PATTERNS.reduce((acc, [re, rep]) => acc.replace(re, rep), text)
}

const MASK_WINDOW = 2000

// Cuts s at n as before, unless a secret found within MASK_WINDOW past the cut
// starts before it and ends after it: then the text ends where that secret
// starts, followed by its mask, so the whole secret is masked.
export function cutAt(s: string, n: number): string {
  if (s.length <= n) return s
  const w = s.slice(0, n + MASK_WINDOW)
  let at = n
  let mask = ''
  for (const [re, rep] of SECRET_PATTERNS) {
    for (const m of w.matchAll(re)) {
      if (m.index >= at) break
      if (m.index + m[0].length > n) { at = m.index; mask = rep.replace(/\$(\d)/g, (_, d: string) => m[Number(d)] ?? ''); break }
    }
  }
  return (s.slice(0, at) + mask).slice(0, n)
}

// Uncapped fields stay whole up to this length; past it they are cut so that
// masking stays bounded.
const FIELD_CHARS = 4000
export const redactField = (s: string) => (s.length > FIELD_CHARS ? redact(cutAt(s, FIELD_CHARS)) + '…' : redact(s))

// redact, also giving each output character's index in text (-1 for mask
// characters) and which characters of text a mask took the place of.
function redactTracked(text: string): { out: string; from: number[]; masked: Uint8Array } {
  let out = text
  let from = Array.from({ length: text.length }, (_, i) => i)
  const masked = new Uint8Array(text.length)
  for (const [re, rep] of SECRET_PATTERNS) {
    let next = ''
    const nextFrom: number[] = []
    let last = 0
    const keep = (a: number, b: number) => { next += out.slice(a, b); for (let i = a; i < b; i++) nextFrom.push(from[i]!) }
    for (const m of out.matchAll(new RegExp(re.source, re.flags + 'd'))) {
      keep(last, m.index)
      const groups = new Set<number>()
      for (const part of rep.split(/(\$\d)/)) {
        const g = /^\$(\d)$/.exec(part)
        const span = g ? m.indices![Number(g[1])] : undefined
        if (span) { keep(span[0], span[1]); for (let i = span[0]; i < span[1]; i++) groups.add(i) }
        else if (!g) { next += part; for (let i = 0; i < part.length; i++) nextFrom.push(-1) }
      }
      for (let i = m.index; i < m.index + m[0].length; i++) if (!groups.has(i) && from[i]! >= 0) masked[from[i]!] = 1
      last = m.index + m[0].length
    }
    keep(last, out.length)
    out = next
    from = nextFrom
  }
  return { out, from, masked }
}

// A diff shows two texts: the old one (context and removed lines) and the new one
// (context and added lines), each without its prefixes. The shown diff is masked as
// a whole, as redact does, and every character that masking the old or the new
// text masks is masked in it too.
function redactDiff(shown: string): string {
  const whole = redactTracked(shown)
  const more = new Uint8Array(shown.length)
  let any = false
  const sides = [{ text: '', at: [] as number[] }, { text: '', at: [] as number[] }]
  const flush = () => {
    for (const side of sides) {
      const { masked } = redactTracked(side.text)
      side.at.forEach((pos, i) => { if (masked[i] && pos >= 0 && !whole.masked[pos]) { more[pos] = 1; any = true } })
      side.text = ''
      side.at = []
    }
  }
  let offset = 0
  for (const line of shown.split('\n')) {
    const p = line.charAt(0)
    if (p === ' ' || p === '-' || p === '+') {
      for (const [k, side] of sides.entries()) {
        if (p === (k ? '-' : '+')) continue
        if (side.at.length) { side.text += '\n'; side.at.push(-1) }
        side.text += line.slice(1)
        for (let i = 1; i < line.length; i++) side.at.push(offset + i)
      }
    } else flush()
    offset += line.length + 1
  }
  flush()
  if (!any) return whole.out
  let out = ''
  for (let i = 0; i < whole.out.length; i++) {
    const pos = whole.from[i]!
    if (pos >= 0 && more[pos]) { if (!(i > 0 && whole.from[i - 1]! >= 0 && more[whole.from[i - 1]!])) out += '••••' }
    else out += whole.out[i]
  }
  return out
}

// JSON escapes (\n, \") hide line starts and quotes from the patterns, so each
// string, the last one possibly cut short, is masked as its own text.
const redactJsonStrings = (j: string) => j.replace(/"((?:[^"\\\n]|\\.)*)("?)/g, (t, body: string, close: string) => {
  try {
    const v = JSON.parse(`"${body}"`) as string
    const r = redact(v)
    return r === v ? t : JSON.stringify(r).slice(0, close ? undefined : -1)
  } catch { return t }
})

const LINE_CHARS = 400
const capLine = (l: string) => (l.length > LINE_CHARS ? cutAt(l, LINE_CHARS) + '…' : l)
function capHead(s: string, n: number): string {
  const ls = s.split('\n')
  return (ls.length > n ? [...ls.slice(0, n), `… ${ls.length - n} more lines`] : ls).map(capLine).join('\n')
}
const KEY_FENCE = /-----(BEGIN|END) [A-Z ]*PRIVATE KEY-----/g
// Keeps the first lines too: "Exit code N" leads a failed command's output.
// A private key opened in the dropped lines and closed in the kept ones gets its
// header back, so the mask covers the kept part of it.
function capTail(s: string, n = 40): string {
  const ls = s.split('\n')
  if (ls.length <= n) return ls.map(capLine).join('\n')
  const tail = ls.slice(-(n - 6))
  const open = [...ls.slice(0, -(n - 6)).join('\n').matchAll(KEY_FENCE)].at(-1)?.[1] === 'BEGIN' && [...tail.join('\n').matchAll(KEY_FENCE)].some(m => m[1] === 'END')
  return [...ls.slice(0, 6), `… ${ls.length - n} lines`, ...(open ? ['-----BEGIN PRIVATE KEY-----'] : []), ...tail].map(capLine).join('\n')
}

// ── pricing ─────────────────────────────────────────────────────────────

const ZERO_PARTS: WhyParts = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, webSearch: 0 }

// Tokens priced on a call's behalf take that call's long-context tier, which
// its whole prompt decides, so the parts priced one at a time add up to its cost.
export function priceFor(c: ParsedApiCall, input: number, output: number, cacheWrite: number, cacheRead: number, webSearch = 0, oneHour = 0, model = c.model): number {
  const safe = (n: number | undefined) => (n !== undefined && Number.isFinite(n) && n > 0 ? n : 0)
  // A background call sums many requests, so it is priced without a tier.
  const prompt = isBackgroundKey(c.deduplicationKey) ? 0 : safe(c.usage.inputTokens) + safe(c.usage.cacheReadInputTokens) + Math.max(safe(c.usage.cacheCreationInputTokens), safe(c.cacheCreationOneHourTokens))
  return calculateCost(model, input, output, cacheWrite, cacheRead, webSearch, c.speed, oneHour, c.provider, false, prompt)
}

export function partsOf(c: ParsedApiCall): WhyParts {
  if (c.costUSD === 0) return { ...ZERO_PARTS }
  const u = c.usage
  const d = c.listCostUSD === undefined ? NO_DISCOUNT : discountFactors(c.model, c.provider)
  return {
    input: priceFor(c, u.inputTokens, 0, 0, 0) * d.input,
    output: priceFor(c, 0, u.outputTokens, 0, 0) * d.output,
    cacheRead: priceFor(c, 0, 0, 0, u.cacheReadInputTokens) * d.cacheRead,
    cacheWrite: priceFor(c, 0, 0, u.cacheCreationInputTokens, 0, 0, c.cacheCreationOneHourTokens ?? 0) * d.cacheWrite,
    webSearch: priceFor(c, 0, 0, 0, 0, u.webSearchRequests) * d.other,
  }
}

export function sumParts(calls: ParsedApiCall[]): { parts: WhyParts; tokens: WhyTokens } {
  const parts = { ...ZERO_PARTS }
  const tokens: WhyTokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  for (const c of calls) {
    const p = partsOf(c)
    for (const k of Object.keys(parts) as Array<keyof WhyParts>) parts[k] += p[k]
    tokens.input += c.usage.inputTokens
    tokens.output += c.usage.outputTokens
    tokens.cacheRead += c.usage.cacheReadInputTokens
    tokens.cacheWrite += c.usage.cacheCreationInputTokens
  }
  return { parts, tokens }
}

export const costOf = (calls: ParsedApiCall[]) => calls.reduce((s, c) => s + c.costUSD, 0)

export const cacheSavingOf = (calls: ParsedApiCall[]) =>
  calls.reduce((s, c) => s + priceFor(c, c.usage.cacheReadInputTokens, 0, 0, 0) - priceFor(c, 0, 0, 0, c.usage.cacheReadInputTokens), 0)

// One tier down, offered only as a repricing of the same tokens.
export function tierDown(model: string): string | null {
  const m = model.toLowerCase()
  if (m.includes('fable')) return 'claude-opus-5-5'
  if (m.includes('opus')) return 'claude-sonnet-5'
  if (m.includes('sonnet')) return 'claude-haiku-4-5'
  return null
}

function repriced(calls: ParsedApiCall[]): WhyAlt | null {
  const models = new Set(calls.map(c => c.model))
  const alt = models.size === 1 ? tierDown([...models][0]!) : null
  if (!alt) return null
  const cost = calls.reduce((s, c) => s + priceFor(c, c.usage.inputTokens, c.usage.outputTokens, c.usage.cacheCreationInputTokens,
    c.usage.cacheReadInputTokens, c.usage.webSearchRequests, c.cacheCreationOneHourTokens ?? 0, alt), 0)
  return cost > 0 && cost < costOf(calls) ? { model: getShortModelName(alt), cost } : null
}

// ── transcript reading ─────────────────────────────────────────────────

type ToolUse = { id: string; name: string; input: Record<string, unknown>; ts: number; at?: LinePlace; label?: string; detail?: WhyDetail | null }
type Result = {
  at?: LinePlace
  ts: number; isError: boolean; text: string; tur: Record<string, unknown>; chars: number; error?: WhyError
  /// The user turned the call down or stopped it, where the text does not say so.
  userStopped?: boolean
  /// An edited message took it out of the context again.
  dropped?: boolean
}
type Msg = { firstTs: number; lastTs: number; toolUses: ToolUse[] }
type HandBack = { ts: number; deliveredTs: number | null; status: string; chars: number }
type Read = {
  calls: ParsedApiCall[]
  /** The calls Claude Code billed beyond its logs, given the calls of the helper logs by path. */
  readBackground: (subagents: Pick<ReadonlyMap<string, ParsedApiCall[]>, 'get'>) => Promise<ParsedApiCall[]>
  /** Where the last total of the session ends in the log, 0 without one. What was billed beyond the logs comes from those. */
  totalsUpTo: number
  turns: ReturnType<typeof groupIntoTurns>
  msgs: Map<string, Msg>
  results: Map<string, Result>
  inputs: Array<{ ts: number; kind: 'tool' | 'message' }>
  earliestInputs?: number[]
  durations: Array<{ ts: number; ms: number }>
  compactions: number[]
  pastes: Map<number, number>
  systemTs: Set<string>
  title: string
  cwd: string
  spawnLinks: Record<string, string>
  spawnIds: string[]
  handBacks: Map<string, HandBack>
}

const ms = (ts: unknown) => (typeof ts === 'string' ? Date.parse(ts) : NaN)

function blockText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(b => (b && typeof b === 'object' && (b as { type?: unknown }).type === 'text' ? String((b as { text?: unknown }).text ?? '') : '')).join('\n')
}

// An async helper's tool_result only acknowledges the launch. Its hand-back is a
// `<task-notification>` naming the spawn's `<tool-use-id>` and a `<status>`, with
// the report in `<result>`: first a `queue-operation` enqueue line when the helper
// finished, then a user line (string content) when the parent read it.
function noteHandBack(r: Read, text: string, ts: number, delivered: boolean): void {
  const id = /<tool-use-id>([^<]+)<\/tool-use-id>/.exec(text)?.[1]
  if (!id || !Number.isFinite(ts)) return
  const prev = r.handBacks.get(id)
  r.handBacks.set(id, {
    ts: Math.min(prev?.ts ?? ts, ts),
    deliveredTs: prev?.deliveredTs ?? (delivered ? ts : null),
    status: prev?.status || (/<status>([^<]*)<\/status>/.exec(text)?.[1] ?? ''),
    chars: Math.max(prev?.chars ?? 0, /<result>([\s\S]*)<\/result>/.exec(text)?.[1]?.length ?? 0),
  })
}

const emptyRead = (): Read => ({ calls: [], readBackground: async () => [], totalsUpTo: 0, turns: [], msgs: new Map(), results: new Map(), inputs: [], durations: [], compactions: [], pastes: new Map(), systemTs: new Set(), title: '', cwd: '', spawnLinks: {}, spawnIds: [], handBacks: new Map() })

function noteEntry(r: Read, e: JournalEntry, at: LinePlace): void {
  const ts = ms(e.timestamp)
  if (typeof e.cwd === 'string' && e.cwd) r.cwd = e.cwd
  if (e.type === 'queue-operation') {
    if (e['operation'] === 'enqueue' && typeof e['content'] === 'string') noteHandBack(r, e['content'], ts, false)
    return
  }
  if (e.type === 'system') {
    if (e['subtype'] === 'turn_duration' && typeof e['durationMs'] === 'number') r.durations.push({ ts, ms: e['durationMs'] })
    if (e['subtype'] === 'compact_boundary') r.compactions.push(ts)
    return
  }
  const content = (e.message as { content?: unknown } | undefined)?.content
  if (e.type === 'assistant') {
    const id = (e.message as { id?: string } | undefined)?.id
    if (!id) return
    const m = r.msgs.get(id) ?? { firstTs: ts, lastTs: ts, toolUses: [] }
    m.lastTs = ts
    if (Array.isArray(content)) {
      for (const b of content) {
        if (b?.type !== 'tool_use' || !b.id || m.toolUses.some(t => t.id === b.id)) continue
        m.toolUses.push({ id: b.id, name: b.name, input: (b.input ?? {}) as Record<string, unknown>, ts, at })
        if (b.name === 'Agent' || b.name === 'Task') r.spawnIds.push(b.id)
      }
    }
    r.msgs.set(id, m)
    return
  }
  if (e.type !== 'user' || !Number.isFinite(ts)) return
  const hasResult = Array.isArray(content) && content.some(b => b?.type === 'tool_result')
  r.inputs.push({ ts, kind: hasResult ? 'tool' : 'message' })
  if (hasResult) {
    const tur = e['toolUseResult']
    for (const b of content as Array<Record<string, unknown>>) {
      if (b?.['type'] !== 'tool_result' || typeof b['tool_use_id'] !== 'string') continue
      const text = blockText(b['content'])
      r.results.set(b['tool_use_id'], { at, ts, isError: b['is_error'] === true, text, tur: tur && typeof tur === 'object' ? tur as Record<string, unknown> : {}, chars: text.length })
    }
  } else {
    const text = blockText(content)
    if (/^\s*<task-notification>/.test(text)) noteHandBack(r, text, ts, true)
    if (e['isMeta'] === true || e['isCompactSummary'] === true || SYSTEM_PROMPT.test(text)) r.systemTs.add(String(e.timestamp))
    const pasted = text.match(/<pasted_content[\s\S]*?(<\/pasted_content>|$)/g)
    if (pasted) r.pastes.set(ts, pasted.join('').length)
  }
}

/// `light`: a result keeps its text only where a finding or the PR work asks for it. `at` says where the rest is.
function readTranscript(filePath: string, light = false): Read {
  const compacted: JournalEntry[] = []
  const sessionMeta = emptySessionMeta()
  const r = emptyRead()
  const opensPr = new Set<string>()
  eachEntry(filePath, (e, at, counted) => {
    collectSessionMeta(e, sessionMeta)
    const compact = compactEntry(counted)
    compacted.push(compact)
    if (compact.savedTotal) r.totalsUpTo = at[0] + at[1]
    noteEntry(r, e, at)
    if (!light) return
    const content = (e.message as { content?: unknown } | undefined)?.content
    if (!Array.isArray(content)) return
    for (const b of content as Array<Record<string, unknown>>) {
      if (b?.['type'] === 'tool_use' && b['name'] === 'Bash' && createsPr(str((b['input'] as Record<string, unknown> | undefined)?.['command']))) opensPr.add(String(b['id']))
      const result = b?.['type'] === 'tool_result' ? r.results.get(String(b['tool_use_id'])) : undefined
      if (!result) continue
      if (!result.isError && !opensPr.has(String(b['tool_use_id']))) result.text = ''
      result.tur = asked(result.tur)
    }
  })
  // The parser starts a turn on any user text, including helper hand-backs and
  // other injected messages; fold those into the prompt they arrived under so
  // the list is the prompts a person typed. Every call still lands in one turn.
  const deduped = dedupeStreamingMessageIds(compacted)
  for (const t of groupIntoTurns(deduped, new Set())) {
    const prev = r.turns.at(-1)
    if (prev && r.systemTs.has(t.timestamp)) prev.assistantCalls.push(...t.assistantCalls)
    else r.turns.push({ ...t, assistantCalls: [...t.assistantCalls] })
  }
  r.calls = r.turns.flatMap(t => t.assistantCalls)
  r.title = sessionMeta.title ?? ''
  r.spawnLinks = sessionMeta.agentSpawnLinks
  r.readBackground = async subagents => [...(await claudeBackgroundCalls(filePath, compacted, deduped, sessionMeta, subagents)).values()].flat()
  return r
}

// ── helpers (sub-agent transcripts) ─────────────────────────────────────

type Commands = Array<Pick<ParsedApiCall, 'timestamp' | 'toolSequence'>>
type HelperRun = WhyHelper & {
  file: string; toolUseId: string; startTs: number; readonly callList: ParsedApiCall[]; spawnIds: string[]; mentioned: number | null; read: Read
  /// The calls whose commands can say something of a pull request, and the ones it opened.
  commands: () => Commands
  opens: () => PrOpen[]
}

/// What the database holds of a helper whose log is still the one it read. Each message counts once there, so a
/// forked helper does not count what it took over from its parent.
export type StoredHelper = { models: string[]; calls: number; cost: number; startTs: number; spawnIds: string[]; callList: () => ParsedApiCall[]; commands: () => Commands }
/// The database's side of one session. Everything is undefined where its log has changed since.
export type StoredSide = {
  helper: (file: string) => StoredHelper | undefined
  /// What was billed beyond the logs, when the database has read the log up to the byte `upTo`.
  background: (upTo: number) => ParsedApiCall[] | undefined
}

async function jsonlUnder(dir: string, out: string[] = []): Promise<string[]> {
  for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const p = join(dir, e.name)
    if (e.isDirectory()) await jsonlUnder(p, out)
    else if (e.name.endsWith('.jsonl')) out.push(p)
  }
  return out
}

type Sidecar = { toolUseId?: unknown; description?: unknown; agentType?: unknown }
export const helperFiles = async (sessionFile: string) => (await jsonlUnder(join(sessionFile.replace(/\.jsonl$/, ''), 'subagents'))).sort()

function helperRun(file: string, spawnLinks: Record<string, string>, facts: Pick<HelperRun, 'calls' | 'cost' | 'models' | 'startTs' | 'spawnIds' | 'read' | 'commands' | 'opens'> & { callList: () => ParsedApiCall[] }): HelperRun {
  let meta: Sidecar = {}
  try { meta = JSON.parse(readFileSync(file.replace(/\.jsonl$/, '.meta.json'), 'utf8')) as Sidecar } catch { /* no sidecar */ }
  const id = basename(file, '.jsonl')
  let calls: ParsedApiCall[] | undefined
  return {
    ...facts,
    id,
    file,
    toolUseId: typeof meta.toolUseId === 'string' ? meta.toolUseId : spawnLinks[id.replace(/^agent-/, '')] ?? '',
    description: typeof meta.description === 'string' ? redactField(meta.description) : '',
    agentType: typeof meta.agentType === 'string' ? meta.agentType : '',
    nested: false,
    loose: false,
    mentioned: namedPrNumber(typeof meta.description === 'string' ? meta.description : ''),
    get callList() { return calls ??= facts.callList() },
  }
}

function readHelper(file: string, spawnLinks: Record<string, string>, budget: DetailBudget, stored?: StoredHelper): HelperRun {
  const read = readTranscript(file)
  if (stored && stored.calls !== read.calls.length) {
    const counted = new Set(stored.callList().map(c => c.deduplicationKey))
    read.calls = read.calls.filter(c => counted.has(c.deduplicationKey))
  }
  decideDetails(read, read.calls, budget)
  const { calls, spawnIds } = read
  const opens = prOpens(read)
  return helperRun(file, spawnLinks, {
    models: [...new Set(calls.map(c => getShortModelName(c.model)))], calls: calls.length, cost: costOf(calls),
    startTs: Math.min(...calls.map(c => ms(c.timestamp)).filter(Number.isFinite)),
    spawnIds, callList: () => calls, commands: () => calls, opens: () => opens, read: slimHelperRead(read),
  })
}

function storedHelper(file: string, spawnLinks: Record<string, string>, stored: StoredHelper): HelperRun {
  return helperRun(file, spawnLinks, {
    ...stored,
    models: [...new Set(stored.models.map(getShortModelName))],
    // Only the log has the link a command printed.
    opens: () => stored.commands().some(c => callCommands(c).some(createsPr)) ? prOpens(readTranscript(file)) : [],
    read: emptyRead(),
  })
}

/// What a result says of a helper that was started.
const asked = (tur: Record<string, unknown>) => ({ isAsync: tur['isAsync'], status: tur['status'] })

// A session can have thousands of helpers, so each keeps only what its steps
// show, worked out now, not its raw tool input and output.
function slimHelperRead(r: Read): Read {
  slim(r)
  r.turns = []
  r.readBackground = async () => []
  return r
}

function slim(r: Read): void {
  for (const m of r.msgs.values()) for (const tu of m.toolUses) {
    tu.label ??= redactField(toolLabel(tu.name, tu.input))
    if (tu.name !== 'Agent' && tu.name !== 'Task') tu.input = {}
  }
  for (const res of r.results.values()) {
    if (res.isError) res.error ??= errorCause(res.text)
    res.text = ''
    res.tur = asked(res.tur)
  }
}

const toolUsesOf = (r: Read, call: ParsedApiCall): ToolUse[] => {
  const m = r.msgs.get(call.deduplicationKey.split(':advisor:')[0]!)
  return call.deduplicationKey.includes(':advisor:') || !m ? [] : m.toolUses
}

/// The last line of the log that is input to the model and not later than `ts`. Lines can be out of order, so it is looked for among the
/// earliest times from each line on, which only grow.
function inputBefore(r: Read, ts: number): Read['inputs'][number] | undefined {
  let earliest = r.earliestInputs
  if (!earliest) {
    earliest = r.earliestInputs = r.inputs.map(x => x.ts)
    for (let i = earliest.length - 2; i >= 0; i--) earliest[i] = Math.min(earliest[i]!, earliest[i + 1]!)
  }
  let low = 0
  let high = earliest.length
  while (low < high) {
    const mid = (low + high) >> 1
    if (earliest[mid]! <= ts) low = mid + 1
    else high = mid
  }
  return r.inputs[low - 1]
}

type DetailBudget = { left: number; omitted: boolean }
const NEARLY_SPENT = 2_000
// Decided per transcript as it is read, in the order steps are built (the
// session's prompts, then each helper), so a detail past the budget is never held.
// ponytail: one global budget keeps the payload under the app's 16MB pipe cap; per-turn loading if real sessions hit it.
function decideDetails(r: Read, calls: ParsedApiCall[], budget: DetailBudget): void {
  const fits = (detail: WhyDetail) => JSON.stringify(detail).length <= budget.left
  for (const call of calls) for (const tu of toolUsesOf(r, call)) {
    // A result only adds to a detail. Near the end most do not fit even without it, and to mask it is most of the work.
    const detail = budget.left > NEARLY_SPENT || fits(toolDetail(tu.name, tu.input, undefined)) ? toolDetail(tu.name, tu.input, r.results.get(tu.id)) : null
    if (detail && fits(detail)) { tu.detail = detail; budget.left -= JSON.stringify(detail).length } else { tu.detail = null; budget.omitted = true }
  }
}

// ── steps ───────────────────────────────────────────────────────────────

// Tallies and log pointers that follow the real error ("Found 1 error.").
const SUMMARY_LINE = /^\s*(Found \d+ errors?|\d+ (failed|errors?)\b|npm (ERR!|error) (A complete log|code|path|errno|command|Lifecycle|Failed at|This is probably))/
const ERR_LINE = /\b(error|Error|ERROR|ERR!|No such file|not found|failed|FAIL|Exception|denied|fatal)\b/

// What ended a failed command: the exit code, then the exception line of the
// last traceback, otherwise the last error-looking line.
export function errorCause(text: string): WhyError {
  const lines = text.split('\n')
  const exit = /Exit code (\d+)/.exec(lines[0] ?? '')
  const tb = lines.reduce((last, l, i) => (l.startsWith('Traceback (most recent call last)') ? i : last), -1)
  let cause: string | null = null
  let causeIdx = -1
  let location: string | null = null
  if (tb >= 0) {
    for (let i = tb + 1; i < lines.length; i++) if (lines[i]!.trim() && !/^\s/.test(lines[i]!)) { cause = lines[i]!.trim(); causeIdx = i; break }
    for (let i = tb + 1; i < (causeIdx < 0 ? lines.length : causeIdx); i++) {
      const m = /^\s*File "(.+?)", line (\d+)/.exec(lines[i]!)
      if (m) location = `${m[1]}, line ${m[2]}`
    }
  } else {
    for (let i = lines.length - 1; i >= (exit ? 1 : 0); i--) if (ERR_LINE.test(lines[i]!) && !SUMMARY_LINE.test(lines[i]!)) { cause = lines[i]!.trim(); causeIdx = i; break }
    if (!cause) for (let i = lines.length - 1; i >= (exit ? 1 : 0); i--) if (lines[i]!.trim()) { cause = lines[i]!.trim(); causeIdx = i; break }
  }
  const secondary = lines
    .map((l, i) => ({ l: l.trim(), i }))
    .filter(({ l, i }) => i > (exit ? 0 : -1) && ERR_LINE.test(l) && !SUMMARY_LINE.test(l) && (tb < 0 || i < tb) && i !== causeIdx)
    .map(x => redact(capLine(x.l)))
    .slice(-3)
  return { exitCode: exit ? Number(exit[1]) : null, cause: cause === null ? null : redact(capLine(cause)), location, secondary }
}

const str = (v: unknown) => (typeof v === 'string' ? v : '')

// `cd dir && FOO=1 cmd` -> `cmd`: the part that names what ran.
function stripSetup(cmd: string): string {
  let c = cmd.split('\n')[0]!
  for (let prev = ''; prev !== c;) { prev = c; c = c.replace(/^\s*(cd\s+("[^"]*"|'[^']*'|\S+)|[A-Z_]+=("[^"]*"|\S+))\s*(&&|;)\s*/, '') }
  return c
}

export function toolLabel(name: string, input: Record<string, unknown>): string {
  if (name === 'Bash') return cutAt(stripSetup(str(input['command'])), 100)
  if (['Read', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(name)) return basename(str(input['file_path']) || str(input['notebook_path']))
  if (name === 'Agent' || name === 'Task') return str(input['description'])
  if (name === 'Grep' || name === 'Glob') return str(input['pattern'])
  if (name === 'WebFetch') return str(input['url'])
  if (name === 'WebSearch' || name === 'ToolSearch') return str(input['query'])
  if (name === 'Skill') return str(input['skill'])
  return ''
}

/** A shell step's command as the view shows it: its first 40 lines, masked. */
export function shellCommandDetail(command: string): string {
  return redact(capHead(command, 40))
}

/** An edit's change as the view shows it: its first 60 lines, masked. */
export const shownDiff = (diff: string) => redactDiff(capHead(diff, 60))

export function toolDetail(name: string, input: Record<string, unknown>, res: Pick<Result, 'isError' | 'text' | 'tur'> | undefined): WhyDetail {
  const out = res?.text ?? ''
  const tur = res?.tur ?? {}
  if (name === 'Bash') return { command: shellCommandDetail(str(input['command'])), description: redactField(str(input['description'])), output: redact(capTail(out || [str(tur['stdout']), str(tur['stderr'])].filter(Boolean).join('\n'))) }
  if (name === 'Edit' || name === 'MultiEdit') {
    const patch = Array.isArray(tur['structuredPatch']) ? tur['structuredPatch'] as Array<{ oldStart: number; oldLines: number; newStart: number; newLines: number; lines: string[] }> : []
    const diff = patch.flatMap(h => [`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`, ...(Array.isArray(h.lines) ? h.lines : [])]).join('\n')
    return { path: str(input['file_path']), diff: shownDiff(diff), ...(res?.isError ? { output: redact(capTail(out)) } : {}) }
  }
  if (name === 'Write') {
    const c = str(input['content'])
    return { path: str(input['file_path']), lines: c.split('\n').length, diff: redactDiff(capHead(c.split('\n').slice(0, 14).map(l => '+' + l).join('\n'), 14)) }
  }
  if (name === 'Read') {
    const f = (tur['file'] ?? {}) as { numLines?: number }
    return { path: str(input['file_path']), ...(typeof f.numLines === 'number' ? { lines: f.numLines } : {}), ...(res?.isError ? { output: redact(capTail(out)) } : {}) }
  }
  return { input: redact(redactJsonStrings(capHead(cutAt(JSON.stringify(input, null, 1), 1200), 30))), output: redact(capTail(cutAt(out, 4000))) }
}

export const DETAIL_BUDGET_CHARS = 6_000_000
const STILL_RUNNING_MS = 10 * 60_000

// ── the view model ──────────────────────────────────────────────────────

const SYSTEM_PROMPT = /^\s*(<task-notification|<command-|<local-command|<system-reminder|<bash-|Another Claude session sent|\[Request interrupted|Caveat:)/
const USER_STOP = /doesn't want to proceed|Request interrupted|was rejected/

export function promptOf(text: string, system: boolean): WhyTurn['prompt'] {
  if (system || SYSTEM_PROMPT.test(text)) {
    const cmd = /<command-name>([^<]+)<\/command-name>/.exec(text)?.[1]
    return { text: redact(cutAt((cmd ?? text.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim(), 200)), kind: 'system' }
  }
  const pasted = /<pasted_content/.test(text)
  return { text: redact(cutAt(text.replace(/<\/?pasted_content[^>]*>/g, ' ').replace(/\s+/g, ' ').trim(), 280)), kind: pasted ? 'pasted' : 'text' }
}

export function median(values: number[]): number {
  const v = values.filter(x => x > 0).sort((a, b) => a - b)
  if (v.length === 0) return 0
  const mid = v.length >> 1
  return v.length % 2 ? v[mid]! : (v[mid - 1]! + v[mid]!) / 2
}

export async function buildSessionWhy(filePath: string): Promise<SessionWhy> {
  const budget: DetailBudget = { left: DETAIL_BUDGET_CHARS, omitted: false }
  const read = readTranscript(filePath)
  decideDetails(read, read.calls, budget)
  const helpers = (await helperFiles(filePath)).map(file => readHelper(file, read.spawnLinks, budget))
  const background = await read.readBackground(new Map(helpers.map(h => [h.file, h.callList])))
  const laid = layOut(read, helpers)
  const agentOf = agents(read, helpers, laid)
  for (const t of laid.turns) t.helpers = laid.turnRuns[t.i - 1]!.map(h => agentOf(h, t))
  return { ...conclude(filePath, read, helpers, background, laid), detailsOmitted: budget.omitted, prWork: buildPrWork(prOpens(read), read.calls, helpers) }
}

type Laid = { turns: WhyTurn[]; turnRuns: HelperRun[][]; turnOfHelper: Map<string, number> } & ReturnType<typeof stepper>

function stepper(helpers: HelperRun[]) {
  const helperByTool = new Map(helpers.filter(h => h.toolUseId).map(h => [h.toolUseId, h]))
  const stepResult = new Map<WhyStep, Result>()

  // Every priced call in time order, for "later calls" math.
  const allCalls: Array<{ call: ParsedApiCall; ts: number; turn: number; toolUse: boolean }> = []
  const callOf = new Map<WhyStep, ParsedApiCall>()
  const stepsOf = (r: Read, calls: ParsedApiCall[], start: number, turn: number) => {
    const steps: WhyStep[] = []
    const parentOf = new Map<WhyStep, WhyStep>()
    const seen: HelperRun[] = []
    let end = start
    for (const call of calls) {
      const id = call.deduplicationKey.split(':advisor:')[0]!
      const m = r.msgs.get(id)
      const firstTs = m?.firstTs ?? ms(call.timestamp)
      const lastTs = m?.lastTs ?? firstTs
      const input = inputBefore(r, firstTs)
      const sentAt = input && input.ts >= start ? input.ts : start
      const startedBy = !input || input.ts <= start ? 'prompt' : input.kind
      const toolUses = toolUsesOf(r, call)
      if (turn) allCalls.push({ call, ts: firstTs, turn, toolUse: toolUses.length > 0 })
      const u = call.usage
      const cachedPct = sessionCacheHitPercent(u.inputTokens, u.cacheReadInputTokens, u.cacheCreationInputTokens)
      const modelStep: WhyStep = {
        kind: 'model', start: sentAt - start, end: lastTs - start, model: getShortModelName(call.model), cost: call.costUSD,
        ...(call.costBasis && call.costBasis !== 'calculated' ? { basis: call.costBasis } : {}), parts: partsOf(call), startedBy,
        tokens: { input: u.inputTokens, output: u.outputTokens, cacheRead: u.cacheReadInputTokens, cacheWrite: u.cacheCreationInputTokens },
        cachedPct: cachedPct === null ? null : Math.round(cachedPct * 10) / 10, toolCalls: toolUses.length,
      }
      steps.push(modelStep)
      callOf.set(modelStep, call)
      end = Math.max(end, lastTs)
      toolUses.forEach((tu, j) => {
        const res = r.results.get(tu.id)
        const helper = helperByTool.get(tu.id)
        if (helper) seen.push(helper)
        const doneTs = (tu.name === 'Agent' || tu.name === 'Task' ? r.handBacks.get(tu.id)?.ts : undefined) ?? res?.ts ?? tu.ts
        const detail = tu.detail ?? null
        if (detail && helper) detail.helper = publicHelper(helper)
        const step: WhyStep = {
          kind: 'tool', start: tu.ts - start, end: doneTs - start, name: tu.name, label: tu.label ??= redactField(toolLabel(tu.name, tu.input)),
          isError: res?.isError === true, ...(res?.isError ? { error: res.error ??= errorCause(res.text) } : {}), ...(helper ? { helperCost: helper.cost } : {}), detail,
          parent: -1, ...(toolUses.length > 1 ? { parallel: { index: j + 1, of: toolUses.length } } : {}), resultChars: res?.chars ?? 0,
        }
        if (res) stepResult.set(step, res)
        parentOf.set(step, modelStep)
        steps.push(step)
        end = Math.max(end, doneTs)
      })
    }
    steps.sort((a, b) => a.start - b.start)
    const answer = steps.filter((s): s is Extract<WhyStep, { kind: 'model' }> => s.kind === 'model').at(-1)
    if (answer) answer.answer = true
    for (const s of steps) if (s.kind === 'tool') s.parent = steps.indexOf(parentOf.get(s)!)
    return { steps, seen, end }
  }
  return { stepsOf, allCalls, callOf, stepResult }
}

const startOf = (t: Read['turns'][number]) => (Number.isFinite(ms(t.timestamp)) ? ms(t.timestamp) : ms(t.assistantCalls[0]?.timestamp))

function layOut(read: Read, helpers: HelperRun[]): Laid {
  const steps = stepper(helpers)
  const { stepsOf, allCalls } = steps
  const turnRuns: HelperRun[][] = []
  const turns: WhyTurn[] = read.turns.map((pt, ti) => {
    const start = startOf(pt)
    const { steps, seen, end } = stepsOf(read, pt.assistantCalls, start, ti + 1)
    turnRuns.push(seen)
    const nextStart = Number.isFinite(ms(read.turns[ti + 1]?.timestamp)) ? ms(read.turns[ti + 1]!.timestamp) : Infinity
    const wall = Math.max(0, ...read.durations.filter(d => d.ts >= start && d.ts < nextStart).map(d => d.ms))
    const { parts, tokens } = sumParts(pt.assistantCalls)
    return {
      i: ti + 1, ts: new Date(start).toISOString(), prompt: promptOf(pt.userMessage, read.systemTs.has(pt.timestamp)), cost: costOf(pt.assistantCalls), parts, tokens,
      calls: pt.assistantCalls.length, models: [...new Set(pt.assistantCalls.map(c => getShortModelName(c.model)))],
      helperCost: 0, helpers: [], wallMs: wall || end - start, steps,
      compactions: read.compactions.filter(c => c >= start && c < nextStart).map(c => new Date(c).toISOString()),
    }
  })
  allCalls.sort((a, b) => a.ts - b.ts)

  // Nested helpers go to the prompt whose helper transcript holds the launch call.
  const turnOfHelper = new Map<string, number>()
  turnRuns.forEach((hs, ti) => hs.forEach(h => turnOfHelper.set(h.id, ti + 1)))
  for (let changed = true; changed;) {
    changed = false
    for (const h of helpers) {
      if (turnOfHelper.has(h.id)) continue
      const parent = helpers.find(p => h.toolUseId && p.spawnIds.includes(h.toolUseId) && turnOfHelper.has(p.id))
      if (!parent) continue
      h.nested = true
      turnOfHelper.set(h.id, turnOfHelper.get(parent.id)!)
      changed = true
    }
  }
  for (const h of helpers) {
    if (turnOfHelper.has(h.id)) continue
    const t = [...turns].reverse().find(x => Date.parse(x.ts) <= h.startTs) ?? turns[0]
    if (!t) continue
    h.loose = true
    turnOfHelper.set(h.id, t.i)
  }
  for (const h of helpers) {
    const hs = turnRuns[(turnOfHelper.get(h.id) ?? 0) - 1]
    if (hs && !hs.includes(h)) hs.push(h)
  }
  for (const t of turns) t.helperCost = turnRuns[t.i - 1]!.reduce((s, h) => s + h.cost, 0)
  return { turns, turnRuns, turnOfHelper, ...steps }
}

/// A helper as the prompt shows it, with its steps. `helpers` are at least all of that prompt.
function agents(read: Read, helpers: HelperRun[], { stepsOf, callOf }: Pick<Laid, 'stepsOf' | 'callOf'>): (h: HelperRun, t: WhyTurn) => WhyAgent {
  const spawns = new Map<string, { r: Read; tu: ToolUse; owner: HelperRun | null }>()
  for (const [r, owner] of [[read, null] as const, ...helpers.map(h => [h.read, h] as const)]) {
    for (const m of r.msgs.values()) for (const tu of m.toolUses) if (tu.name === 'Agent' || tu.name === 'Task') spawns.set(tu.id, { r, tu, owner })
  }
  const runs = new Map(helpers.map(h => {
    const base = spawns.get(h.toolUseId)?.tu.ts ?? h.startTs
    return [h, { base, steps: stepsOf(h.read, h.callList, base, 0).steps }]
  }))
  const iso = (n: number) => (Number.isFinite(n) ? new Date(n).toISOString() : null)
  return (h, t) => {
    const spawn = spawns.get(h.toolUseId)
    const res = spawn?.r.results.get(h.toolUseId)
    const input = spawn?.tu.input ?? {}
    const background = res?.tur['isAsync'] === true || res?.tur['status'] === 'async_launched' || String(input['run_in_background']) === 'true'
    const back = spawn?.r.handBacks.get(h.toolUseId)
      ?? (!background && res ? { ts: res.ts, deliveredTs: res.ts, status: res.isError ? 'failed' : 'completed', chars: res.chars } : undefined)
    const { base, steps } = runs.get(h)!
    const models = steps.filter((s): s is Extract<WhyStep, { kind: 'model' }> => s.kind === 'model')
    const owner = spawn?.owner ? runs.get(spawn.owner)! : spawn ? { base: Date.parse(t.ts), steps: t.steps } : null
    const ownerModels = owner?.steps.filter((s): s is Extract<WhyStep, { kind: 'model' }> => s.kind === 'model') ?? []
    const readAt = back ? back.deliveredTs ?? back.ts : Infinity
    const k = ownerModels.findIndex(s => owner!.base + s.start >= readAt)
    const reportTokensEst = estimateTokensFromChars(back?.chars ?? 0)
    const reader = k >= 0 ? callOf.get(ownerModels[k]!) : undefined
    const lastSeen = Math.max(models.length ? base + models.at(-1)!.end : 0, h.read.inputs.at(-1)?.ts ?? 0)
    const state = back ? (/killed|stopped/.test(back.status) ? 'stopped' : 'done') : Date.now() - lastSeen < STILL_RUNNING_MS ? 'running' : 'stopped'
    const { parts, tokens } = sumParts(h.callList)
    return {
      ...publicHelper(h),
      agentType: h.agentType || str(input['subagent_type']),
      parentId: spawn?.owner?.id ?? null, model: h.models[0] ?? '', background, state,
      task: redact(cutAt(str(input['prompt']).split('\n').find(l => l.trim())?.trim() ?? '', 200)),
      delegatedAt: spawn ? iso(spawn.tu.ts) : null, firstCallAt: models[0] ? iso(base + models[0].start) : null, lastCallAt: models.length ? iso(base + models.at(-1)!.end) : null,
      handedBackAt: back ? iso(back.ts) : null, handedBackIn: k >= 0 ? k + 1 : null,
      taskTokensEst: estimateTokensFromChars(str(input['prompt']).length), reportTokensEst,
      handBackCost: reader ? Math.min(reader.costUSD, priceFor(reader, 0, 0, reportTokensEst, 0)) : 0,
      cacheSaving: cacheSavingOf(h.callList),
      requests: h.calls, toolCalls: steps.filter(s => s.kind === 'tool').length, parts, tokens, steps,
    }
  }
}

export function costByModel(calls: Array<Pick<ParsedApiCall, 'model' | 'costUSD'>>): WhyAlt[] {
  const byModel = new Map<string, number>()
  for (const c of calls) byModel.set(getShortModelName(c.model), (byModel.get(getShortModelName(c.model)) ?? 0) + c.costUSD)
  return [...byModel].map(([model, cost]) => ({ model, cost })).sort((a, b) => b.cost - a.cost)
}

/// The figures of the whole session and its findings.
function conclude(filePath: string, read: Read, helpers: HelperRun[], background: ParsedApiCall[], laid: Laid): Omit<SessionWhy, 'detailsOmitted' | 'prWork'> {
  const { turns } = laid
  const billed = [...read.calls, ...background]
  const total = costOf(billed)
  const backgroundCost = costOf(background)
  const helperCost = helpers.reduce((s, h) => s + h.cost, 0)
  const med = median(turns.map(t => t.cost))
  const findings = buildFindings({ read, ...laid, helpers, total, helperCost, median: med })

  const { parts, tokens } = sumParts(billed)
  return {
    sessionId: basename(filePath, '.jsonl'),
    title: redact(read.title),
    project: read.cwd,
    startedAt: turns[0]?.ts ?? '',
    endedAt: read.calls.at(-1)?.timestamp ?? '',
    cost: total,
    ...(backgroundCost > 0 ? { backgroundCost } : {}),
    calls: read.calls.length,
    parts,
    tokens,
    models: costByModel(billed),
    helperCost,
    helperCount: helpers.length,
    median: med,
    turns,
    findings,
    rules: WHY_RULES,
  }
}

// ── a page that opens at once ───────────────────────────────────────────

/// A session that was read, without the text: what a prompt needs to be laid out again, and where its lines stand.
export type OpenSession = {
  file: string; read: Read; opens: PrOpen[]; turns: WhyTurn[]
  helpers: Array<Array<Pick<HelperRun, 'id' | 'file' | 'nested' | 'loose'>>>
}

/// Everything but the steps. `prWork` is left out when to find it takes long.
export async function openSession(file: string, stored: StoredSide): Promise<{ open: OpenSession; page: SessionPage }> {
  const read = readTranscript(file, true)
  const budget: DetailBudget = { left: 0, omitted: false }
  let allStored = true
  const helpers = (await helperFiles(file)).map(path => {
    const known = stored.helper(path)
    allStored &&= known !== undefined
    return known ? storedHelper(path, read.spawnLinks, known) : readHelper(path, read.spawnLinks, budget)
  })
  // Of the text of a step a finding names what a failed command was for.
  for (const m of read.msgs.values()) for (const tu of m.toolUses) if (tu.name === 'Bash' && read.results.get(tu.id)?.isError) tu.detail = { description: redactField(str(tu.input['description'])) }
  const byFile = new Map(helpers.map(h => [h.file, h]))
  const background = !read.totalsUpTo ? [] : (allStored ? stored.background(read.totalsUpTo) : undefined) ?? await read.readBackground({ get: path => byFile.get(path)?.callList })
  const laid = layOut(read, helpers)
  const figures = conclude(file, read, helpers, background, laid)
  const opens = prOpens(read)
  slim(read)
  for (const m of read.msgs.values()) for (const tu of m.toolUses) tu.detail = undefined
  const turns = laid.turns.map(t => ({ ...t, steps: [], later: true as const }))
  const open: OpenSession = { file, read, opens, turns, helpers: laid.turnRuns.map(runs => runs.map(({ id, file, nested, loose }) => ({ id, file, nested, loose }))) }
  const quick = helpers.reduce((n, h) => n + h.calls, 0) <= QUICK_CALLS
  return { open, page: { ...figures, turns, detailsOmitted: false, ...(quick ? { prWork: buildPrWork(opens, read.calls, helpers) } : {}) } }
}

const QUICK_CALLS = 20_000

export async function openPrWork({ file, read, opens }: OpenSession, stored: StoredSide): Promise<WhyPrWork> {
  const budget: DetailBudget = { left: 0, omitted: false }
  return buildPrWork(opens, read.calls, (await helperFiles(file)).map(path => {
    const known = stored.helper(path)
    return known ? storedHelper(path, read.spawnLinks, known) : readHelper(path, read.spawnLinks, budget)
  }))
}

/// One prompt with its steps and helpers. Only its own lines and the logs of its helpers are read.
export function openPrompt({ file, read, turns, helpers }: OpenSession, n: number, stored: StoredSide): WhyTurn | undefined {
  const prompt = read.turns[n - 1]
  if (!prompt) return undefined
  const budget: DetailBudget = { left: DETAIL_BUDGET_CHARS, omitted: false }
  const own = prompt.assistantCalls.flatMap(call => toolUsesOf(read, call))
  const full = readPlaces(file, own.flatMap(tu => [tu.at, read.results.get(tu.id)?.at]))
  decideDetails(full, prompt.assistantCalls, budget)
  const details = new Map([...full.msgs.values()].flatMap(m => m.toolUses).map(tu => [tu.id, tu.detail]))
  const runs = helpers[n - 1]!.map(h => Object.assign(readHelper(h.file, read.spawnLinks, budget, stored.helper(h.file)), { nested: h.nested, loose: h.loose }))
  const steps = stepper(runs)
  for (const tu of own) tu.detail = details.get(tu.id) ?? null
  const { later: _, ...turn } = turns[n - 1]!
  const out: WhyTurn = { ...turn, steps: steps.stepsOf(read, prompt.assistantCalls, startOf(prompt), n).steps }
  for (const tu of own) tu.detail = undefined
  const agentOf = agents(read, runs, steps)
  out.helpers = runs.map(h => agentOf(h, out))
  if (budget.omitted) out.detailsOmitted = true
  return fitWhyJson({ turns: [out] }).turns[0]
}

function readPlaces(file: string, places: Array<LinePlace | undefined>): Read {
  const r = emptyRead()
  const known = new Map(places.flatMap(at => (at ? [[at[0], at] as const] : [])))
  let fd: number
  try { fd = openSync(file, 'r') } catch { return r }
  try {
    for (const at of [...known.values()].sort((a, b) => a[0] - b[0])) {
      const e = entryAt(fd, at)
      if (e) noteEntry(r, e, at)
    }
  } finally { closeSync(fd) }
  return r
}

// ── PR work ─────────────────────────────────────────────────────────────

type PrOpen = { url: string; at: number; head: string | null }
const PR_URL = /https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/(\d+)/

const prCreates = (command: string) => ghPrCommands(command).filter(g => g.verb === 'create')
const createsPr = (command: string) => prCreates(command).length > 0

function prOpens(read: Read): PrOpen[] {
  const out: PrOpen[] = []
  for (const m of read.msgs.values()) for (const tu of m.toolUses) {
    const creates = tu.name === 'Bash' ? prCreates(str(tu.input['command'])) : []
    if (!creates.length) continue
    // A loop prints one URL per PR it opened; the --head is only known for one.
    const urls = (read.results.get(tu.id)?.text ?? '').split('\n').filter(l => !/already exists/i.test(l)).map(l => PR_URL.exec(l)?.[0]).filter((u): u is string => !!u)
    const head = urls.length === 1 && creates.length === 1 ? createHead(creates[0]!.args) ?? null : null
    for (const url of new Set(urls)) out.push({ url, at: tu.ts, head })
  }
  return out
}

// A bare `git push` in a helper pushes the branch it last pushed by name; the
// session itself moves between checkouts too freely to assume that.
function pushEvents(calls: Commands, inherit: boolean): Array<{ ms: number; branches: string[] }> {
  const out: Array<{ ms: number; branches: string[] }> = []
  let upstream: string | undefined
  for (const c of calls) for (const cmd of callCommands(c)) for (const branches of pushes(cmd)) {
    if (inherit && branches.length) upstream = branches.at(-1)
    out.push({ ms: ms(c.timestamp), branches: branches.length ? branches : inherit && upstream ? [upstream] : [] })
  }
  return out
}

function buildPrWork(own: PrOpen[], calls: Commands, helpers: HelperRun[]): WhyPrWork {
  const opens = new Map<string, PrOpen>()
  for (const o of [...own, ...helpers.flatMap(h => h.opens())]) if (!opens.has(o.url) || o.at < opens.get(o.url)!.at) opens.set(o.url, o)
  const all = [...pushEvents(calls, false).map(p => ({ ...p, mentioned: null as number | null })), ...helpers.flatMap(h => pushEvents(h.commands(), true).map(p => ({ ...p, mentioned: h.mentioned })))]
  const opened = [...opens.values()].sort((a, b) => a.at - b.at).map(o => {
    const number = Number(PR_URL.exec(o.url)![1])
    const mine = all.filter(p => p.ms > o.at && ((o.head && p.branches.includes(o.head)) || p.mentioned === number)).map(p => p.ms)
    return { url: o.url, at: new Date(o.at).toISOString(), head: o.head, followUpRounds: o.head || mine.length ? rounds(mine) : null, followUpPushes: mine.length }
  })
  const reviewRuns = helpers.flatMap(h => {
    const cmds = h.commands().flatMap(c => callCommands(c))
    if (cmds.some(c => isCommit(c) || pushes(c).length)) return []
    const read = [...new Set(cmds.flatMap(readPrNumbers))]
    if (!read.length && !(h.mentioned !== null && cmds.some(readsCode))) return []
    return [{ helperId: h.id, description: h.description, models: h.models, cost: h.cost, pr: h.mentioned ?? (read.length === 1 ? read[0]! : null) }]
  })
  return { opened, reviewRuns, reviewCost: reviewRuns.reduce((n, r) => n + r.cost, 0) }
}

export function publicHelper(h: HelperRun | WhyHelper): WhyHelper {
  const { id, description, agentType, models, calls, cost, nested, loose } = h
  return { id, description, agentType, models, calls, cost, nested, loose }
}

export type FindingHelper = Pick<HelperRun, 'id' | 'description' | 'models' | 'calls' | 'callList' | 'nested' | 'loose'>
export type FindingInput = {
  read: Pick<Read, 'turns' | 'compactions' | 'pastes'>
  turns: WhyTurn[]
  helpers: FindingHelper[]
  turnOfHelper: Map<string, number>
  allCalls: Array<{ call: ParsedApiCall; ts: number; turn: number; toolUse: boolean }>
  stepResult: Map<WhyStep, Result>
  total: number
  helperCost: number
  median: number
  /// Only these kinds, for a session whose data cannot support the others.
  kinds?: ReadonlySet<WhyFinding['kind']>
  /// The session's tool reports no cache writes: what it sends first is new input.
  asInput?: boolean
}

export function buildFindings({ read, turns, helpers, turnOfHelper, allCalls, stepResult, total, helperCost, median: med, kinds, asInput }: FindingInput): WhyFinding[] {
  const R = WHY_RULES
  const out: WhyFinding[] = []
  const share = (usd: number) => (total > 0 ? usd / total : 0)
  const turnCalls = (i: number) => read.turns[i - 1]!.assistantCalls

  // Helpers launched by one prompt.
  for (const t of turns) {
    if (t.helperCost <= 0 || t.helperCost < R.helperShare * (total + helperCost)) continue
    const runs = helpers.filter(h => turnOfHelper.get(h.id) === t.i)
    const calls = runs.flatMap(h => h.callList)
    const direct = runs.filter(h => !h.nested && !h.loose)
    const perHelper = runs.map(h => h.calls)
    out.push({
      id: '', kind: 'helpers', turn: t.i, usd: t.helperCost, share: t.helperCost / (total + helperCost),
      direct: direct.length, nested: runs.filter(h => h.nested).length, loose: runs.filter(h => h.loose).length,
      models: [...new Set(runs.flatMap(h => h.models))], descriptions: direct.map(h => h.description).filter(Boolean),
      ...sumParts(calls), calls: calls.length, minCalls: Math.min(...perHelper), maxCalls: Math.max(...perHelper), alt: repriced(calls),
    })
  }

  // Costly prompts.
  const priced = turns.filter(t => t.cost > 0)
  const top = [...priced].sort((a, b) => b.cost - a.cost)[0]
  const hot = new Set<number>()
  for (const t of priced) {
    const s = share(t.cost)
    if (!((t === top && s >= R.hotspotTopShare) || (t.cost >= R.hotspotMedianX * med && s >= R.hotspotMinShare))) continue
    hot.add(t.i)
    const calls = turnCalls(t.i)
    out.push({
      id: '', kind: 'hotspot', turn: t.i, usd: t.cost, share: s, calls: calls.length, toolCalls: allCalls.filter(c => c.turn === t.i && c.toolUse).length,
      models: t.models, median: med, parts: t.parts, tokens: t.tokens, alt: repriced(calls),
    })
  }

  // A top-tier model mostly running tools, in a prompt not already flagged as costly.
  for (const t of priced) {
    if (hot.has(t.i) || share(t.cost) < R.hotspotMinShare) continue
    const calls = turnCalls(t.i)
    const models = new Set(calls.map(c => c.model))
    const model = [...models][0]!
    if (models.size !== 1 || !/fable|opus|mythos/i.test(model) || calls.length < R.coordinationMinCalls) continue
    const toolCalls = allCalls.filter(c => c.turn === t.i && c.toolUse).length
    if (toolCalls / calls.length < R.coordinationToolShare) continue
    out.push({ id: '', kind: 'coordination', turn: t.i, usd: t.cost, share: share(t.cost), calls: calls.length, toolCalls, model: getShortModelName(model), parts: t.parts, alt: repriced(calls) })
  }

  // Re-reading the context dominates the session.
  const cacheRead = turns.reduce((s, t) => s + t.parts.cacheRead, 0)
  if (allCalls.length >= R.rereadMinCalls && share(cacheRead) >= R.rereadShare) {
    const topRead = [...turns].sort((a, b) => b.parts.cacheRead - a.parts.cacheRead)[0]!
    const tokens = turns.reduce((s, t) => s + t.tokens.cacheRead, 0)
    out.push({ id: '', kind: 'reread', turn: topRead.i, usd: cacheRead, share: share(cacheRead), calls: allCalls.length, avgTokens: tokens / allCalls.length })
  }

  // Failed steps.
  const toolSteps = turns.flatMap(t => t.steps.flatMap((s, k) => (s.kind === 'tool' ? [{ t, s, k, ts: Date.parse(t.ts) + s.start, endTs: Date.parse(t.ts) + s.end }] : [])))
  for (const x of toolSteps) {
    if (!x.s.isError) continue
    const result = stepResult.get(x.s)
    const userStopped = result?.userStopped || USER_STOP.test(result?.text ?? '')
    // Only within the same prompt: a later prompt is new work, not recovery.
    const nextOk = userStopped ? undefined : toolSteps.find(y => y.t === x.t && y.s.name === 'Bash' && !y.s.isError && y.ts > x.endTs)
    const after = nextOk ? allCalls.filter(c => c.turn === x.t.i && c.ts >= x.endTs && c.ts <= nextOk.ts) : null
    const usd = after ? after.reduce((s, c) => s + c.call.costUSD, 0) : null
    out.push({
      id: '', kind: 'failed', turn: x.t.i, step: x.k, usd, share: usd === null ? null : share(usd), tool: x.s.name, label: x.s.label,
      description: x.s.detail?.description ?? '', error: x.s.error ?? { exitCode: null, cause: null, location: null, secondary: [] }, userStopped, afterCalls: after ? after.length : null,
    })
  }

  // Estimate: a large result or paste carried by later calls, until the next compaction.
  const carry = (chars: number, ts: number) => {
    const tokens = estimateTokensFromChars(chars)
    const stop = read.compactions.find(c => c > ts) ?? Infinity
    const later = allCalls.filter(c => c.ts >= ts && c.ts < stop)
    if (later.length === 0) return null
    const first = later[0]!.call
    const writeUsd = asInput ? priceFor(first, tokens, 0, 0, 0) : priceFor(first, 0, 0, tokens, 0, 0, (first.cacheCreationOneHourTokens ?? 0) > 0 ? tokens : 0)
    const readUsd = later.slice(1).reduce((s, c) => s + priceFor(c.call, 0, 0, 0, tokens), 0)
    return { tokens, calls: later.length, writeUsd, readUsd, ...(asInput ? { asInput: true as const } : {}) }
  }
  for (const x of toolSteps) {
    const res = stepResult.get(x.s)
    if (!res || res.dropped || estimateTokensFromChars(res.chars) < R.carryTokens) continue
    const c = carry(res.chars, res.ts)
    if (!c) continue
    out.push({ id: '', kind: 'carry', estimate: true, turn: x.t.i, step: x.k, usd: c.writeUsd + c.readUsd, share: share(c.writeUsd + c.readUsd), source: 'tool', tool: x.s.name, label: x.s.label, chars: res.chars, ...c })
  }
  for (const [ts, chars] of read.pastes) {
    if (estimateTokensFromChars(chars) < R.carryTokens) continue
    const c = carry(chars, ts)
    const t = [...turns].reverse().find(x => Date.parse(x.ts) <= ts)
    if (!c || !t) continue
    out.push({ id: '', kind: 'carry', estimate: true, turn: t.i, usd: c.writeUsd + c.readUsd, share: share(c.writeUsd + c.readUsd), source: 'paste', tool: '', label: '', chars, ...c })
  }

  // Estimate: the prefix the first call already carried.
  const first = allCalls[0]?.call
  if (first) {
    const tokens = first.usage.inputTokens + first.usage.cacheReadInputTokens + first.usage.cacheCreationInputTokens
    if (tokens >= R.prefixTokens) {
      const later = allCalls.slice(1)
      // Uncached input is never re-read from the cache, so the re-read size is the cached part.
      const cached = first.usage.cacheReadInputTokens + first.usage.cacheCreationInputTokens
      const readers = later.filter(c => c.call.usage.cacheReadInputTokens >= cached)
      const writeUsd = partsOf(first).cacheWrite
      const readUsd = readers.reduce((s, c) => s + priceFor(c.call, 0, 0, 0, cached), 0)
      out.push({ id: '', kind: 'prefix', estimate: true, turn: 1, usd: writeUsd + readUsd, share: share(writeUsd + readUsd), tokens, cached, uncached: first.usage.cacheCreationInputTokens, writeUsd, readUsd, laterCalls: later.length, readCalls: readers.length })
    }
  }

  // Time only: idle gaps and single long model calls.
  const ran = new Set(turnOfHelper.values())
  for (const t of turns) {
    let cursor = 0
    t.steps.forEach((s, k) => {
      const endedBy = s.kind !== 'model' ? 'tool' : s.startedBy === 'message' && ran.has(t.i) ? 'helper' : s.startedBy
      if (s.start - cursor >= R.idleMs) out.push({ id: '', kind: 'idle', turn: t.i, step: k, usd: null, share: null, timeMs: s.start - cursor, endedBy })
      if (s.kind === 'model' && s.end - s.start >= R.slowCallMs) out.push({ id: '', kind: 'slowCall', turn: t.i, step: k, usd: null, share: null, timeMs: s.end - s.start, model: s.model, outputTokens: s.tokens.output })
      cursor = Math.max(cursor, s.end)
    })
  }

  const kept = kinds ? out.filter(f => kinds.has(f.kind)) : out
  const rank = (f: WhyFinding) => (f.kind === 'failed' && !f.userStopped ? 0 : f.kind === 'idle' || f.kind === 'slowCall' || (f.kind === 'failed' && f.userStopped) ? 2 : 1)
  const time = (f: WhyFinding) => ('timeMs' in f ? f.timeMs : 0)
  kept.sort((a, b) => (b.usd ?? 0) - (a.usd ?? 0) || rank(a) - rank(b) || time(b) - time(a))
  kept.forEach((f, i) => { f.id = `f${i + 1}` })
  return kept
}

// ── text output (`codeburn sessions --id <id> --why`) ───────────────────

const usd = (n: number) => `$${n.toFixed(2)}`
const pct = (p: number) => (p > 0 && p < 0.01 ? '<1%' : `${Math.round(p * 100)}%`)
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
export function formatWhyTokens(n: number): string {
  if (n < 1000) return String(Math.round(n))
  const t = (v: number) => { const s = v.toFixed(1); return s.endsWith('.0') ? s.slice(0, -2) : s }
  return n < 1e6 ? `${t(n / 1e3)}K` : `${t(n / 1e6)}M`
}
export function formatWhyDuration(d: number): string {
  const s = Math.round(d / 1000)
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`
  return `${Math.floor(s / 3600)}h ${Math.floor(s / 60) % 60}m`
}

// "Label chunk 0", …, "Label chunk 9" -> "Label chunk 0–9"
export function describeHelpers(descs: string[]): string {
  const m = descs.map(d => /^(.*?)(\d+)$/.exec(d))
  if (descs.length > 1 && m.every(x => x && x[1] === m[0]![1])) {
    const nums = m.map(x => Number(x![2])).sort((a, b) => a - b)
    if (nums.every((n, i) => i === 0 || n === nums[i - 1]! + 1)) return `'${m[0]![1]}${nums[0]}–${nums.at(-1)}'`
  }
  const uniq = [...new Set(descs)]
  return uniq.slice(0, 2).map(d => `'${d}'`).join(', ') + (uniq.length > 2 ? ` and ${uniq.length - 2} more` : '')
}

function partsText(p: WhyParts, t: WhyTokens, calls: number): string {
  const items = [
    { v: p.output, s: `output ${usd(p.output)} (${formatWhyTokens(t.output)} tokens)` },
    { v: p.cacheRead, s: `re-reading context ${usd(p.cacheRead)} (${formatWhyTokens(t.cacheRead)} tokens over ${plural(calls, 'call')})` },
    { v: p.cacheWrite, s: `cache writes ${usd(p.cacheWrite)} (${formatWhyTokens(t.cacheWrite)} tokens)` },
    { v: p.input, s: `uncached input ${usd(p.input)} (${formatWhyTokens(t.input)} tokens)` },
    { v: p.webSearch, s: `web search ${usd(p.webSearch)}` },
  ].filter(i => i.v >= 0.005).sort((a, b) => b.v - a.v).map(i => i.s).join(', ')
  return items ? items.charAt(0).toUpperCase() + items.slice(1) + '.' : ''
}

// The saving is the difference of the two figures as printed, so they add up.
const cents = (n: number) => Number(n.toFixed(2))
const altText = (alt: WhyAlt | null, cost: number, what: string) =>
  alt ? `If ${alt.model} can do ${what}, the same tokens cost ${usd(alt.cost)} (−${usd(cents(cost) - cents(alt.cost))}).` : null

const ENDED_BY = { prompt: 'your prompt', tool: 'a tool result', message: 'a message sent to the agent', helper: 'a helper reporting back' }

export function findingText(f: WhyFinding, why: SessionWhy): { title: string; lines: string[] } {
  const turnCalls = (i?: number) => why.turns[(i ?? 1) - 1]?.calls ?? 0
  switch (f.kind) {
    case 'helpers': {
      const head = f.direct > 0
        ? `Prompt ${f.turn} launched ${f.direct} ${f.models.join('/')} ${f.direct === 1 ? 'helper' : 'helpers'}${f.descriptions.length ? ` (${describeHelpers(f.descriptions)})` : ''}`
        : `${plural(f.loose, 'helper')} started during prompt ${f.turn}`
      const more = (f.nested ? `; they launched ${f.nested} more` : '') + (f.direct > 0 && f.loose ? `; ${f.loose} more started during this prompt` : '')
      return {
        title: `${head}${more}: ${usd(f.usd ?? 0)} in total`,
        lines: [partsText(f.parts, f.tokens, f.calls),
          `They made ${f.minCalls === f.maxCalls ? plural(f.minCalls, 'call') : `${f.minCalls}–${f.maxCalls} calls`} each and re-read an average of ${formatWhyTokens(f.tokens.cacheRead / Math.max(1, f.calls))} tokens per call.`,
          altText(f.alt, f.usd ?? 0, 'these tasks')].filter((l): l is string => !!l),
      }
    }
    case 'hotspot': {
      const mult = f.median > 0 ? (f.usd ?? 0) / f.median : 0
      return {
        title: mult >= 2
          ? `Prompt ${f.turn}: ${f.calls} ${f.models.join('/')} ${f.calls === 1 ? 'call' : 'calls'}, ${usd(f.usd ?? 0)}, ${Math.round(mult)}× the session's median prompt (${usd(f.median)})`
          : `Prompt ${f.turn}: ${f.calls} ${f.models.join('/')} ${f.calls === 1 ? 'call' : 'calls'}, ${usd(f.usd ?? 0)}, ${pct(f.share ?? 0)} of the session`,
        lines: [partsText(f.parts, f.tokens, f.calls), f.toolCalls ? (f.calls === 1 ? 'The one call ran tools.' : `${f.toolCalls} of the ${f.calls} calls ran tools.`) : '', altText(f.alt, f.usd ?? 0, 'this prompt')].filter((l): l is string => !!l),
      }
    }
    case 'coordination':
      return {
        title: `Prompt ${f.turn}: ${f.toolCalls} of ${f.calls} ${f.model} calls ran tools, ${usd(f.usd ?? 0)}`,
        lines: [partsText(f.parts, why.turns[(f.turn ?? 1) - 1]!.tokens, turnCalls(f.turn)), altText(f.alt, f.usd ?? 0, 'these steps')].filter((l): l is string => !!l),
      }
    case 'reread':
      return {
        title: `Re-reading the context: ${usd(f.usd ?? 0)}, ${pct(f.share ?? 0)} of the session`,
        lines: [`${f.calls} calls re-read an average of ${formatWhyTokens(f.avgTokens)} tokens of context each.`,
          'The context grows through a session; /compact or a fresh session for a new task shrinks what every call re-reads.'],
      }
    case 'failed': {
      if (f.userStopped) return { title: `${f.tool} was stopped by you`, lines: [] }
      const what = f.tool === 'Bash' ? `Command “${(f.description || f.label).slice(0, 80)}”` : `${f.tool}${f.label ? ` (${f.label})` : ''}`
      return {
        title: `${what} failed${f.error.exitCode !== null ? ` with exit code ${f.error.exitCode}` : ''}`,
        lines: [
          f.error.cause ? `Ended with: ${f.error.cause}${f.error.location ? ` (${f.error.location})` : ''}` : 'The tool returned an error.',
          f.error.secondary.length ? `Also in the output: ${f.error.secondary.slice(-2).join('; ')}` : '',
          f.afterCalls !== null ? `After it: ${plural(f.afterCalls, 'model call')} (${usd(f.usd ?? 0)}) up to the next Bash command that succeeded.` : '',
        ].filter(Boolean),
      }
    }
    case 'carry':
      return {
        title: f.source === 'paste'
          ? `Estimate: a pasted block of ${f.chars.toLocaleString('en-US')} characters (≈${formatWhyTokens(f.tokens)} tokens) stayed in context for ${plural(f.calls, 'call')}`
          : `Estimate: one ${f.tool} result of ${f.chars.toLocaleString('en-US')} characters (≈${formatWhyTokens(f.tokens)} tokens) stayed in context for ${plural(f.calls, 'call')}`,
        lines: [`${f.label ? `“${f.label}”. ` : ''}${f.asInput ? 'Sent once as new input' : 'One cache write'} (${usd(f.writeUsd)}) plus a cache read on each of the ${plural(f.calls - 1, 'call')} after it (${usd(f.readUsd)}): about ${usd(f.usd ?? 0)}.`,
          'Everything in context is re-read by every later call; a narrower read or a capped output keeps it smaller.'],
      }
    case 'prefix':
      return {
        title: `Estimate: the first call already carried ${formatWhyTokens(f.tokens)} tokens`,
        lines: [`Writing the ${formatWhyTokens(f.uncached)} uncached part to the cache cost ${usd(f.writeUsd)} (measured). ${f.readCalls} of the ${plural(f.laterCalls, 'later call')} read at least ${formatWhyTokens(f.cached)} cached tokens; re-reading that much on each of them is about ${usd(f.readUsd)}.`,
          'Fewer MCP tools, a shorter CLAUDE.md or smaller memory files shrink this prefix for every call.'],
      }
    case 'idle':
      return { title: `Prompt ${f.turn}: ${formatWhyDuration(f.timeMs)} ${f.endedBy === 'helper' ? 'waiting on helpers' : 'with nothing running'}`, lines: [`The gap ended with ${ENDED_BY[f.endedBy]}.`] }
    case 'slowCall':
      return { title: `Prompt ${f.turn}: one ${f.model} call took ${formatWhyDuration(f.timeMs)}`, lines: [`Measured from the input that started it to its last streamed block; it produced ${formatWhyTokens(f.outputTokens)} output tokens.`] }
  }
}

export function verdictText(why: SessionWhy): string {
  const top = why.findings.find(f => (f.usd ?? 0) > 0)
  const failed = why.findings.filter(f => f.kind === 'failed' && !f.userStopped).length
  const tail = failed ? ` ${failed === 1 ? 'One step' : `${failed} steps`} failed along the way.` : ''
  if (!top) return 'Nothing stood out: no prompt far above the rest and no helper fan-out.' + tail
  const amount = usd(top.usd ?? 0)
  if (top.kind === 'helpers') return `Helpers launched by prompt ${top.turn} cost ${amount}, ${pct(top.share ?? 0)} of this session and its helpers.` + tail
  if (top.kind === 'hotspot') return `Prompt ${top.turn} alone cost ${amount}, ${pct(top.share ?? 0)} of the session.` + tail
  if (top.kind === 'reread') return `Re-reading the growing context cost ${amount}, ${pct(top.share ?? 0)} of the session.` + tail
  return `${findingText(top, why).title}.` + tail
}

const RULE_TEXT = (r: typeof WHY_RULES) => [
  `Costly prompt: the costliest prompt when it is ≥${r.hotspotTopShare * 100}% of the session, or any prompt ≥${r.hotspotMedianX}× the median prompt and ≥${r.hotspotMinShare * 100}% of the session.`,
  `Helpers: runs launched by one prompt (and the helpers they launched) costing ≥${r.helperShare * 100}% of the session plus its helpers. Each helper is priced like its own row in the Sessions list.`,
  `Tool-heavy prompt: a prompt on a top-tier model where ≥${r.coordinationToolShare * 100}% of ≥${r.coordinationMinCalls} calls ran tools.`,
  `Re-reading: cache reads ≥${r.rereadShare * 100}% of the session over ≥${r.rereadMinCalls} calls.`,
  'Cost parts: uncached input, output, cache reads, cache writes and web search priced separately with CodeBurn\'s pricing (1-hour cache writes at their own rate); they add up to the total.',
  'Repricing: the same calls with the same tokens at the rates of one tier down (Fable → Opus 5.5, any Opus including 4.x → Sonnet 5, Sonnet → Haiku 4.5), shown only when cheaper. It does not predict how many tokens that model would use.',
  'Failed step: the exit code and the line that ended the run (the exception of the last traceback, otherwise the last error line, otherwise the last non-empty line). After it: model calls up to the next Bash command that succeeded in the same prompt.',
  `Estimate, carried result: a tool result or paste ≥${r.carryTokens / 1000}K tokens (characters ÷ 4): one cache write on the next call plus a cache read on each later call, up to the next compaction.`,
  `Estimate, starting context: the first call's prompt when ≥${r.prefixTokens / 1000}K tokens: its measured cache write plus a cache read of its cached part on each later call that read at least that many cached tokens.`,
  `Time only: ≥${r.idleMs / 1000}s inside a prompt with nothing running, or one model call ≥${r.slowCallMs / 1000}s.`,
]

export function renderSessionWhyText(why: SessionWhy): string {
  const out: string[] = []
  const day = (iso: string) => { const d = new Date(iso); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` }
  const clock = (iso: string) => new Date(iso).toTimeString().slice(0, 5)
  out.push(why.title || why.sessionId)
  out.push(`${why.project ? basename(cleanSessionProjectLabel(why.project)) + ' · ' : ''}${why.sessionId.slice(0, 8)} · ${day(why.startedAt)} ${clock(why.startedAt)}–${day(why.endedAt) === day(why.startedAt) ? '' : day(why.endedAt) + ' '}${clock(why.endedAt)}`)
  out.push('')
  out.push(`${usd(why.cost)} this session${why.helperCount ? `  +${usd(why.helperCost)} in ${plural(why.helperCount, 'helper')}` : ''}  ·  ${plural(why.turns.length, 'prompt')} · ${plural(why.calls, 'call')} · ${formatWhyDuration(Date.parse(why.endedAt) - Date.parse(why.startedAt))}`)
  if (why.goal) out.push(`Goal (${why.goal.status}, ${formatWhyDuration(why.goal.activeMs)} active${why.goal.continuations ? `, continued ${why.goal.continuations === 1 ? 'once' : `${why.goal.continuations} times`}` : ''}): ${why.goal.objective.replace(/\s+/g, ' ').slice(0, 200)}`)
  out.push(verdictText(why))
  if (why.context) {
    const { used, window, parts } = why.context
    out.push('')
    out.push(`Context at the last call: ${formatWhyTokens(used)} tokens${window ? ` of ${formatWhyTokens(window)} (${pct(used / window)})` : ''}`)
    for (const p of parts) out.push(`  ${formatWhyTokens(p.tokens).padStart(9)}  ${pct(p.tokens / used).padStart(4)}  ${p.label}`)
  }
  out.push('')
  out.push(why.findings.length ? 'Worth a look, ranked by cost' : 'Nothing flagged.')
  for (const f of why.findings) {
    const { title, lines } = findingText(f, why)
    const figure = f.usd === null ? ('timeMs' in f ? formatWhyDuration(f.timeMs) : '') : `${'estimate' in f ? '≈' : ''}${usd(f.usd)}`
    const of = f.share === null ? '' : `${pct(f.share)} of ${f.kind === 'helpers' ? 'session + helpers' : 'session'}`
    out.push(`  ${figure.padStart(9)}  ${of.padEnd(26)}  ${title}`)
    for (const l of lines) out.push(`${' '.repeat(41)}${l}`)
  }
  out.push('')
  out.push('Spend by prompt')
  out.push(`  ${'#'.padStart(3)}  ${'time'.padEnd(5)}  ${'cost'.padStart(8)}  ${'helpers'.padStart(8)}  ${'wall'.padStart(7)}  prompt`)
  for (const t of why.turns) {
    out.push(`  ${String(t.i).padStart(3)}  ${clock(t.ts)}  ${usd(t.cost).padStart(8)}  ${(t.helperCost ? usd(t.helperCost) : '').padStart(8)}  ${formatWhyDuration(t.wallMs).padStart(7)}  ${t.prompt.kind === 'system' ? '[system] ' : ''}${t.mode ? `[${t.mode} mode] ` : ''}${t.attempts ? `[run ${t.attempts} times] ` : ''}${t.prompt.text.slice(0, 80)}`)
  }
  if (why.backgroundCost) out.push(`  ${usd(why.backgroundCost).padStart(20)}${' '.repeat(21)}Background calls (billed by Claude Code, not in the transcript)`)
  out.push('')
  out.push('How we flag (≈ marks an estimate)')
  for (const r of RULE_TEXT(why.rules)) out.push(`  - ${r}`)
  out.push('  - Totals use the same parser and pricing as `codeburn sessions`, over every call in this transcript.')
  if (why.backgroundCost) out.push('  - Background calls: what Claude Code\'s own saved total for this session holds beyond its transcripts, such as auto mode checks, web search helpers and prompt suggestions.')
  out.push('  - Prompts are the messages sent to the agent (typed or injected); helper hand-backs, notifications and command output count under the prompt they arrived in.')
  return out.join('\n')
}

// The desktop reads this JSON through a 16 MiB pipe. Past the budget, whole step
// lists go, cheapest first, helpers before prompts; totals and findings stay.
const WHY_JSON_BUDGET_BYTES = 12 * 1024 * 1024

export function fitWhyJson<Why extends Pick<SessionWhy, 'turns'>>(why: Why, budget = WHY_JSON_BUDGET_BYTES): Why {
  const byCost = <T extends { cost: number }>(xs: T[]) => [...xs].sort((a, b) => a.cost - b.cost)
  const lists = [...byCost(why.turns.flatMap(t => t.helpers)), ...byCost(why.turns)]
  // Sized one step list at a time: the whole payload as one string can outgrow the heap.
  const sizes = lists.map(x => Buffer.byteLength(JSON.stringify(x.steps)) - 2)
  const kept = lists.map(x => x.steps)
  for (const x of lists) x.steps = []
  let over = Buffer.byteLength(JSON.stringify(why)) + sizes.reduce((s, n) => s + n, 0) - budget
  lists.forEach((x, i) => { x.steps = kept[i]! })
  for (const [i, x] of lists.entries()) {
    if (over <= 0) break
    if (!x.steps.length) continue
    over -= sizes[i]!
    x.truncatedSteps = x.steps.length
    x.steps = []
  }
  return why
}

// Another provider's session, built by the session view that provider offers:
// from its stored data, else as a refresh would serve it, read in memory without
// writing, as a session the list shows may not be stored yet.
async function storedSessionWhy(id: string): Promise<SessionWhy | null> {
  const { getAllProviders } = await import('./providers/index.js')
  const { readSessionsInMemory, readStoredSessions } = await import('./parser.js')
  const { setSqliteReadonlyCopies } = await import('./sqlite.js')
  setSqliteReadonlyCopies(false)
  try {
    const viewers = (await getAllProviders()).filter(provider => provider.sessionView)
    // Every provider's stored sessions first, so a stored session never costs
    // another provider's read of its files.
    for (const read of [readStoredSessions, readSessionsInMemory]) {
      for (const provider of viewers) {
        const sessions = (await read(provider.name)).flatMap(p => p.sessions)
        // A session worked on in two folders is stored once for each.
        for (const session of sessions.filter(s => s.sessionId === id)) {
          const view = await provider.sessionView!(session, sessions)
          if (view) return view
        }
      }
    }
    return null
  } finally {
    setSqliteReadonlyCopies(true)
  }
}

/// `page`: what the desktop app asks one after the other. The database answers it in the resident server. Without
/// one the whole session is read, and `--by-prompt` gets all of it at once.
export async function runSessionWhy(id: string, format: string, page?: PageQuestion): Promise<number> {
  const snapshot = page && currentUsageSnapshot()
  if (snapshot) {
    const answer = await snapshot.page?.(id, page)
    // Nothing printed: the question goes on to a process of its own.
    if (answer !== undefined) process.stdout.write(JSON.stringify(answer) + '\n')
    return 0
  }
  if (page?.stored) {
    process.stdout.write('null\n')
    return 0
  }
  const { findClaudeSession } = await import('./context-tree.js')
  const ref = id ? await findClaudeSession(id) : null
  const why = ref ? await buildSessionWhy(ref.filePath) : id ? await storedSessionWhy(id) : null
  if (!why) {
    process.stderr.write(`codeburn: no session that --why can read matches "${id}".\n`)
    return 1
  }
  const asked = page?.prWork ? why.prWork ?? null : page?.prompt !== undefined ? fitWhyJson({ turns: why.turns.filter(t => t.i === page.prompt) }).turns[0] ?? null : undefined
  process.stdout.write((asked !== undefined ? JSON.stringify(asked) : format === 'json' ? JSON.stringify(fitWhyJson(why)) : renderSessionWhyText(why)) + '\n')
  return 0
}
