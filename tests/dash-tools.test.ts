import { expect, it } from 'vitest'

import { byTool } from '../dash/src/lib/api'

it('adds up Cursor from a device on an older version with Grok Build', () => {
  expect(byTool({ claude: 1, cursor: 2, 'cursor agent': 3, 'grok build': 4 })).toEqual({ claude: 1, 'grok build': 9 })
})
