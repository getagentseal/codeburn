// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'

import { sourceOf } from '../../electron/answer-source'

async function load(bridge: unknown) {
  vi.resetModules()
  ;(window as unknown as { codeburn?: unknown }).codeburn = bridge
  return import('./ipc')
}

afterEach(() => { delete (window as unknown as { codeburn?: unknown }).codeburn })

describe('codeburn', () => {
  it('hands on the payload alone and keeps where it came from beside it', async () => {
    const rows = [{ model: 'a' }]
    const getModels = vi.fn(async (..._: unknown[]) => ({ answer: rows, source: 'logs', reason: 'filling', asOf: '2026-12-23T13:03:00.000Z' }))
    // contextBridge freezes what it exposes.
    const { codeburn } = await load(Object.freeze({ getModels, platform: 'darwin' }))
    const { sourceOf: sourceBeside } = await import('../../electron/answer-source')
    const answer = await codeburn.getModels('week', 'all', true)
    expect(answer).toBe(rows)
    expect(getModels).toHaveBeenCalledWith('week', 'all', true)
    expect(sourceBeside(answer)).toEqual({ source: 'logs', reason: 'filling', asOf: '2026-12-23T13:03:00.000Z' })
    expect(codeburn.platform).toBe('darwin')
  })

  it('changes nothing for a server that names no source', async () => {
    const payload = { current: { cost: 3 } }
    const failure = { kind: 'timeout', message: 'slow' }
    const { codeburn } = await load({ getOverview: async () => payload, getAudit: () => Promise.reject(failure), telemetryTrack: vi.fn() })
    expect(await codeburn.getOverview('today', 'all')).toBe(payload)
    expect(sourceOf(payload)).toBeUndefined()
    await expect(codeburn.getAudit('today', 'all')).rejects.toBe(failure)
    expect(codeburn.getOptimizeSnapshot).toBeUndefined()
  })

  it('loads without a bridge', async () => {
    expect((await load(undefined)).codeburn).toBeUndefined()
  })
})
