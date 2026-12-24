import { useEffect, useSyncExternalStore } from 'react'

import { codeburn, normalizeCliError } from '../lib/ipc'
import type { CliError, SessionDrillRow, SessionFacts, SessionWhy, WhyPrWork, WhyTurn } from '../lib/types'
import { onPolledMemoClear } from './usePolled'

// What the session page has read stays for this run of the app, so a session that is opened again is there at once. It holds
// text of the session and is never written to disk.
const KEPT = 10
const NO_PR_WORK: WhyPrWork = { opened: [], reviewRuns: [], reviewCost: 0 }
/** The prompt the page opens by itself is asked for first. */
const PR_WORK_AFTER_MS = 300

type Held = {
  /** The figures of the row it was asked for. With others it is asked again, and the old answer stays on screen until then. */
  seen: string
  /** What answers find it by. Those to an entry that was given up are dropped. */
  asked: object
  facts: SessionFacts | null
  why: SessionWhy | null
  error: CliError | null
  prWork: WhyPrWork | CliError | null
  prompts: ReadonlyMap<number, WhyTurn>
  failed: ReadonlyMap<number, CliError>
}

const held = new Map<string, Held>()
const flying = new Set<string>()
let version = 0
const listeners = new Set<() => void>()

function changed(): void {
  version++
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

// Other settings make other figures.
onPolledMemoClear(() => {
  held.clear()
  flying.clear()
  changed()
})

function ask<T>(id: string, what: string, answer: () => Promise<T>, done: (old: Held, value: T) => Partial<Held>, failed: (old: Held, error: CliError) => Partial<Held>): void {
  const asked = held.get(id)?.asked
  const key = `${id} ${what}`
  if (!asked || flying.has(key)) return
  flying.add(key)
  const settle = (next: (old: Held) => Partial<Held>) => {
    const old = held.get(id)
    if (old?.asked !== asked) return
    flying.delete(key)
    held.set(id, { ...old, ...next(old) })
    changed()
  }
  answer().then(value => settle(old => done(old, value)), error => settle(old => failed(old, normalizeCliError(error))))
}

const partial = (why: SessionWhy) => why.turns.some(turn => turn.later)

function askPrWork(id: string): void {
  const now = held.get(id)
  if (!now?.why || now.why.prWork || !partial(now.why) || now.prWork && !('kind' in now.prWork)) return
  ask(id, 'pr-work', () => codeburn.getSessionWhy(id, 'pr-work'), (_, prWork) => ({ prWork: prWork ?? NO_PR_WORK }), (_, prWork) => ({ prWork }))
}

function pageCame(old: Held, why: SessionWhy): Partial<Held> {
  const before = new Map(old.why?.turns.map(turn => [turn.i, JSON.stringify(turn)]))
  const same = new Set(why.turns.filter(turn => old.prompts.has(turn.i) && before.get(turn.i) === JSON.stringify(turn)).map(turn => turn.i))
  return { why, error: null, facts: null, prompts: new Map([...old.prompts].filter(([i]) => same.has(i))), failed: new Map() }
}

function openSession(row: SessionDrillRow): void {
  const id = row.sessionId
  const seen = [row.endedAt, row.calls, row.cost].join(' ')
  const old = held.get(id)
  const again = old !== undefined && !old.error
  held.delete(id)
  held.set(id, again ? { ...old, seen } : { seen, asked: {}, facts: null, why: null, error: null, prWork: null, prompts: new Map(), failed: new Map() })
  if (!again) for (const key of flying) if (key.startsWith(id + ' ')) flying.delete(key)
  for (const oldest of held.keys()) if (held.size > KEPT) held.delete(oldest)
  changed()
  if (again && old.seen === seen) return askPrWork(id)
  if (!old?.why) ask(id, 'stored', () => codeburn.getSessionWhy(id, 'stored'), (_, facts) => ({ facts }), () => ({}))
  // An answer that is on screen is not taken away because the new one failed.
  ask(id, 'page', () => codeburn.getSessionWhy(id), (now, why) => {
    setTimeout(() => askPrWork(id), PR_WORK_AFTER_MS)
    return { ...pageCame(now, why), prWork: null }
  }, (now, error) => (now.why ? {} : { error }))
}

function askPrompt(id: string, n: number): void {
  const fails = (old: Held, error: CliError) => ({ failed: new Map(old.failed).set(n, error) })
  ask(id, `prompt ${n}`, () => codeburn.getSessionWhy(id, n),
    (old, turn) => turn ? { prompts: new Map(old.prompts).set(n, turn) } : fails(old, { kind: 'nonzero', message: '' }), fails)
}

export type SessionReading = Pick<Held, 'facts' | 'why' | 'error'> & {
  /** Undefined while it is worked out. */
  prWork: WhyPrWork | CliError | null | undefined
  /** The opened prompt with its steps, null while they are read. */
  prompt: WhyTurn | CliError | null
}

export function useSessionWhy(row: SessionDrillRow, openTurn: number | null): SessionReading {
  useSyncExternalStore(subscribe, () => version)
  const id = row.sessionId
  const now = held.get(id)
  const missing = now === undefined
  useEffect(() => { openSession(row) }, [id, missing])

  const turn = now?.why?.turns.find(x => x.i === openTurn)
  const prompt = turn?.later ? now!.prompts.get(turn.i) : turn
  const wanted = turn && !prompt ? turn.i : null
  useEffect(() => { if (wanted !== null) askPrompt(id, wanted) }, [id, wanted])

  const why = now?.why ?? null
  return {
    facts: now?.facts ?? null, why, error: now?.error ?? null,
    prWork: why?.prWork ?? now?.prWork ?? (why && partial(why) ? undefined : null),
    prompt: prompt ?? (turn && now!.failed.get(turn.i)) ?? null,
  }
}
