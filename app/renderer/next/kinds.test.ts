import { describe, expect, it } from 'vitest'

import { KIND_COLORS, kindName, KINDS } from './kinds'
import { costParts, HELPERS } from './sessions/why'
import { whySample } from './sessions/sample'

describe('what tokens are paid for', () => {
  it('has the order, the names and the colors of Breakdown in a session too, and no two alike', () => {
    const why = whySample()
    why.turns[0]!.parts.webSearch = 1
    const parts = costParts(why.turns).filter(part => !part.hatched)
    expect(parts.map(({ name, color }) => [name, color])).toEqual([...KINDS.map(kind => [kindName(kind), KIND_COLORS[kind]]), ['Helpers', HELPERS]])
    expect(new Set(parts.map(part => part.color)).size).toBe(parts.length)
  })
})
