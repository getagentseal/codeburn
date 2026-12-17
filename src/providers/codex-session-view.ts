import { isCodexWrapperText } from '../codex-code-mode.js'
import { pricingModelAt } from '../models.js'
import { viewStampsOf } from '../parser.js'
import { redact, redactField, type SessionWhy, type WhyFinding, type WhyStep, type WhyTurn } from '../session-why.js'
import { callBillableOutputTokens } from '../session-output.js'
import { byTime, storedSessionWhy, type StoredHelperRun } from '../stored-session-why.js'
import type { ParsedApiCall, SessionSummary, ToolCall } from '../types.js'

// The Copilot view's findings: stored Codex calls keep no result text,
// cache-write split, error text or step times either.
const FINDINGS = new Set<WhyFinding['kind']>(['hotspot', 'coordination', 'reread', 'helpers', 'idle', 'slowCall'])

const ms = (iso: string) => Date.parse(iso)
const DAY_MS = 86_400_000

// The call as its stored cost was priced: its model at its time, reasoning in output.
const priced = (c: ParsedApiCall): ParsedApiCall => ({
  ...c,
  model: pricingModelAt(c.model, c.timestamp),
  usage: { ...c.usage, outputTokens: callBillableOutputTokens(c) },
})

// A reviewer's response written into this rollout keys by its response id
// alone (codex.ts codexResponseKey).
const REVIEW_KEY = 'codex:response:'

/** A call made by a helper, not by the prompt's own agent: a reviewer's (from
 * its own rollout or written into the parent's), or a helper rollout's. */
function helperOf(c: ParsedApiCall): string | undefined {
  if (c.deduplicationKey.startsWith(REVIEW_KEY)) return 'reviewer'
  return c.helperRun
}

const timeOf = (c: ParsedApiCall) => (Number.isFinite(ms(c.timestamp)) ? ms(c.timestamp) : -Infinity)

// Steps in start order. Codex writes a tool's item while the response that
// asked for it still streams, before the call's usage line, so a model step
// starts no later than its first tool and runs until its usage line. A sort
// that keeps equal starts in place leaves each call's tools after it in their
// order; tool parents and finding steps follow.
function inStartOrder(steps: WhyStep[]): number[] {
  for (const st of steps) {
    if (st.kind !== 'tool' || st.parent < 0) continue
    const model = steps[st.parent]
    if (model?.kind === 'model' && st.start < model.start) model.start = st.start
  }
  const order = steps.map((_, i) => i).sort((a, b) => steps[a]!.start - steps[b]!.start)
  const at = new Array<number>(steps.length)
  order.forEach((from, to) => { at[from] = to })
  const sorted = order.map(i => steps[i]!)
  for (const st of sorted) {
    if (st.kind === 'tool' && st.parent >= 0) st.parent = at[st.parent]!
    if (st.kind === 'model') delete st.answer
  }
  const answer = sorted.filter((st): st is Extract<WhyStep, { kind: 'model' }> => st.kind === 'model').at(-1)
  if (answer) answer.answer = true
  steps.splice(0, steps.length, ...sorted)
  return at
}

// A helper's prompt as the Claude Code view shows one: the first line of the
// message it was started with, masked and cut.
function taskOf(prompts: string[]): string {
  for (const p of prompts) {
    const { text } = typedPrompt(p)
    const line = text.split('\n').find(l => l.trim())?.trim()
    if (line) return line.slice(0, 200)
  }
  return ''
}

// Only the first line of a command names what ran; past this it is cut before
// the shared label code walks it, which strips one setup prefix at a time.
const FIRST_LINE_CHARS = 4000

function boundedCommand(command: string): string {
  const nl = command.indexOf('\n')
  const first = nl === -1 ? command : command.slice(0, nl)
  return first.length <= FIRST_LINE_CHARS ? command : first.slice(0, FIRST_LINE_CHARS) + (nl === -1 ? '' : command.slice(nl))
}

// Codex stores one entry per file a patch names, so a patch of three files is
// one tool and three entries. The view draws one step per tool: each takes the
// next entry of its name, a patch the first of its files, and a run of further
// entries right after it while there are more entries of that name than tools.
function aligned(c: ParsedApiCall): ParsedApiCall {
  const seq = (c.toolSequence ?? []).flat()
  if (!seq.length) return c
  const queues = new Map<string, Array<{ step: ToolCall; at: number }>>()
  seq.forEach((step, at) => {
    const q = queues.get(step.tool)
    if (q) q.push({ step, at })
    else queues.set(step.tool, [{ step, at }])
  })
  const toolsLeft = new Map<string, number>()
  for (const name of c.tools) toolsLeft.set(name, (toolsLeft.get(name) ?? 0) + 1)
  const heads = new Map<string, number>()
  const out = c.tools.map(name => {
    const q = queues.get(name) ?? []
    let head = heads.get(name) ?? 0
    const left = (toolsLeft.get(name) ?? 1) - 1
    toolsLeft.set(name, left)
    const entry = q[head]
    if (!entry) return [{ tool: name }]
    head++
    for (let last = entry.at; head < q.length && q.length - head > left && q[head]!.at === last + 1; head++) last = q[head]!.at
    heads.set(name, head)
    const step = entry.step.command === undefined ? entry.step : { ...entry.step, command: boundedCommand(entry.step.command) }
    return [step]
  })
  return { ...c, toolSequence: out }
}

// The reader cuts a stored prompt at 500 characters (2,000 in the cache): a
// secret cut there is no longer whole for the masks to find, so a prompt at
// that length drops its last word.
const STORED_PROMPT_CUT = 500

// The typed part of a stored prompt. The reader stores none of Codex's wrapper
// blocks, except in a rollout without task ids, where a message is stored as
// read: closed wrapper blocks at its start are dropped, and a message that is
// wrapper text only is no typed prompt.
const LEADING_BLOCK = /^\s*(?:<([A-Za-z][\w-]*)(?=[\s>/])[^>]*>[\s\S]*?<\/\1>|# AGENTS\.md instructions[\s\S]*?<\/INSTRUCTIONS>)/
function typedPrompt(text: string): WhyTurn['prompt'] {
  let rest = text
  for (let block = LEADING_BLOCK.exec(rest); block && isCodexWrapperText(rest); block = LEADING_BLOCK.exec(rest)) rest = rest.slice(block[0].length)
  rest = rest.trim()
  if (!rest || isCodexWrapperText(rest)) return { text: '', kind: rest || text ? 'system' : 'text' }
  if (text.length >= STORED_PROMPT_CUT) rest = rest.replace(/\S+$/, '').trimEnd() + '…'
  return { text: redact(rest), kind: 'text' }
}

export function codexSessionWhy(session: SessionSummary, stored: SessionSummary[] = []): SessionWhy {
  const turnStart = (t: SessionSummary['turns'][number]) =>
    Math.min(...[t.timestamp, ...t.assistantCalls.map(c => c.timestamp)].map(ms).filter(Number.isFinite))
  // A turn made only of helper calls is a helper's task, not a prompt; in a
  // session of helper calls only, every turn is drawn as a prompt.
  const isPrompt = (t: SessionSummary['turns'][number]) => t.assistantCalls.length === 0 || t.assistantCalls.some(c => !helperOf(c))
  const folds = session.turns.some(isPrompt)
  const prompts = folds ? session.turns.filter(isPrompt) : session.turns
  const helperCalls = folds ? (c: ParsedApiCall) => helperOf(c) : () => undefined
  const starts = prompts.map(turnStart)

  // Each helper call goes to its prompt: the turn it sits in, else the last
  // prompt that started by its time. A helper run is placed on the prompt of
  // its first call; reviewer responses form one run per prompt.
  const owner = (c: ParsedApiCall, inTurn: number | null): number => {
    if (inTurn !== null) return inTurn
    const t = ms(c.timestamp)
    let i = 0
    for (let k = 0; k < starts.length; k++) if (starts[k]! <= t) i = k
    return i
  }
  // A reviewer is one helper per prompt, whether its responses come from its
  // own rollout or were written into the parent's. A helper run keeps the
  // stored prompts of the turns its calls sit in, for its task.
  const runs = new Map<string, { turn: number; calls: ParsedApiCall[]; prompts: Array<{ at: number; text: string }>; thread?: string; child?: { title: string; parent: string } }>()
  const promptIndex = new Map(prompts.map((t, i) => [t, i]))
  for (const t of session.turns) {
    const inTurn = promptIndex.get(t) ?? null
    const seen = new Set<string>()
    for (const c of byTime(t.assistantCalls)) {
      const helper = helperCalls(c)
      if (!helper) continue
      const turn = owner(c, inTurn)
      const key = helper === 'reviewer' ? `reviewer:${turn}` : helper
      let run = runs.get(key)
      if (!run) runs.set(key, run = { turn, calls: [], prompts: [] })
      run.calls.push(c)
      if (helper === 'reviewer' && c.helperRun) run.thread ??= c.helperRun
      if (inTurn === null && !seen.has(key)) { seen.add(key); run.prompts.push({ at: turnStart(t), text: t.userMessage }) }
    }
  }
  // A helper with a session id of its own links to the session that started
  // it. The sessions list folds every such descendant into its root, so the
  // view draws each one as a helper on the prompt that ran when it began, or
  // with the helper that started it, under that helper.
  const children = new Map<string, SessionSummary[]>()
  for (const s of stored) {
    const from = s.lineage?.parentSessionId
    if (from && from !== s.sessionId) children.set(from, [...(children.get(from) ?? []), s])
  }
  const visited = new Set([session.sessionId])
  const queue = [session.sessionId]
  // A session with no call is not drawn: its own helpers go under the nearest
  // one above it that is.
  const drawnAs = new Map<string, string>()
  while (queue.length) {
    const from = queue.shift()!
    const above = drawnAs.get(from) ?? from
    for (const child of children.get(from) ?? []) {
      if (visited.has(child.sessionId)) continue
      visited.add(child.sessionId)
      queue.push(child.sessionId)
      const calls = child.turns.flatMap(t => t.assistantCalls)
      if (calls.length === 0) {
        drawnAs.set(child.sessionId, above)
        continue
      }
      const first = byTime(calls)[0]!
      runs.set(`session:${child.sessionId}`, {
        turn: runs.get(`session:${above}`)?.turn ?? owner(first, null),
        calls,
        prompts: child.turns.map(t => ({ at: turnStart(t), text: t.userMessage })),
        child: { title: child.title ?? '', parent: above },
      })
    }
  }
  const ids = new Set<string>()
  const runId = (key: string, run: { turn: number; thread?: string }): string => {
    const base = key.startsWith('session:') ? key.slice('session:'.length) : !key.startsWith('reviewer:') ? key : run.thread ?? `reviewer-${run.turn + 1}`
    const id = ids.has(base) ? `${base}-${run.turn + 1}` : base
    ids.add(id)
    return id
  }
  const tasks = new Map<string, string>()
  // A fork or helper stores how many parent lines it copied in; the latest
  // read holds the full count.
  const copied = (calls: ParsedApiCall[]) => calls.reduce((n, c) => Math.max(n, viewStampsOf(c).copiedItems ?? 0), 0)
  const copiedOf = new Map<string, number>()
  const parentOf = new Map<string, string>()

  // A prompt starts at its first item: Codex writes a tool call while the
  // response that asked for it streams, before that call's usage line.
  const firstItem = (t: SessionSummary['turns'][number]): string => {
    const own = t.assistantCalls.filter(c => !helperCalls(c))
    const first = Math.min(...[t.timestamp, ...own.map(c => c.timestamp)].map(ms).filter(Number.isFinite))
    if (!Number.isFinite(first)) return t.timestamp
    const items = own.flatMap(c => (c.toolSteps ?? []).map(step => step.at)).filter((at): at is number => at !== undefined && at < first && first - at <= DAY_MS)
    return items.length ? new Date(Math.min(...items)).toISOString() : t.timestamp
  }
  const why = storedSessionWhy({ ...session, turns: prompts.map(t => ({ ...t, userMessage: '', timestamp: firstItem(t) })) }, {
    priced,
    isCompaction: () => false,
    findings: FINDINGS,
    ownCalls: calls => calls.filter(c => !helperCalls(c)).map(aligned),
    helpers: (turns: WhyTurn[]) => [...runs].sort((a, b) => Math.min(...a[1].calls.map(timeOf)) - Math.min(...b[1].calls.map(timeOf))).map(([key, run]): { turn: WhyTurn; run: StoredHelperRun } => {
      const calls = byTime(run.calls)
      const id = runId(key, run)
      if (!key.startsWith('reviewer:')) tasks.set(id, taskOf(run.prompts.sort((a, b) => a.at - b.at).map(p => p.text)))
      if (copied(calls) > 0) copiedOf.set(id, copied(calls))
      if (run.child) parentOf.set(id, run.child.parent)
      return {
        turn: turns[run.turn]!,
        run: {
          id,
          description: redactField(run.child?.title ?? ''),
          agentType: key.startsWith('reviewer:') ? 'reviewer' : redact(calls.find(c => c.subagentTypes.length > 0)?.subagentTypes[0] ?? ''),
          calls: calls.map(aligned),
          lastTimestamp: calls.at(-1)!.timestamp,
        },
      }
    }),
  })
  why.turns.forEach((t, i) => {
    t.prompt = typedPrompt(prompts[i]!.userMessage)
    // A compaction is stamped on the call after it (else its task's last call):
    // it shows on that call's prompt and adds no step.
    const own = prompts[i]!.assistantCalls.filter(c => !helperCalls(c))
    t.compactions = [...new Set(own.flatMap(c => viewStampsOf(c).compactions ?? []))].sort()
    // The task length Codex recorded covers the work after the last call too.
    t.wallMs = Math.max(t.wallMs, ...own.map(c => viewStampsOf(c).taskMs ?? 0))
    const at = inStartOrder(t.steps)
    for (const f of why.findings) if (f.turn === t.i && f.step !== undefined) f.step = at[f.step]
    for (const h of t.helpers) {
      inStartOrder(h.steps)
      h.task = tasks.get(h.id) ?? ''
      const n = copiedOf.get(h.id)
      if (n) h.copiedItems = n
      const from = parentOf.get(h.id)
      if (from && t.helpers.some(x => x.id === from)) { h.parentId = from; h.nested = true }
    }
  })
  // The session starts where the list starts it, at its first call of any kind.
  const own = copied(session.turns.flatMap(t => t.assistantCalls.filter(c => !helperCalls(c))))
  return {
    ...why,
    startedAt: session.firstTimestamp,
    ...(session.forkedFrom ? { forkedFrom: session.forkedFrom } : {}),
    ...(own > 0 ? { copiedItems: own } : {}),
  }
}
