// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { clearPolledMemo } from '../hooks/usePolled'
import type { DateRange, Period } from '../lib/types'
import { useCheck, useLinesCheck } from './check'

const mocks = vi.hoisted(() => ({ getYield: vi.fn(), getSavedYield: vi.fn(), stopYield: vi.fn(async () => true), getLines: vi.fn(), getSavedLines: vi.fn(), stopLines: vi.fn(async () => {}), onProgress: vi.fn(() => () => {}) }))
vi.mock('../lib/ipc', async orig => ({ ...await orig<typeof import('../lib/ipc')>(), codeburn: mocks }))

const NOW = new Date(2026, 11, 22, 12)
const report = (name: string, end = '2026-12-22T12:00:00') => ({ name, period: { label: '', start: '2026-12-16T00:00:00', end } })
const kept = (name: string, at: Date) => ({ at: at.toISOString(), report: report(name) })
const settle = () => act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve() })
type View = { period: Period; provider?: string; range?: DateRange | null }

async function show(first: View) {
  const { result, rerender } = renderHook(({ period, provider = 'all', range = null }: View) => useCheck(period, provider, range), { initialProps: first })
  await settle()
  const said = () => [(result.current.report as unknown as { name: string } | null)?.name ?? null, result.current.running, result.current.old]
  return { said, now: () => result.current, turn: async (next: View) => { rerender(next); await settle() }, ask: async () => { act(() => result.current.request()); await settle() } }
}

beforeEach(() => {
  clearPolledMemo()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  mocks.getSavedYield.mockResolvedValue(null)
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.resetAllMocks(); mocks.stopYield.mockResolvedValue(true); mocks.stopLines.mockResolvedValue(undefined); mocks.onProgress.mockReturnValue(() => {}) })

describe('a kept check', () => {
  it('is an earlier one until these days are asked for again', async () => {
    mocks.getSavedYield.mockResolvedValue(kept('saved', new Date(2026, 11, 20, 10, 12)))
    mocks.getYield.mockResolvedValue(report('new'))
    const view = await show({ period: 'week' })
    expect(view.said()).toEqual(['saved', false, true])
    expect(view.now().at).toBe(new Date(2026, 11, 20, 10, 12).getTime())
    await view.ask()
    expect(view.said()).toEqual(['new', false, false])
  })

  it('is read once for a view, and again after the settings changed', async () => {
    mocks.getSavedYield.mockImplementation(async (period: string) => period === 'week' ? kept('week', NOW) : null)
    const view = await show({ period: 'week' })
    await view.turn({ period: '30days' })
    expect(view.said()).toEqual([null, false, false])
    await view.turn({ period: 'week' })
    expect(view.said()[0]).toBe('week')
    expect(mocks.getSavedYield).toHaveBeenCalledTimes(2)
    mocks.getSavedYield.mockResolvedValue(kept('other project', NOW))
    act(() => clearPolledMemo())
    await view.turn({ period: 'week' })
    expect(view.said()[0]).toBe('other project')
  })

  it('of before a change of the settings does not count when it arrives after it', async () => {
    let late: (value: unknown) => void = () => {}
    mocks.getSavedYield.mockImplementationOnce(() => new Promise(done => { late = done }))
    const view = await show({ period: 'week' })
    mocks.getSavedYield.mockResolvedValue(kept('new project', NOW))
    act(() => clearPolledMemo())
    await view.turn({ period: 'week' })
    expect(view.said()[0]).toBe('new project')
    late(kept('old project', NOW))
    await settle()
    expect(view.said()[0]).toBe('new project')
  })

  it('of "today" or "this month" is not about a later one', async () => {
    mocks.getSavedYield.mockResolvedValue(kept('yesterday', new Date(2026, 11, 21, 18)))
    const view = await show({ period: 'today' })
    expect(view.said()[0]).toBeNull()
    await view.turn({ period: 'month' })
    expect(view.said()[0]).toBe('yesterday')
    mocks.getSavedYield.mockResolvedValue(kept('november', new Date(2026, 10, 30, 18)))
    await view.turn({ period: 'month', provider: 'codex' })
    expect(view.said()[0]).toBeNull()
  })

  it('is missed without a word where none can be read', async () => {
    mocks.getSavedYield.mockRejectedValue(new Error('No handler registered'))
    const view = await show({ period: 'week' })
    expect(view.said()).toEqual([null, false, false])
  })
})

describe('a running check', () => {
  it('goes on behind another view, and its answer is only found where it was asked for', async () => {
    let done: (value: unknown) => void = () => {}
    mocks.getYield.mockImplementationOnce(() => new Promise(resolve => { done = resolve }))
    const view = await show({ period: 'week' })
    await view.ask()
    await view.turn({ period: '30days' })
    expect(view.said()).toEqual([null, false, false])
    await view.turn({ period: 'week', provider: 'codex' })
    done(report('week'))
    await settle()
    expect(view.said()).toEqual([null, false, false])
    await view.turn({ period: 'week' })
    expect(view.said()).toEqual(['week', false, false])
    expect(mocks.stopYield).not.toHaveBeenCalled()
  })

  it('is finished before the next one starts', async () => {
    const done: Array<(value: unknown) => void> = []
    mocks.getYield.mockImplementation(() => new Promise(resolve => { done.push(resolve) }))
    const view = await show({ period: 'week' })
    await view.ask()
    await view.turn({ period: '30days' })
    await view.ask()
    expect(view.said()[1]).toBe(true)
    expect(mocks.getYield).toHaveBeenCalledTimes(1)
    done[0](report('week'))
    await settle()
    expect(mocks.getYield).toHaveBeenLastCalledWith('30days', 'all')
    expect(view.said()).toEqual([null, true, false])
    done[1](report('month'))
    await settle()
    expect(view.said()).toEqual(['month', false, false])
    await view.turn({ period: 'week' })
    expect(view.said()).toEqual(['week', false, false])
  })

  it('is stopped where it was asked for, and leaves the others alone', async () => {
    mocks.getYield.mockImplementation(() => new Promise(() => {}))
    const view = await show({ period: 'week' })
    await view.ask()
    await view.turn({ period: '30days' })
    await view.ask()
    act(() => view.now().stop())
    expect(view.said()[1]).toBe(false)
    expect(mocks.stopYield).not.toHaveBeenCalled()
    await view.turn({ period: 'week' })
    expect(view.said()[1]).toBe(true)
    act(() => view.now().stop())
    expect(view.said()[1]).toBe(false)
    expect(mocks.stopYield).toHaveBeenCalledTimes(1)
  })
})

describe('the lines', () => {
  const lines = async () => {
    const { result } = renderHook(() => useLinesCheck())
    await settle()
    return { said: () => [(result.current.report as unknown as { name: string } | null)?.name ?? null, result.current.old, result.current.looking], at: () => result.current.at, ask: async () => { act(() => result.current.request()); await settle() } }
  }

  it('of an earlier run are an earlier check, with its day, until they are counted again', async () => {
    mocks.getSavedLines.mockResolvedValue(kept('saved', new Date(2026, 11, 20, 10, 12)))
    mocks.getLines.mockResolvedValue(report('new'))
    const view = await lines()
    expect([view.said(), view.at()]).toEqual([['saved', true, false], new Date(2026, 11, 20, 10, 12).getTime()])
    await view.ask()
    expect([view.said(), view.at()]).toEqual([['new', false, false], NOW.getTime()])
    vi.setSystemTime(new Date(2026, 11, 23, 8))
    cleanup()
    expect((await lines()).said()).toEqual(['new', true, false])
  })

  it('of before a change of the settings do not count when they arrive after it', async () => {
    let late: (value: unknown) => void = () => {}
    mocks.getSavedLines.mockImplementationOnce(() => new Promise(done => { late = done }))
    const view = await lines()
    expect(view.said()).toEqual([null, false, true])
    mocks.getSavedLines.mockResolvedValue(kept('new project', NOW))
    act(() => clearPolledMemo())
    await settle()
    late(kept('old project', NOW))
    await settle()
    expect(view.said()).toEqual(['new project', true, false])
  })
})
