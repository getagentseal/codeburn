import type { IdentityLog } from './identity.js'
import type { originLookup } from './origins.js'
import type { LiveSnapshot } from './live.js'
import type { FastReaders } from './fast/index.js'
import type { PageQuestion } from './session-page.js'
import { AsyncLocalStorage } from 'node:async_hooks'
import type { DateRange, ProjectSummary } from '../types.js'
import type { DailyCache } from '../daily-cache.js'

/** One request, one SQLite read transaction. No global switch or fallback. */
export interface UsageSnapshot {
  projects(range?: DateRange, provider?: string, includeAggregateOnly?: boolean): ProjectSummary[]
  identityLog(): IdentityLog | null
  live(): LiveSnapshot
  history(): DailyCache
  origin: ReturnType<typeof originLookup>
  branchOrigin(projectId: string): string | null
  agentDescription(sessionId: string): string
  corrections(ids?: ReadonlySet<string>, range?: DateRange): Map<string, number>
  /** Answers read from the stored sums. Only a resident server offers them, and only while the store is filled and current. */
  fast?: FastReaders
  /** The page of one session. Undefined when this cannot open it. */
  page?(id: string, question: PageQuestion): Promise<unknown>
  /** The request is answered and its connection closed. What was started for it and still runs reads the logs. */
  closed?: boolean
}

const snapshots = new AsyncLocalStorage<UsageSnapshot>()
export function currentUsageSnapshot(): UsageSnapshot | undefined {
  const snapshot = snapshots.getStore()
  return snapshot?.closed ? undefined : snapshot
}
export function withUsageSnapshot<T>(snapshot: UsageSnapshot, fn: () => T): T {
  return snapshots.run(snapshot, fn)
}
