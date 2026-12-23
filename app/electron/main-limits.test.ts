import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const { getQuota, quotaService } = vi.hoisted(() => ({ getQuota: vi.fn(async (_options?: object) => []), quotaService: { onFresh: null as ((fresh: FreshQuota[]) => void) | null } }))
vi.mock('./quota', () => ({ getQuota, quotaService }))
vi.mock('electron', () => ({
  app: { name: 'CodeBurn', whenReady: () => Promise.resolve(), on: () => {}, quit: () => {}, getPath: () => '/none', getVersion: () => '0' },
  BrowserWindow: class {}, dialog: {}, ipcMain: { handle: () => {} }, powerMonitor: {}, shell: {},
  Menu: { buildFromTemplate: (template: unknown) => template, setApplicationMenu: () => {} },
}))

import { createBridgeHandlers, keepLimitHistory } from './main'
import type { FreshQuota } from './quota/limit-history'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

it('reads the limits by itself, gently, and never a tool a page said is off', async () => {
  const handlers = createBridgeHandlers()
  await vi.advanceTimersByTimeAsync(60 * 60_000)
  expect(getQuota).not.toHaveBeenCalled()

  await handlers['codeburn:watchLimits']!(['kimi'])
  await vi.advanceTimersByTimeAsync(60_000)
  expect(getQuota.mock.calls).toEqual([[{ disabled: ['kimi'], background: true }]])

  getQuota.mockClear()
  await handlers['codeburn:getQuota']!(false, ['codex'])
  expect(getQuota.mock.calls.flat()).toEqual([expect.not.objectContaining({ background: true })])
  await vi.advanceTimersByTimeAsync(30 * 60_000)
  expect(getQuota).toHaveBeenLastCalledWith({ disabled: ['codex'], background: true })
})

it('writes what the services answered to the history, except tools turned off', async () => {
  vi.useRealTimers()
  const folder = await mkdtemp(path.join(tmpdir(), 'main-limits-'))
  const answer = (provider: 'codex' | 'kimi'): FreshQuota => {
    const primary = { label: 'Weekly', percent: 0.4, resetsAt: null }
    return { at: Date.now(), quota: { provider, connection: 'connected', primary, details: [primary], planLabel: null, footerLines: [] } }
  }
  const handlers = createBridgeHandlers()
  await handlers['codeburn:watchLimits']!(['kimi'])
  expect(await handlers['codeburn:getLimitHistory']!()).toEqual({ ok: true, value: null })
  keepLimitHistory(folder)
  quotaService.onFresh!([answer('codex'), answer('kimi')])
  await vi.waitFor(async () => {
    const { series } = JSON.parse(await readFile(path.join(folder, 'limit-history.json'), 'utf8')) as { series: Array<{ provider: string; readings: Array<{ usedFraction: number }> }> }
    expect(series.map(s => [s.provider, s.readings.map(r => r.usedFraction)])).toEqual([['codex', [0.4]]])
  })
  expect(await handlers['codeburn:getLimitHistory']!()).toMatchObject({ ok: true, value: [{ provider: 'codex', window: 'Weekly' }] })
  await rm(folder, { recursive: true, force: true })
})
