import { describe, expect, it } from 'vitest'

import { DEFAULT_USAGE_TIMEOUT_MS, usageTimeoutMs } from '../../src/sharing/client.js'

describe('usage request timeout', () => {
  it('uses a 60 second default for slow cold scans', () => {
    expect(usageTimeoutMs(undefined)).toBe(60_000)
    expect(DEFAULT_USAGE_TIMEOUT_MS).toBe(60_000)
  })

  it('accepts a positive integer override', () => {
    expect(usageTimeoutMs('120000')).toBe(120_000)
  })

  it.each(['', 'not-a-number', '0', '-1', '1.5'])('rejects invalid override %j', raw => {
    expect(usageTimeoutMs(raw)).toBe(DEFAULT_USAGE_TIMEOUT_MS)
  })
})
