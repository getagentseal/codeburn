import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMenubarSettler, SERVE_PROGRESSIVE_ENV } from '../src/serve.js'

const MiB = 1024 * 1024
const poll = ['status', '--format', 'menubar-json', '--provider', 'all', '--period', 'today', '--no-optimize']

describe('settling the full-answer menubar child', () => {
  afterEach(() => { vi.unstubAllEnvs() })

  it('settles the first answer without opting in to partial results, then only on substantial growth', () => {
    vi.stubEnv(SERVE_PROGRESSIVE_ENV, undefined)
    const schedule = vi.fn()
    let heap = 300 * MiB
    const settle = createMenubarSettler(schedule, () => heap)

    settle(poll)
    expect(schedule).toHaveBeenCalledTimes(1)
    for (const mb of [100, 300, 400, 555]) {
      heap = mb * MiB
      settle(poll)
    }
    expect(schedule).toHaveBeenCalledTimes(1)

    heap = 556 * MiB
    settle(['status', '--format=menubar-json', '--day', '2026-05-01'])
    settle(poll)
    expect(schedule).toHaveBeenCalledTimes(2)
  })

  it('leaves other formats and the progressive client on their own paths', () => {
    const schedule = vi.fn()
    const settle = createMenubarSettler(schedule)
    vi.stubEnv(SERVE_PROGRESSIVE_ENV, '0')
    settle(['status', '--format', 'json'])
    settle(['status'])
    settle(['report', '--format', 'json'])
    expect(schedule).not.toHaveBeenCalled()
    vi.stubEnv(SERVE_PROGRESSIVE_ENV, '1')
    settle(poll)
    expect(schedule).not.toHaveBeenCalled()
    vi.stubEnv(SERVE_PROGRESSIVE_ENV, '0')
    settle(poll)
    expect(schedule).toHaveBeenCalledOnce()
  })
})
