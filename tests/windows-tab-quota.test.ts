import { describe, expect, it, vi } from 'vitest'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))

import { EMPTY_QUOTA, tabSummaries, tabSummary, type QuotaState } from '../windows/src/lib/quota'

const login = (id: string, usedPct?: number) => ({
  id, name: id, available: usedPct !== undefined, windows: usedPct === undefined ? [] : [{ label: 'Monthly', usedPct }],
})
const quota = (...providers: ReturnType<typeof login>[]) => ({ ...EMPTY_QUOTA, providers } as unknown as QuotaState)
const ids = (state: QuotaState, tab: string) => tabSummaries(state, tab).map(summary => summary.id)

describe('the limits behind one Windows tab', () => {
  it('shows the Grok Build login that is signed in, whichever it is', () => {
    expect(ids(quota(login('cursor', 82), login('grok')), 'grok')).toEqual(['cursor'])
    expect(ids(quota(login('cursor'), login('grok', 10)), 'grok')).toEqual(['grok'])
  })

  it('shows both when both are, and the fuller one on the tab', () => {
    const both = quota(login('cursor', 20), login('grok', 90))
    expect(ids(both, 'grok')).toEqual(['cursor', 'grok'])
    expect(tabSummary(both, 'grok')?.id).toBe('grok')
  })

  it('asks for one sign-in when neither is, and leaves other tabs as they were', () => {
    expect(ids(quota(login('cursor'), login('grok')), 'grok')).toEqual(['cursor'])
    expect(ids(quota(login('codex')), 'codex')).toEqual(['codex'])
    expect(tabSummary(quota(login('codex', 5)), 'kimi')).toBeNull()
  })
})
