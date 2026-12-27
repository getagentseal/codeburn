/// Which session started another one: an agent that runs `codex exec "Review this"` in its shell leaves a Codex
/// session behind that no tool links to it.

import type { ProjectSummary, SessionSummary } from './types.js'

/// What each tool is called in a shell.
const COMMANDS: Record<string, string> = {
  agent: 'cursor-agent', agy: 'antigravity', amp: 'amp', claude: 'claude', codex: 'codex', copilot: 'copilot', crush: 'crush', 'cursor-agent': 'cursor-agent', droid: 'droid',
  gemini: 'gemini', goose: 'goose', grok: 'grok', hermes: 'hermes', kimi: 'kimicode', 'kiro-cli': 'kiro', opencode: 'opencode', qwen: 'qwen',
}
/// Only runs that take their prompt along: a person types into all others.
const START = new RegExp(`(?<![\\w.-])(${Object.keys(COMMANDS).join('|')})\\s[^;|\\n]*?(?<![\\w-])(?:exec|run|review|chat|-p|--print|--prompt|-x|--execute|-q|-z|--oneshot)(?![\\w-])`, 'g')

const SECOND = 1000, MINUTE = 60 * SECOND
/// A command counts until its session goes on. Within a minute even then: it can have gone to the background, where
/// only the words of its prompt tell it from others.
const LEAST = MINUTE, MOST = 10 * MINUTE, SLACK = 5 * SECOND
const FEWEST_WORDS = 30, MOST_WORDS = 80

type Start = { from: number; until: number; latest: number; text: string; by: string }

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim()
const providerOf = (session: SessionSummary): string => session.turns.find(turn => turn.assistantCalls.length)?.assistantCalls[0]!.provider ?? ''
const recordedParent = (session: SessionSummary): string | undefined => session.parentSessionId ?? session.lineage?.parentSessionId

/// Every command that started a tool shortly before one of `runs` began, by tool.
function startsOf(sessions: SessionSummary[], runs: SessionSummary[]): Map<string, Start[]> {
  const starts = new Map<string, Start[]>(), began = Float64Array.from(runs, run => Date.parse(run.firstTimestamp)).sort()
  const isNear = (from: number): boolean => {
    let low = 0, high = began.length
    while (low < high) { const middle = (low + high) >> 1; if (began[middle]! < from - MINUTE) low = middle + 1; else high = middle }
    return began[low]! <= from + MOST + SLACK
  }
  for (const { sessionId, turns } of sessions) {
    const calls = turns.flatMap(turn => turn.assistantCalls)
    calls.forEach((call, i) => {
      const from = Date.parse(call.timestamp)
      if (!call.toolSequence || !isNear(from)) return
      for (const { command } of call.toolSequence.flat()) {
        if (typeof command !== 'string') continue
        const tools = new Set([...command.matchAll(START)].map(match => COMMANDS[match[1]!]!))
        if (!tools.size) continue
        const next = calls.find((later, j) => j > i && Date.parse(later.timestamp) > from)
        const until = Math.max(from + LEAST, Math.min(next ? Date.parse(next.timestamp) : Infinity, from + MOST))
        for (const tool of tools) {
          if (!starts.has(tool)) starts.set(tool, [])
          starts.get(tool)!.push({ from, until, latest: from + MOST, text: oneLine(command), by: sessionId })
        }
      }
    })
  }
  return starts
}

/// The session whose command holds its prompt, else the only one whose command was still running when it began.
function starterOf(run: SessionSummary, starts: Start[]): string | undefined {
  const at = Date.parse(run.firstTimestamp)
  // Some tools know the minute only.
  const early = at % MINUTE === 0 ? MINUTE : SLACK
  const before = starts.filter(start => start.by !== run.sessionId && start.from <= at + early && start.latest >= at - SLACK), near = before.filter(start => start.until >= at - SLACK)
  const one = (found: Start[]): string | undefined => new Set(found.map(start => start.by)).size === 1 ? found[0]!.by : undefined
  const words = oneLine(run.turns[0]?.userMessage ?? '').slice(0, MOST_WORDS), said = words.length >= FEWEST_WORDS ? before.filter(start => start.text.includes(words)) : []
  return said.length ? one(said) : one(near)
}

/// Sets `startedBy` where a session's own shell command proves it. Never a guess: when two could have, nobody did.
export function linkStartedSessions(projects: ProjectSummary[]): void {
  const sessions = projects.flatMap(project => project.sessions)
  const parents = new Map(sessions.flatMap(session => { const parent = recordedParent(session); return parent ? [[session.sessionId, parent]] : [] }))
  const runs = sessions.filter(session => !parents.has(session.sessionId)), starts = startsOf(sessions, runs)
  for (const run of runs) {
    const starter = starterOf(run, starts.get(providerOf(run)) ?? [])
    if (starter) parents.set(run.sessionId, starter)
  }
  for (const run of runs) {
    // What a helper started, or a run, belongs to the session at the top.
    const above = new Set([run.sessionId])
    let top = run.sessionId
    for (let next = parents.get(top); next && !above.has(next); next = parents.get(next)) { above.add(next); top = next }
    if (top !== run.sessionId) run.startedBy = top
  }
}
