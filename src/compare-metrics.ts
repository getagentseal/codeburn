import type { ModelStats, ComparisonRow } from './compare-stats.js'
type MetricDef = {
  section: string
  label: string
  formatFn: ComparisonRow['formatFn']
  higherIsBetter: boolean
  compute: (s: ModelStats) => number | null
}

const METRICS: MetricDef[] = [
  {
    section: 'Performance',
    label: 'One-shot rate',
    formatFn: 'percent',
    higherIsBetter: true,
    compute: (s) => (s.editTurns > 0 ? (s.oneShotTurns / s.editTurns) * 100 : null),
  },
  {
    section: 'Performance',
    label: 'Retry rate',
    formatFn: 'decimal',
    higherIsBetter: false,
    compute: (s) => (s.editTurns > 0 ? s.retries / s.editTurns : null),
  },
  {
    section: 'Performance',
    label: 'Self-correction',
    formatFn: 'percent',
    higherIsBetter: false,
    compute: (s) => (s.totalTurns > 0 ? (s.selfCorrections / s.totalTurns) * 100 : null),
  },
  {
    section: 'Efficiency',
    label: 'Cost / call',
    formatFn: 'cost',
    higherIsBetter: false,
    compute: (s) => (s.calls > 0 ? s.cost / s.calls : null),
  },
  {
    section: 'Efficiency',
    label: 'Cost / edit',
    formatFn: 'cost',
    higherIsBetter: false,
    compute: (s) => (s.editTurns > 0 ? s.editCost / s.editTurns : null),
  },
  {
    section: 'Efficiency',
    label: 'Output tok / call',
    formatFn: 'number',
    higherIsBetter: false,
    compute: (s) => (s.calls > 0 ? Math.round(s.outputTokens / s.calls) : null),
  },
  {
    section: 'Efficiency',
    label: 'Cache hit rate',
    formatFn: 'percent',
    higherIsBetter: true,
    compute: (s) =>
      s.cacheReadTokens + s.cacheWriteTokens === 0
        ? null
        : (s.cacheReadTokens / (s.inputTokens + s.cacheReadTokens + s.cacheWriteTokens)) * 100,
  },
]

export function pickWinner(valueA: number | null, valueB: number | null, higherIsBetter: boolean): ComparisonRow['winner'] {
  if (valueA === null || valueB === null) return 'none'
  if (valueA === valueB) return 'tie'
  if (higherIsBetter) return valueA > valueB ? 'a' : 'b'
  return valueA < valueB ? 'a' : 'b'
}

export function computeComparison(a: ModelStats, b: ModelStats): ComparisonRow[] {
  return METRICS.map((m) => {
    const valueA = m.compute(a)
    const valueB = m.compute(b)
    return {
      section: m.section,
      label: m.label,
      valueA,
      valueB,
      formatFn: m.formatFn,
      winner: pickWinner(valueA, valueB, m.higherIsBetter),
    }
  })
}
