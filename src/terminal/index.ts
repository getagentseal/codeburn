/// The new terminal screens, still behind a switch: `CODEBURN_NEW=1 codeburn`.

import type { DateRange } from '../types.js'
import { App } from './app.js'
import { dayKey, dayMonth, weekday } from './draw/numbers.js'
import type { PeriodId } from './state.js'

export type OpenOptions = {
  period: Exclude<PeriodId, 'custom'>
  provider: string
  project: string[]
  exclude: string[]
  exactProject: boolean
  refreshSeconds: number
  /// A day or range from the command line.
  range?: DateRange | null
}

const SHORTEST_REFRESH = 60

function rangeName({ start, end }: DateRange): string {
  const years = start.getFullYear() !== new Date().getFullYear() || end.getFullYear() !== start.getFullYear()
  const name = (date: Date): string => dayMonth(date) + (years ? ` ${date.getFullYear()}` : '')
  return dayKey(start) === dayKey(end) ? `${weekday(start)} ${name(start)}` : `${name(start)} to ${name(end)}`
}

export function openTerminal({ period, provider, project, exclude, exactProject, refreshSeconds, range }: OpenOptions): Promise<void> {
  const custom = range ? { from: dayKey(range.start), to: dayKey(range.end), name: rangeName(range) } : null
  return App.open({ period: custom ? 'custom' : period, scope: { provider, project, exclude, exactProject, custom, refreshSeconds: refreshSeconds > 0 ? Math.max(SHORTEST_REFRESH, refreshSeconds) : 0 } })
}
