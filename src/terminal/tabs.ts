/// The pages with their names and keys, in the order of the tab bar.

import type { PageId } from './state.js'

export const TABS: Array<{ page: PageId; name: string; key: string }> = [
  { page: 'overview', name: 'Overview', key: 'w' },
  { page: 'live', name: 'Live', key: 'i' },
  { page: 'sessions', name: 'Sessions', key: 's' },
  { page: 'breakdown', name: 'Breakdown', key: 'e' },
  { page: 'plans', name: 'Plans', key: 'l' },
  { page: 'optimize', name: 'Optimize', key: 'o' },
  { page: 'compare', name: 'Compare', key: 'c' },
]
