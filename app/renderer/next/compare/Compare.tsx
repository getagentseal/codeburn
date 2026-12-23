import type { ComponentProps } from 'react'

import { Compare } from '../../sections/Compare'
import { PeriodCompare } from '../../sections/PeriodCompare'
import type { Ways } from '../overview/open'

export type CompareProps = ComponentProps<typeof Compare> & Pick<ComponentProps<typeof PeriodCompare>, 'onInspectContribution'> & {
  /** Two models, or two periods. Each keeps its own place in the history and its own shortcut. */
  view: 'compare' | 'periods'
  ways: Ways
}

export function ComparePage({ view, ways: _ways, onInspectContribution, ...props }: CompareProps) {
  return view === 'periods'
    ? <PeriodCompare provider={props.provider} refreshToken={props.refreshToken} ready={props.ready} onInspectContribution={onInspectContribution} />
    : <Compare {...props} />
}
