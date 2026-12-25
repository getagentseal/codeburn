/** Where an answer came from and how old it is, as the resident server says in the frame around it. */
export type AnswerSource = {
  source: 'database' | 'logs'
  /** Why the logs answered a question the database takes. One word of the server's fixed list. */
  reason?: string
  /** ISO time of the data. */
  asOf: string
  /** macOS lets nobody into some folder of the user before they have answered. */
  held?: true
  /** Names the state of the database an answer was read from. For whoever joins answers, not for the page. */
  state?: string
}

const sources = new WeakMap<object, AnswerSource>()

/** The source in a frame, or nothing for a server that does not name one. */
export function readSource(frame: unknown): AnswerSource | undefined {
  if (!frame || typeof frame !== 'object') return undefined
  const { source, reason, asOf, state, held } = frame as Record<string, unknown>
  if (source !== 'database' && source !== 'logs') return undefined
  if (typeof asOf !== 'string' || Number.isNaN(Date.parse(asOf))) return undefined
  const waits = held === true && { held: true as const }
  return source === 'logs' && typeof reason === 'string' && /^[\w-]{1,40}$/.test(reason) ? { source, reason, asOf, ...waits } : { source, asOf, ...(typeof state === 'string' && { state }), ...waits }
}

/** Keeps the source beside a payload, never in it. It goes when the payload goes. */
export function withSource<T>(payload: T, source: AnswerSource | undefined): T {
  if (source && payload && typeof payload === 'object') sources.set(payload, source)
  return payload
}

export function sourceOf(payload: unknown): AnswerSource | undefined {
  return payload && typeof payload === 'object' ? sources.get(payload) : undefined
}

/** Whether answers to be shown as one tell of one state of the data. Those of the logs are each as new as their moment. */
export function sameState(all: ReadonlyArray<AnswerSource | undefined>): boolean {
  return !all.some(from => from?.source === 'database') || all.every(from => from?.source === 'database' && from.state === all[0]!.state)
}

const weight = (from: AnswerSource): number => from.source === 'database' ? 0 : from.reason ? 2 : 1

/** One source for several answers shown together: the logs when one of them came from the logs, and the oldest time.
 *  Nothing when one of them has no source. */
export function joinSources(all: ReadonlyArray<AnswerSource | undefined>): AnswerSource | undefined {
  let joined: AnswerSource | undefined
  for (const next of all) {
    if (!next) return undefined
    if (!joined) { joined = next; continue }
    const asOf = Date.parse(next.asOf) < Date.parse(joined.asOf) ? next.asOf : joined.asOf
    joined = { ...(weight(next) > weight(joined) ? next : joined), asOf, ...((next.held || joined.held) && { held: true }) }
  }
  if (joined) delete (joined = { ...joined }).state
  return joined
}
