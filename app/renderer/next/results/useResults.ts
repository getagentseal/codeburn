import { usePolled } from '../../hooks/usePolled'
import { codeburn } from '../../lib/ipc'
import { localDateKey } from '../../lib/period'
import type { ResultsJson } from '../../lib/types'

const SLOW_MS = 5 * 60_000

export const resultsMemoKey = (now = new Date()) => `results|${localDateKey(now).slice(0, 7)}`

export function useResults(refreshToken: number, ready: boolean) {
  const memoKey = resultsMemoKey()
  return usePolled<ResultsJson>(() => codeburn.getResults(), [refreshToken, memoKey], { enabled: ready, memoKey, cadence: { slowMs: SLOW_MS } })
}
