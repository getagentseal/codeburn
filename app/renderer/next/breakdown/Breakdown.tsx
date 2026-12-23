import type { ComponentProps } from 'react'

import { Models } from '../../sections/Models'
import { SpendContent } from '../../sections/Spend'
import type { Ways } from '../overview/open'

export type BreakdownProps = ComponentProps<typeof SpendContent> & {
  /** The page stands where Spend and Models stood, and opens on what that one split by. */
  view: 'spend' | 'models'
  ways: Ways
}

export function BreakdownPage({ view, ways, overview, ...props }: BreakdownProps) {
  return view === 'models' ? <Models {...props} onNavigate={ways.go} /> : <SpendContent {...props} overview={overview} />
}
