import stripAnsi from 'strip-ansi'

import { cleanSessionTitle } from './granular-history.js'
import { typedText } from './opening-prompt.js'
import { cursorChatNames } from './providers/cursor.js'
import { sessionBillableOutput } from './session-output.js'
import { cutAt, redact } from './session-why.js'
import type { foldedSessionRows, PrRow, SessionRow } from './sessions-report.js'
import type { ProjectSummary, SessionSummary } from './types.js'

/// These turn the text around them, up to the end of the line.
const TURNS_TEXT = /[\u202A-\u202E\u2066-\u2069]/g

/// "Token counting" and "secret rotation" are topics: a real token or secret is no plain word. A password can be one.
const TOPIC = /\b([Tt]oken|[Ss]ecret)(\s+)(?=[A-Z]?[a-z]{1,15}(?![^\s.,;:!?)]))/g
/// `redact` hides nothing that starts with a dot it put there itself.
const KEEP = '•\0'

/// Control codes go first, or they could split a secret so that it isn't recognised.
const nameOf = (text: string | undefined): string | undefined => text
  ? cleanSessionTitle(redact(cutAt(stripAnsi(text).replace(TURNS_TEXT, ''), 1000).replace(TOPIC, `$1$2${KEEP}`)).replaceAll(KEEP, ''))
  : undefined

/// Cursor's chat records keep each prompt together with its answer, and nothing tells where one ends, so such a chat
/// needs the name Cursor gave it.
const holdsAnswers = (session: SessionSummary) => session.turns.some(turn => turn.assistantCalls.some(call => call.provider === 'cursor' && !call.deduplicationKey.startsWith('cursor:host:')))

/// The first prompt somebody typed.
function openingOf(session: SessionSummary): string | undefined {
  if (holdsAnswers(session)) return undefined
  for (const message of [session.openingPrompt ?? '', ...session.turns.map(turn => turn.userMessage)]) {
    const text = typedText(message)
    if (text) return nameOf(text)
  }
  return undefined
}

/// Looked up again only when a chat has gone on: `serve` answers every few seconds.
const lookedUp = new Map<string, { at: string; name: string | undefined }>()
/// While Cursor writes, a look can wait a second. One name after the other would add up to minutes.
const BUSY_PAUSE_MS = 5000
let busyAt = -Infinity

function lookUpChats(sessions: SessionSummary[]): void {
  const due = sessions.filter(session => !session.title && holdsAnswers(session) && lookedUp.get(session.sessionId)?.at !== session.lastTimestamp)
  if (!due.length) return
  const names = cursorChatNames(due.map(chat => chat.sessionId))
  // Null while Cursor is writing: the next answer tries again.
  if (!names) busyAt = Date.now()
  else for (const { sessionId, lastTimestamp } of due) lookedUp.set(sessionId, { at: lastTimestamp, name: names.get(sessionId) })
}

/// A tool's own title.
const titleOf = (title: string | undefined, session: SessionSummary | undefined): string | undefined => nameOf(title || (session && lookedUp.get(session.sessionId)?.name))

/// A tool's own title, else the first prompt somebody typed.
export function sessionName(title: string | undefined, session: SessionSummary | undefined): string | undefined {
  if (!title && session && Date.now() - busyAt > BUSY_PAUSE_MS) lookUpChats([session])
  return titleOf(title, session) ?? (session && openingOf(session))
}

function modelShares(session: SessionSummary): SessionRow['byModel'] {
  const output = sessionBillableOutput(session).byModel
  return Object.fromEntries(Object.entries(session.modelBreakdown).map(([model, { costUSD, tokens }]) =>
    [model, { cost: costUSD, tokens: tokens.inputTokens + (output[model] ?? 0) + tokens.cacheReadInputTokens + tokens.cacheCreationInputTokens }]))
}

/// What a list needs to name and find a session: the opening prompt of one without a title, its branches, the project
/// as the Overview calls it, and what each of its models cost. `rows` must be the exact `aggregateSessions(projects)` output.
export function describeSessions(rows: SessionRow[], projects: ProjectSummary[], placeOf: (project: ProjectSummary) => SessionRow['place']): SessionRow[] {
  const sessions = projects.flatMap(project => { const place = placeOf(project); return project.sessions.map(session => ({ session, place })) })
  const idOf = (row: SessionRow) => [row.provider, row.project, row.sessionId].join('\0'), copies = new Map<string, number>()
  for (const row of rows) copies.set(idOf(row), (copies.get(idOf(row)) ?? 0) + 1)
  lookUpChats(sessions.map(({ session }) => session))
  return rows.map((row, i) => {
    const { session, place } = sessions[i]!
    const title = titleOf(row.title, session), opening = title ? undefined : openingOf(session)
    const branches = [...new Set(session.turns.flatMap(turn => turn.gitBranch ? [turn.gitBranch] : []))]
    return { ...row, title: title ?? '', ...(opening ? { opening } : {}), ...(branches.length ? { branches } : {}), ...(place ? { place } : {}), ...(copies.get(idOf(row))! > 1 && session.source ? { account: session.source.id } : {}), byModel: modelShares(session) }
  })
}

/// The runs of each pull request with the row of the session list they are in, its name, and whether its cost is a
/// guess. A helper is part of the session that started it there.
export function nameRuns(pulls: PrRow[], sessions: ReturnType<typeof foldedSessionRows>): PrRow[] {
  const idOf = (session: { provider?: string; project?: string; sessionId?: string }) => [session.provider, session.project, session.sessionId].join('\0')
  const rows = new Map(sessions.flatMap(row => [row, ...row.subagents ?? []].map(one => [idOf(one), row])))
  const names = new Map<string, string | undefined>()
  return pulls.map(pull => ({
    ...pull,
    runList: pull.runList.map(run => {
      const row = rows.get(idOf(run))
      if (!row) return run
      const { sessionId, provider, project } = row, id = idOf(row)
      if (!names.has(id)) names.set(id, sessionName(row.title, row.summary.sessions.find(session => session.sessionId === sessionId)))
      const name = names.get(id)
      return { ...run, sessionId, provider, project, ...(name ? { name } : {}), ...(row.isEstimated ? { estimated: true as const } : {}) }
    }),
  }))
}
