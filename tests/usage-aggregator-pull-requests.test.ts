import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const { buildPrAttribution } = vi.hoisted(() => ({ buildPrAttribution: vi.fn() }))
vi.mock('../src/sessions-report.js', async orig => {
  const actual = await orig<typeof import('../src/sessions-report.js')>()
  buildPrAttribution.mockImplementation(actual.buildPrAttribution)
  return { ...actual, buildPrAttribution }
})

import { buildMenubarPayloadForRange } from '../src/usage-aggregator.js'
import { getDateRange } from '../src/cli-date.js'
import { loadPricing } from '../src/models.js'

describe('buildMenubarPayloadForRange pullRequests option', () => {
  beforeAll(async () => { await loadPricing() })
  beforeEach(() => { buildPrAttribution.mockClear() })

  it('does not build the pull request list when it is switched off', async () => {
    const payload = await buildMenubarPayloadForRange(getDateRange('today'), { provider: 'all', optimize: false, timeline: false, pullRequests: false })
    expect(buildPrAttribution).not.toHaveBeenCalled()
    expect(payload.current).not.toHaveProperty('pullRequests')
  })

  it('builds it by default', async () => {
    await buildMenubarPayloadForRange(getDateRange('today'), { provider: 'all', optimize: false, timeline: false })
    expect(buildPrAttribution).toHaveBeenCalledTimes(1)
  })
})
