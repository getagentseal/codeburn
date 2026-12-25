import { describe, expect, it } from 'vitest'

import { linkStartedSessions } from '../src/started-by.js'
import type { ProjectSummary, SessionSummary } from '../src/types.js'

const REVIEW = 'You review one change of a map app: read brief.md and list what is wrong.'
const at = (time: string): string => `2026-03-18T${time.length === 5 ? `${time}:07` : time}.000Z`

type Made = { id: string; provider?: string; start: string; prompt?: string; commands?: Array<[time: string, command: string]>; parent?: string }

function session({ id, provider = 'claude', start, prompt = 'Go on', commands = [], parent }: Made): SessionSummary {
  const calls = [{ provider, timestamp: at(start) }, ...commands.map(([time, command]) => ({ provider, timestamp: at(time), toolSequence: [[{ tool: 'Bash', command }]] }))]
  return { sessionId: id, firstTimestamp: at(start), turns: [{ userMessage: prompt, assistantCalls: calls }], ...(parent ? { parentSessionId: parent } : {}) } as unknown as SessionSummary
}

function starters(...made: Made[]): Record<string, string> {
  const sessions = made.map(session)
  linkStartedSessions([{ sessions } as unknown as ProjectSummary])
  return Object.fromEntries(sessions.flatMap(({ sessionId, startedBy }) => startedBy ? [[sessionId, startedBy]] : []))
}

describe('the session that started another one', () => {
  it('is the one whose command was running when it began', () => {
    expect(starters(
      { id: 'lead', start: '09:00', commands: [['09:10', 'cd /tmp/a && timeout 600 codex exec --json "Review it"'], ['09:18', 'ls']] },
      { id: 'other', start: '09:00', commands: [['09:12', 'npm test'], ['09:14', 'git status']] },
      { id: 'at once', provider: 'codex', start: '09:10:10' }, { id: 'later in a loop', provider: 'codex', start: '09:17' }, { id: 'too late', provider: 'codex', start: '09:25' },
      { id: 'before', provider: 'codex', start: '09:08' }, { id: 'another tool', provider: 'gemini', start: '09:10:10' },
    )).toEqual({ 'at once': 'lead', 'later in a loop': 'lead' })
  })

  it('is known for the command of every tool that takes its prompt along', () => {
    for (const [provider, command] of [['cursor-agent', 'cursor-agent -p --model auto "$(cat p.txt)"'], ['antigravity', 'nohup agy --print "$P" > out &'], ['copilot', '/opt/bin/copilot -p hello'], ['claude', 'claude --print < p.txt'], ['opencode', 'opencode run "hi"'], ['droid', 'for i in 1 2; do droid exec "$i"; done']] as const) {
      expect(starters({ id: 'lead', start: '09:00', commands: [['09:10', command]] }, { id: 'run', provider, start: '09:10:20' }), command).toEqual({ run: 'lead' })
    }
  })

  it('is nobody when a command only names the tool, or a person has to type into it', () => {
    for (const command of ['codex --version', 'which codex', 'npm run codex-exec', 'cat codex.md; echo exec', 'codex login']) {
      expect(starters({ id: 'lead', start: '09:00', commands: [['09:10', command]] }, { id: 'run', provider: 'codex', start: '09:10:20' }), command).toEqual({})
    }
  })

  it('is nobody when two could have, unless the words of the prompt decide', () => {
    const lead = (id: string, text: string): Made => ({ id, start: '09:00', commands: [['09:10', `codex exec "${text}"`]] })
    expect(starters(lead('one', 'Review it'), lead('two', 'Review it'), { id: 'run', provider: 'codex', start: '09:10:20', prompt: 'Review it' })).toEqual({})
    expect(starters(lead('one', 'Something else'), lead('two', REVIEW), { id: 'run', provider: 'codex', start: '09:10:20', prompt: REVIEW.replace(': ', ':\n  ') })).toEqual({ run: 'two' })
  })

  it('is known by the words of the prompt when the command went on in the background', () => {
    const lead: Made = { id: 'lead', start: '09:00', commands: [['09:10', `nohup codex exec "${REVIEW}" &`], ['09:10:30', 'ls']] }
    expect(starters(lead, { id: 'run', provider: 'codex', start: '09:15', prompt: REVIEW }, { id: 'other', provider: 'codex', start: '09:15' }, { id: 'too late', provider: 'codex', start: '09:21', prompt: REVIEW })).toEqual({ run: 'lead' })
  })

  it('allows for a tool that knows the minute only', () => {
    const lead: Made = { id: 'lead', start: '09:00', commands: [['09:10:40', 'cursor-agent -p hi']] }
    expect(starters(lead, { id: 'run', provider: 'cursor-agent', start: '09:10:00' })).toEqual({ run: 'lead' })
    expect(starters(lead, { id: 'run', provider: 'cursor-agent', start: '09:10:01' })).toEqual({})
  })

  it('is the one at the top when a helper or a run started it, and never itself', () => {
    expect(starters(
      { id: 'lead', start: '09:00' }, { id: 'helper', start: '09:05', parent: 'lead', commands: [['09:10', 'codex exec hi']] },
      { id: 'run', provider: 'codex', start: '09:10:10', commands: [['09:11', 'claude -p hi']] }, { id: 'run of a run', start: '09:11:10' },
    )).toEqual({ run: 'lead', 'run of a run': 'lead' })
    expect(starters({ id: 'alone', provider: 'codex', start: '09:10', commands: [['09:10:10', 'codex exec hi']] })).toEqual({})
  })
})
