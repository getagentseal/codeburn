/// What one session's cost was made of, and what stands out in it: `sessions --why` in few words.

import type { SessionWhy, WhyFinding } from '../../session-why.js'
import { compact, duration, plural } from '../draw/numbers.js'
import type { TokenKinds } from './period.js'

export type Note = {
  text: string
  /// Null for what only took time.
  cost: number | null
  estimated: boolean
}
export type Prompt = { at: Date; text: string; cost: number; minutes: number; calls: number; helperCost: number }
export type Insight = {
  /// What each kind of token cost, and how many there were.
  parts: TokenKinds
  tokens: TokenKinds
  models: Array<{ name: string; cost: number }>
  /// Not part of the session's own cost.
  helpers: { count: number; cost: number; list: Array<{ name: string; model: string; cost: number }> }
  notes: Note[]
  prompts: Prompt[]
}

type Finding<Kind extends WhyFinding['kind']> = Extract<WhyFinding, { kind: Kind }>
const is = <Kind extends WhyFinding['kind']>(kind: Kind) => (finding: WhyFinding): finding is Finding<Kind> => finding.kind === kind

/// A prompt has to cost this many usual ones before a multiple says more than its share.
const TIMES_FROM = 2

function noteText(finding: Exclude<WhyFinding, { kind: 'coordination' }>): string {
  const prompt = `Prompt ${finding.turn}`
  switch (finding.kind) {
    case 'helpers': return `${prompt} started ${plural(finding.direct + finding.nested + finding.loose, 'helper')}`
    case 'hotspot': {
      const times = finding.median > 0 ? (finding.usd ?? 0) / finding.median : 0
      return times >= TIMES_FROM ? `${prompt} cost ${Math.round(times)} times a usual one` : `${prompt} is ${Math.round((finding.share ?? 0) * 100)}% of all of it`
    }
    case 'reread': return `Read its own past again, ${compact(finding.avgTokens)} tokens in each call`
    case 'failed': return finding.userStopped ? `You stopped ${finding.tool}` : `${finding.tool} failed${finding.afterCalls ? `, ${plural(finding.afterCalls, 'call')} until it worked` : ''}`
    case 'carry': return `${finding.source === 'paste' ? 'A pasted text' : `One ${finding.tool} result`} of ${compact(finding.tokens)} tokens stayed for ${plural(finding.calls, 'call')}`
    case 'prefix': return `Its first call already held ${compact(finding.tokens)} tokens`
    case 'idle': return `${prompt} waited ${duration(finding.timeMs / 60_000)}${finding.endedBy === 'helper' ? ' for its helpers' : ''}`
    case 'slowCall': return `${prompt} had one answer that took ${duration(finding.timeMs / 60_000)}`
  }
}

/// The dearest first. Prompts that only ran tools on a large model say the same each time, so they are one note.
export function notesOf(findings: WhyFinding[]): Note[] {
  const notes = findings.flatMap((finding): Note[] => finding.kind === 'coordination' ? [] : [{ text: noteText(finding), cost: finding.usd, estimated: 'estimate' in finding }])
  const large = findings.filter(is('coordination'))
  for (const model of new Set(large.map(finding => finding.model))) {
    const own = large.filter(finding => finding.model === model)
    notes.push({ text: `${own.length === 1 ? `Prompt ${own[0]!.turn}` : `${own.length} prompts`} used ${model} mostly to run tools`, cost: own.every(({ usd }) => usd === null) ? null : own.reduce((sum, { usd }) => sum + (usd ?? 0), 0), estimated: false })
  }
  return notes.sort((a, b) => (b.cost ?? -1) - (a.cost ?? -1))
}

export const insightOf = ({ parts, tokens, models, helperCount, helperCost, findings, turns }: SessionWhy): Insight => ({
  parts: { input: parts.input, output: parts.output, read: parts.cacheRead, written: parts.cacheWrite },
  tokens: { input: tokens.input, output: tokens.output, read: tokens.cacheRead, written: tokens.cacheWrite },
  models: models.map(({ model, cost }) => ({ name: model, cost })),
  helpers: {
    count: helperCount, cost: helperCost,
    list: turns.flatMap(turn => turn.helpers).map(({ description, agentType, models: used, cost }) => ({ name: description || agentType || 'A helper', model: used[0] ?? '', cost })).sort((a, b) => b.cost - a.cost),
  },
  // The only prompt of a session is always all of it.
  notes: notesOf(turns.length === 1 ? findings.filter(finding => finding.kind !== 'hotspot') : findings),
  prompts: turns.map(turn => ({
    at: new Date(turn.ts), text: turn.prompt.kind === 'system' ? 'Started by the tool itself' : turn.prompt.text.replace(/\s+/g, ' ').trim(),
    cost: turn.cost, minutes: turn.wallMs / 60_000, calls: turn.calls, helperCost: turn.helperCost,
  })),
})
