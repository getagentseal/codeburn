import stripAnsi from 'strip-ansi'

import { cleanSessionTitle } from './granular-history.js'
import { typedText } from './opening-prompt.js'
import { cursorChatNames } from './providers/cursor.js'
import { sessionBillableOutput } from './session-output.js'
import { cutAt, redact } from './session-why.js'
import type { SessionRow } from './sessions-report.js'
import type { ProjectSummary, SessionSummary } from './types.js'

/// Control codes go first, or they could split a secret so that it isn't recognised.
const nameOf = (text: string | undefined): string | undefined => text ? cleanSessionTitle(redact(cutAt(stripAnsi(text), 1000))) : undefined

/// The first prompt somebody typed.
function openingOf(session: SessionSummary): string | undefined {
  for (const message of [session.openingPrompt ?? '', ...session.turns.map(turn => turn.userMessage)]) {
    const text = typedText(message)
    if (text) return nameOf(text)
  }
  return undefined
}

/// A tool's own title, else the first prompt somebody typed.
export function sessionName(title: string | undefined, session: SessionSummary | undefined): string | undefined {
  return nameOf(title) ?? (session && openingOf(session))
}

/// Cursor's chat records keep each prompt together with its answer, so such a chat needs the name Cursor gave it.
const holdsAnswers = (session: SessionSummary): boolean => session.turns.some(turn => turn.assistantCalls.some(call => call.provider === 'cursor' && !call.deduplicationKey.startsWith('cursor:host:')))

/// Looked up again only when a chat has gone on: `serve` answers every few seconds.
const lookedUp = new Map<string, { at: string; name: string | undefined }>()

function chatName({ sessionId }: SessionSummary): string | undefined {
  return lookedUp.get(sessionId)?.name
}

function lookUpChats(chats: SessionSummary[]): void {
  const due = chats.filter(chat => lookedUp.get(chat.sessionId)?.at !== chat.lastTimestamp)
  if (!due.length) return
  const names = cursorChatNames(due.map(chat => chat.sessionId))
  // Null while Cursor is writing: the next answer tries again.
  if (names) for (const { sessionId, lastTimestamp } of due) lookedUp.set(sessionId, { at: lastTimestamp, name: names.get(sessionId) })
}

function modelShares(session: SessionSummary): SessionRow['byModel'] {
  const output = sessionBillableOutput(session).byModel
  return Object.fromEntries(Object.entries(session.modelBreakdown).map(([model, { costUSD, tokens }]) =>
    [model, { cost: costUSD, tokens: tokens.inputTokens + (output[model] ?? 0) + tokens.cacheReadInputTokens + tokens.cacheCreationInputTokens }]))
}

/// What a list needs to name a session: its title, or the opening prompt of one without; and what each of its models
/// cost. `rows` must be the exact `aggregateSessions(projects)` output.
export function describeSessions(rows: SessionRow[], projects: ProjectSummary[]): SessionRow[] {
  const sessions = projects.flatMap(project => project.sessions)
  lookUpChats(sessions.filter(session => !session.title && holdsAnswers(session)))
  return rows.map((row, i) => {
    const session = sessions[i]!, title = nameOf(row.title || chatName(session)), opening = title ? undefined : openingOf(session)
    return { ...row, title: title ?? '', ...(opening ? { opening } : {}), byModel: modelShares(session) }
  })
}
