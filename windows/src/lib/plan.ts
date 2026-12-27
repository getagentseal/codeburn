/// Claude subscription usage as returned by the Rust `plan_usage` command. It keeps what each
/// window ended at one cycle earlier, which the quota rows of the CLI do not have.

type PlanWindow = {
  key: 'five_hour' | 'seven_day' | 'seven_day_opus' | 'seven_day_sonnet' | string
  label: string
  percent: number
  resets_at: string | null
  previous_final: number | null
}

export type PlanUsage =
  | { state: 'ok'; tier: string; raw_tier: string | null; windows: PlanWindow[]; fetched_at: string }
  | { state: 'no_credentials' }
  | { state: 'failed'; message: string }

/// The label the CLI gives each of these windows.
const QUOTA_LABELS: Record<string, string> = {
  five_hour: '5-hour',
  seven_day: 'Weekly',
  seven_day_opus: 'Weekly · Opus',
  seven_day_sonnet: 'Weekly · Sonnet',
}

export type LastCycle = Record<string, number>

/// What each window ended at in the cycle before this one, by the CLI's label.
export function lastCycleOf(usage: PlanUsage): LastCycle {
  if (usage.state !== 'ok') return {}
  return Object.fromEntries(usage.windows.flatMap(({ key, previous_final }) =>
    previous_final !== null && QUOTA_LABELS[key] ? [[QUOTA_LABELS[key], previous_final]] : []))
}
