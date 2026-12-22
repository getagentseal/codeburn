import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const { getQuota } = vi.hoisted(() => ({ getQuota: vi.fn(async (_options?: object) => []) }))
vi.mock('./quota', () => ({ getQuota, quotaService: {} }))
vi.mock('electron', () => ({
  app: { name: 'CodeBurn', whenReady: () => Promise.resolve(), on: () => {}, quit: () => {}, getPath: () => '/none', getVersion: () => '0' },
  BrowserWindow: class {}, dialog: {}, ipcMain: { handle: () => {} }, powerMonitor: {}, shell: {},
  Menu: { buildFromTemplate: (template: unknown) => template, setApplicationMenu: () => {} },
}))

import { createBridgeHandlers } from './main'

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
