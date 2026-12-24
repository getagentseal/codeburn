import type { ClassifiedTurn, ParsedApiCall, ProjectSummary, SessionSummary } from '../types.js'

/// No log holds a token count this large. A larger value is damage.
export const TOKEN_LIMIT = 1e12

const PLAIN_NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/
const USAGE_COUNTS = ['inputTokens', 'outputTokens', 'reasoningTokens', 'cacheCreationInputTokens', 'cacheReadInputTokens', 'cachedInputTokens'] as const
const CALL_COUNTS = ['cacheCreationOneHourTokens', 'activeGeneratedTokens'] as const

/// The whole number a token count stands for when a log wrote it as text or
/// with a fraction. Half a token rounds away from zero. Every other value
/// comes back as it is, for the table to accept or refuse as it always did.
export function wholeTokens(value: unknown): unknown {
  let count = value
  if (typeof count === 'string') {
    const text = count.trim()
    if (!PLAIN_NUMBER.test(text)) return value
    count = Number(text)
  }
  if (typeof count !== 'number' || !Number.isFinite(count) || Math.abs(count) > TOKEN_LIMIT) return value
  return Number.isInteger(count) ? count : roundTokens(count)
}

export const roundTokens = (count: number): number => Math.sign(count) * Math.round(Math.abs(count)) || 0

/// A count that is already a whole number, or is absent, needs no look.
const settled = (count: unknown): boolean => typeof count === 'number' ? Number.isInteger(count) : count === undefined

function repairCall(call: ParsedApiCall): ParsedApiCall {
  // Every call of every pass comes through here and almost none needs a repair, so the usual case is one line.
  const counts = call.usage
  if (settled(counts.inputTokens) && settled(counts.outputTokens) && settled(counts.reasoningTokens) && settled(counts.cacheCreationInputTokens)
    && settled(counts.cacheReadInputTokens) && settled(counts.cachedInputTokens)
    && settled(call.cacheCreationOneHourTokens) && settled(call.activeGeneratedTokens)) return call
  let usage: Record<string, unknown> | undefined
  for (const field of USAGE_COUNTS) {
    const whole = wholeTokens(counts[field])
    if (!Object.is(whole, counts[field])) (usage ??= { ...counts })[field] = whole
  }
  let copy: Record<string, unknown> | undefined
  for (const field of CALL_COUNTS) {
    const whole = wholeTokens(call[field])
    if (!Object.is(whole, call[field])) (copy ??= { ...call })[field] = whole
  }
  if (usage) (copy ??= { ...call })['usage'] = usage
  return (copy as ParsedApiCall | undefined) ?? call
}

// The repaired calls of each list that needed a repair, with the calls they
// were made from. A resident worker tells an unchanged session by its lists,
// and like it this relies on a parsed call never being changed in place.
const repairs = new WeakMap<ParsedApiCall[], { from: ParsedApiCall[]; to: ParsedApiCall[] }>()

/// The time of a call, read as the reports read it. Without one no report of any range holds the call.
const dated = (call: ParsedApiCall): boolean => !Number.isNaN(new Date(call.timestamp).getTime())

function repairCalls(calls: ParsedApiCall[]): ParsedApiCall[] {
  const known = repairs.get(calls)
  if (known && known.from.length === calls.length && known.from.every((call, i) => call === calls[i])) return known.to
  let to: ParsedApiCall[] | undefined
  for (let i = 0; i < calls.length; i++) {
    const whole = repairCall(calls[i]!)
    if (whole !== calls[i]) (to ??= calls.slice())[i] = whole
  }
  if (!calls.every(dated)) to = (to ?? calls).filter(dated)
  if (to) repairs.set(calls, { from: calls.slice(), to })
  else if (known) repairs.delete(calls)
  return to ?? calls
}

function repairSession(session: SessionSummary): SessionSummary {
  try {
    let turns: ClassifiedTurn[] | undefined
    let undated = false
    for (let i = 0; i < session.turns.length; i++) {
      const turn = session.turns[i]!
      const calls = repairCalls(turn.assistantCalls)
      if (calls === turn.assistantCalls) continue
      const cut = calls.length < turn.assistantCalls.length
      undated ||= cut
      ;(turns ??= session.turns.slice())[i] = { ...turn, assistantCalls: calls, ...(cut && calls.length ? { timestamp: calls[0]!.timestamp } : {}) }
    }
    if (!turns) return session
    if (!undated) return { ...session, turns }
    turns = turns.filter((turn, i) => turn.assistantCalls.length || !session.turns[i]!.assistantCalls.length)
    const times = turns.flatMap(turn => turn.assistantCalls.map(call => call.timestamp))
    // Nothing of it has a time. The writer sets it aside and says so.
    if (!times.length) return session
    return { ...session, turns, firstTimestamp: times.reduce((a, b) => b < a ? b : a), lastTimestamp: times.reduce((a, b) => b > a ? b : a) }
  } catch {
    // A session this cannot walk goes on as it is, for the writer to judge.
    return session
  }
}

/** Token counts a log wrote as text or with a fraction, as whole numbers.
 * Every table and every sum of the database is filled from one call's counts,
 * so the writer and the steps after it must read the same repaired call. The
 * session and project totals the reader summed are left alone: no table is
 * filled from them, and cost stays what the reader priced.
 * Nothing is changed in place. The reports share these objects, and a session
 * that needs no repair comes back as the very object it was.
 * A call without a readable time leaves here too, the way the reports of any
 * range leave it out. */
export function repairTokenCounts(projects: ProjectSummary[]): ProjectSummary[] {
  let repaired: ProjectSummary[] | undefined
  for (let p = 0; p < projects.length; p++) {
    const whole = repairProject(projects[p]!)
    if (whole !== projects[p]) (repaired ??= projects.slice())[p] = whole
  }
  return repaired ?? projects
}

function repairProject(project: ProjectSummary): ProjectSummary {
  try {
    let sessions: SessionSummary[] | undefined
    for (let s = 0; s < project.sessions.length; s++) {
      const whole = repairSession(project.sessions[s]!)
      if (whole !== project.sessions[s]) (sessions ??= project.sessions.slice())[s] = whole
    }
    return sessions ? { ...project, sessions } : project
  } catch {
    return project
  }
}
