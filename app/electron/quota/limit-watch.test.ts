import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { LimitWatch } from './limit-watch'

const MIN = 60_000
beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

describe('LimitWatch', () => {
  it('reads nothing until a page has said which tools are turned off', async () => {
    const read = vi.fn(async () => undefined)
    const watch = new LimitWatch(read)
    for (const nothing of [undefined, null, 'claude']) watch.follow(nothing)
    await vi.advanceTimersByTimeAsync(120 * MIN)
    expect(read).not.toHaveBeenCalled()
  })

  it('reads after a minute and then every 30, always leaving out what is turned off by then', async () => {
    const read = vi.fn(async (_disabled: string[]) => undefined)
    const watch = new LimitWatch(read)
    watch.follow(['kimi'])
    expect(read).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(MIN)
    watch.follow(['kimi', 'codex', 7])
    await vi.advanceTimersByTimeAsync(29 * MIN)
    expect(read).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(MIN)
    watch.follow([])
    await vi.advanceTimersByTimeAsync(30 * MIN)
    expect(read.mock.calls).toEqual([[['kimi']], [['kimi', 'codex']], [[]]])
    watch.follow(['zcode'])
    expect([watch.isOff('zcode'), watch.isOff('kimi')]).toEqual([true, false])
  })

  it('goes on after a read that failed', async () => {
    const read = vi.fn(async () => { throw new Error('offline') })
    new LimitWatch(read).follow([])
    await vi.advanceTimersByTimeAsync(61 * MIN)
    expect(read).toHaveBeenCalledTimes(3)
  })
})
