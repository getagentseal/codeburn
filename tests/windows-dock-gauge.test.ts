import { describe, expect, it, vi } from 'vitest'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))

import { gaugeFor, gaugeLabel, type QuotaWindow } from '../windows/src/lib/quota'

const NOW = Date.parse('2027-01-15T08:00:00Z')
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString()
const row = (label: string, usedPct: number, resetIn?: number): QuotaWindow =>
  ({ label, usedPct, ...(resetIn === undefined ? {} : { resetsAt: at(resetIn) }) })
const label = (windows: QuotaWindow[], readMinutesAgo = 0) =>
  gaugeLabel(gaugeFor(windows, NOW - readMinutesAgo * 60_000, NOW), NOW)

describe('the ring of the Windows dock', () => {
  it('shows a full 5-hour limit in place of a week at 42%', () => {
    const windows = [row('5-hour', 100, 48), row('Weekly', 42, 4000)]
    expect(gaugeFor(windows, NOW, NOW)).toEqual({ kind: 'full', window: windows[0], until: NOW + 48 * 60_000 })
    expect(label(windows)).toBe('48m')
    expect(label([row('5-hour', 99.6, 48), row('Weekly', 42)])).toBe('42%')
  })

  it.each([[0.2, '1m'], [48.9, '48m'], [59.5, '59m'], [60, '1h'], [61, '2h'], [134, '3h'], [23 * 60 + 1, '1d'], [25 * 60, '2d']])(
    'writes a wait of %s minutes as %s', (wait, expected) => {
      expect(label([row('5-hour', 100, wait)])).toBe(expected)
    })

  it('waits for the last of several full limits', () => {
    expect(label([row('5-hour', 100, 48), row('Weekly', 100, 3 * 24 * 60)])).toBe('3d')
  })

  it('says Full when the reset time is missing, unreadable or already past at the reading', () => {
    expect(label([row('5-hour', 100), row('Weekly', 42)])).toBe('Full')
    expect(label([{ label: '5-hour', usedPct: 100, resetsAt: 'soon' }, row('Weekly', 42)])).toBe('Full')
    expect(label([row('5-hour', 100, -5), row('Weekly', 42)], 1)).toBe('Full')
  })

  it('is unknown once the limit has reset after the reading', () => {
    expect(gaugeFor([row('5-hour', 100, -1), row('Weekly', 42)], NOW - 3 * 60_000, NOW)).toEqual({ kind: 'unknown' })
    expect(label([row('5-hour', 100, -1), row('Weekly', 100, 48)], 3)).toBe('48m')
    expect(label([])).toBe('--')
  })

  it('counts a model limit only for the group on the ring', () => {
    expect(label([row('Weekly', 42), row('Weekly · Opus', 100, 48)])).toBe('42%')
    expect(label([row('5-hour', 100, 48), row('Weekly · Opus', 0)])).toBe('48m')
    expect(label([row('Gemini Models · Weekly limit', 42), row('Gemini Models · Five hour limit', 100, 48)])).toBe('48m')
    expect(label([row('Gemini Models · Weekly limit', 42), row('Claude and GPT models · Five hour limit', 100, 48)])).toBe('42%')
  })

  it('counts a full allowance, short limits with unusual names, and no model that looks like one', () => {
    for (const name of ['Monthly usage limit · 5 / 5 credits', 'Monthly usage limit · 5 / 5 credits · limit reached', '90-min', '30-day', 'Daily', '10-minute', 'Rate Limit']) {
      expect(label([row('Weekly', 42), row(name, 100, 48)])).toBe('48m')
    }
    expect(label([row('Weekly', 42), row('Model-mini · Weekly', 100, 48)])).toBe('42%')
  })

  it('is not stretched by a full model that resets later', () => {
    expect(label([row('Weekly', 100, 24 * 60), row('Weekly · Opus', 100, 5 * 24 * 60)])).toBe('1d')
    expect(label([row('Weekly', 100, 24 * 60), row('Weekly · Opus', 100)])).toBe('1d')
  })

  it('waits for the first model when every model is full', () => {
    expect(label([row('large', 100, 1200), row('small', 100, 120)])).toBe('2h')
    expect(label([row('large', 100), row('small', 100, 120)])).toBe('2h')
    expect(label([row('large', 100, 1200), row('small', 10)])).toBe('20h')
    expect(label([row('large', 100, 1200), row('small', 100, -1)], 3)).toBe('--')
    expect(label([row('Premium requests', 100), row('Chat', 0)])).toBe('Full')
  })

  it('does not wait while a pool still has room', () => {
    expect(label([row('Monthly', 100, 600), row('Auto', 100, 600), row('On-demand', 20)])).toBe('100%')
    expect(label([row('Monthly', 100, 600), row('Auto', 100, 600), row('On-demand', 100, 600)])).toBe('10h')
    expect(label([row('Monthly', 100, 600), row('Something new', 10)])).toBe('10h')
    expect(label([row('Monthly', 100, -1), row('On-demand', 20)], 3)).toBe('--')
  })

  it('gives no wait for a full model while the tool itself has room', () => {
    expect(label([row('5-hour', 20), row('Model · Weekly', 100, 600)])).toBe('100%')
  })
})
