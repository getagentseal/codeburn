import { win32 } from 'path'

import { viewStampsOf } from '../parser.js'
import { cutAt, DETAIL_BUDGET_CHARS, errorCause, redact, redactField, shownDiff, toolDetail, toolLabel, type SessionWhy, type WhyDetail } from '../session-why.js'
import { childRun, childSessionHelpers, pricedWithReasoning, STORED_FINDINGS, storedSessionWhy, TEXT_FINDINGS, type StepText, type StoredHelperRun, type TurnNotes } from '../stored-session-why.js'
import type { ParsedApiCall, SessionSummary } from '../types.js'
import { hostParent, isHostCall, readHostMessages, readHostSession, writtenCall, type HostSession, type HostTool, type WrittenCall } from './agent-host-session.js'
import { readGrokResults, readGrokSessionDir } from './grok-session-dir.js'

const TASK_CHARS = 200
// About 10,000 tokens: longer than anyone types.
const PASTED_CHARS = 40_000
// The argument that says what a call was for, for tools CodeBurn has no label rule for.
const LABEL_ARGS = ['current_step', 'final_summary', 'objective', 'name', 'target_mode_id', 'title', 'toolName', 'uri', 'query']

const str = (value: unknown) => (typeof value === 'string' ? value : '')

const SHELL_RESULT = /^Exit code: (-?\d+)\n+Command output:\n+```\n([\s\S]*)\n```(?:\n|$)/
const CLI_SHELL_RESULT = /^exit: (-?\d+)\n([\s\S]*)$/

// The shell result without the wording put around the output, in the form a
// failed command's error is read from.
function shellOutput(result: string, isError: boolean): string {
  const [, code, output] = SHELL_RESULT.exec(result) ?? CLI_SHELL_RESULT.exec(result) ?? []
  return output === undefined ? result : isError ? `Exit code ${code}\n${output}` : output
}

function stepText(tool: HostTool, { args, tool: called }: WrittenCall, result: string, helperId: string | undefined, dropped: boolean): StepText {
  const isError = !!tool.step.cause
  const path = redact(str(args['path']))
  const text = tool.name === 'Bash' ? shellOutput(result, isError) : result
  const label = path && ['Read', 'Edit', 'Write', 'Delete'].includes(tool.name) ? win32.basename(path)
    : toolLabel(tool.name, { ...args, pattern: args['pattern'] ?? args['glob_pattern'] ?? args['target_directory'], query: args['query'] ?? args['search_term'] })
      || LABEL_ARGS.map(name => str(args[name])).find(Boolean) || (tool.name === 'MCP' ? called : '')
  const detail: WhyDetail = tool.name === 'Edit' || tool.name === 'Read'
    ? toolDetail(tool.name, { file_path: path }, { isError, text, tur: isError || !text ? {} : { file: { numLines: text.replace(/\n$/, '').split('\n').length } } })
    : toolDetail(tool.name, tool.name === 'Write' ? { ...args, file_path: path } : args, { isError, text, tur: {} })
  if (tool.name === 'Edit' && tool.diff) detail.diff = shownDiff(tool.diff.slice(Math.max(0, tool.diff.indexOf('@@'))))
  return {
    label: redactField(label),
    detail,
    text: result,
    ...(isError ? { error: errorCause(text) } : {}),
    ...(tool.step.cause === 'denied' || tool.step.cause === 'canceled' ? { userStopped: true } : {}),
    ...(dropped ? { dropped } : {}),
    ...(helperId ? { helper: { id: helperId, background: tool.background === true } } : {}),
  }
}

/// A chat as its own files hold it now.
export type Chat = {
  session: HostSession
  written: Map<string, WrittenCall>
  results: Map<string, string>
  /// The call of its parent that started it, where the chat itself says so.
  startedBy?: string
  /// The helpers it started, by the call that did, where the chat itself says so.
  helpers?: ReadonlyMap<string, string | undefined>
}

/// The chat in an agent host's folder. Null for one that is gone, or cannot be
/// read right now: the view is then left with what is stored of it.
export function readHostChat(dir: string | undefined): Chat | null {
  if (!dir) return null
  try {
    const session = readHostSession(dir)
    if (!session) return null
    const startedBy = hostParent(dir)?.parentToolCallId
    const chat: Chat = { session, written: new Map(), results: new Map(), ...(typeof startedBy === 'string' ? { startedBy } : {}) }
    for (const part of readHostMessages(dir).flatMap(m => (Array.isArray(m.content) ? m.content as Array<{ type?: unknown; toolCallId?: unknown; toolName?: unknown; args?: unknown; result?: unknown } | null> : []))) {
      if (typeof part?.toolCallId !== 'string') continue
      if (part.type === 'tool-call') chat.written.set(part.toolCallId, writtenCall(part))
      if (part.type === 'tool-result') chat.results.set(part.toolCallId, str(part.result))
    }
    return chat
  } catch {
    return null
  }
}

/// The same for a session folder of the Grok CLI.
export function readGrokChat(dir: string | undefined): Chat | null {
  const read = dir ? readGrokSessionDir(dir) : null
  return dir && read ? { session: read.session, written: read.written, results: new Map([...read.results, ...readGrokResults(dir)]), helpers: read.helpers } : null
}

const stepKey = (name: string, at: number | undefined) => `${name}\0${at}`

// Each tool of the chat by name and start, which is what a stored step keeps of it.
// One whose call is not in the messages keeps its place among those.
function stepTexts({ session, written, results }: Chat, helperOf: ReadonlyMap<unknown, string>): Map<string, Array<StepText | undefined>> {
  const texts = new Map<string, Array<StepText | undefined>>()
  for (const { tool, dropped } of session.turns.flatMap(turn => turn.replies.flatMap(reply => reply.tools.map(tool => ({ tool, dropped: turn.dropped === true }))))) {
    if (tool.step.at === undefined) continue
    const call = tool.id === undefined ? undefined : written.get(tool.id)
    const key = stepKey(tool.name, tool.step.at)
    texts.set(key, [...texts.get(key) ?? [], call && stepText(tool, call, results.get(tool.id!) ?? '', helperOf.get(tool.id), dropped)])
  }
  return texts
}

// A call's key names its turn; one that does not is of the last turn begun by then.
function turnNotes(chat: HostSession, isHelper: boolean): (turn: SessionSummary['turns'][number]) => TurnNotes {
  return ({ timestamp, assistantCalls }) => {
    const turn = chat.turns.find(t => t.requestId && assistantCalls.some(call => call.deduplicationKey.includes(t.requestId!)))
      ?? chat.turns.filter(t => t.at !== undefined && t.at <= Date.parse(timestamp)).at(-1)
    return {
      ...(turn?.mode ? { mode: turn.mode } : {}),
      ...(turn && turn.attempts > 1 ? { attempts: turn.attempts } : {}),
      ...(turn && !isHelper && !turn.dropped && turn.prompt && turn.promptChars >= PASTED_CHARS ? { pastedChars: turn.promptChars } : {}),
    }
  }
}

/// How the chat's last turn ended, or undefined while it runs.
function endOf(chat: Chat | null): 'done' | 'stopped' | undefined {
  const last = chat?.session.turns.at(-1)
  return last?.endAt === undefined ? undefined : last.stopped ? 'stopped' : 'done'
}

// What the call that started a helper asked of it.
function asked(call: WrittenCall | undefined): Partial<Pick<StoredHelperRun, 'description' | 'agentType' | 'task'>> {
  if (!call) return {}
  const [description, agentType, prompt] = ['description', 'subagent_type', 'prompt'].map(name => str(call.args[name])) as [string, string, string]
  const firstLine = prompt.split('\n').find(line => line.trim())?.trim() ?? ''
  return {
    ...(description ? { description: redactField(description) } : {}),
    ...(agentType ? { agentType: redactField(agentType) } : {}),
    ...(prompt ? { task: { text: redact(cutAt(firstLine, TASK_CHARS)), chars: prompt.length } } : {}),
  }
}

/// The view of a chat kept with its turns. Null for a session read from an older
/// record, which holds none to lay out. `read` gives a chat as its files are now:
/// tool inputs and results are not stored.
export function agentHostSessionWhy(session: SessionSummary, stored: SessionSummary[], read: (id: string) => Chat | null): SessionWhy | null {
  if (!session.turns.some(turn => turn.assistantCalls.some(isHostCall))) return null
  const texts = new Map<ParsedApiCall, Array<StepText | undefined>>()
  let budget = DETAIL_BUDGET_CHARS
  let detailsOmitted = false
  const addTexts = (of: Chat | null, calls: ParsedApiCall[], helperOf: ReadonlyMap<unknown, string>) => {
    if (!of) return
    const found = stepTexts(of, helperOf)
    for (const call of calls) {
      texts.set(call, call.tools.map((name, i) => {
        const text = found.get(stepKey(name, call.toolSteps?.[i]?.at))?.shift()
        const size = JSON.stringify(text?.detail ?? null).length
        if (!text || size <= budget) {
          budget -= size
          return text
        }
        detailsOmitted = true
        return { ...text, detail: null }
      }))
    }
  }

  const known = new Map<string, StoredHelperRun>()
  const childrenOf = new Map<string, string[]>()
  // Reads a chat and the helpers below it; a chat is never its own helper.
  const visit = (of: SessionSummary, chat: Chat | null, parentId: string | undefined) => {
    const children = stored.filter(s => s.lineage?.parentSessionId === of.sessionId && s.sessionId !== session.sessionId && !known.has(s.sessionId))
    childrenOf.set(of.sessionId, children.map(child => child.sessionId))
    const chats = children.map(child => ({ child, its: read(child.sessionId) }))
    const startedBy = new Map(chats.map(({ child, its }) => [child.sessionId, chat?.helpers?.get(child.sessionId) ?? its?.startedBy]))
    addTexts(chat, of.turns.flatMap(turn => turn.assistantCalls), new Map([...startedBy].map(([id, call]) => [call, id])))
    for (const { child, its } of chats) {
      const call = startedBy.get(child.sessionId)
      const state = endOf(its)
      known.set(child.sessionId, {
        ...childRun(child), ...asked(call === undefined ? undefined : chat?.written.get(call)),
        ...(state ? { state } : {}), ...(parentId === undefined ? {} : { parentId }),
      })
    }
    for (const { child, its } of chats) visit(child, its, child.sessionId)
  }
  const chat = read(session.sessionId)
  visit(session, chat, undefined)

  const placed = childSessionHelpers(session, stored)
  const withNested = (id: string): StoredHelperRun[] => [...(known.has(id) ? [known.get(id)!] : []), ...(childrenOf.get(id) ?? []).flatMap(withNested)]
  const why = storedSessionWhy(session, {
    priced: pricedWithReasoning,
    isCompaction: call => viewStampsOf(call).compactions !== undefined,
    findings: chat ? TEXT_FINDINGS : STORED_FINDINGS,
    ownCalls: calls => calls,
    helpers: turns => placed(turns).flatMap(({ turn, run }) => withNested(run.id).map(each => ({ turn, run: each }))),
    texts,
    detailsOmitted,
    ...(chat ? { notes: turnNotes(chat.session, session.lineage?.parentSessionId !== undefined) } : {}),
  })
  const { context, goal } = chat?.session ?? {}
  return {
    ...why,
    turns: why.turns.map(turn => ({ ...turn, prompt: { ...turn.prompt, text: turn.prompt.text.replace(/\s+/g, ' ').trim() } })),
    // The app's own count can pass the limit it reports; then the limit says nothing.
    ...(context && context.used > 0 ? {
      context: {
        used: context.used, window: context.limit >= context.used ? context.limit : null,
        parts: context.parts.filter(part => part.tokens > 0).map(part => ({ ...part, id: redactField(part.id), label: redactField(part.label) })),
      },
    } : {}),
    ...(goal ? { goal: { ...goal, objective: redactField(goal.objective) } } : {}),
  }
}
