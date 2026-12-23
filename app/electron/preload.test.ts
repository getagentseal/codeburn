// @vitest-environment node
import { expect, it, vi } from 'vitest'

const { invoke, exposed } = vi.hoisted(() => ({ invoke: vi.fn(async (_channel: string, ..._args: unknown[]) => ({ ok: true, value: null })), exposed: {} as Record<string, Record<string, unknown>> }))
vi.mock('electron', () => ({
  app: { name: 'CodeBurn', whenReady: () => Promise.resolve(), on: () => {}, quit: () => {}, getPath: () => '/none', getVersion: () => '0' },
  BrowserWindow: class {}, dialog: {}, ipcMain: { handle: () => {} }, shell: {},
  Menu: { buildFromTemplate: (template: unknown) => template, setApplicationMenu: () => {} },
  contextBridge: { exposeInMainWorld: (name: string, bridge: Record<string, unknown>) => { exposed[name] = bridge } },
  ipcRenderer: { invoke, on: () => {}, removeListener: () => {} },
}))

import { createBridgeHandlers } from './main'
import './preload'

it('gives the pages a way to reach every handler', () => {
  for (const method of Object.values(exposed['codeburn']!)) if (typeof method === 'function') void method(() => {})
  const reached = new Set(invoke.mock.calls.map(([channel]) => channel))
  expect(Object.keys(createBridgeHandlers()).filter(channel => !reached.has(channel))).toEqual([])
})

it('passes on which tools are turned off', async () => {
  await (exposed['codeburn']!['watchLimits'] as (disabled: string[]) => Promise<unknown>)(['kimi'])
  expect(invoke).toHaveBeenLastCalledWith('codeburn:watchLimits', ['kimi'])
})

it('asks for the limit history, and passes on the amount of a budget', async () => {
  const bridge = exposed['codeburn'] as Record<string, (...args: unknown[]) => Promise<unknown>>
  await bridge['getLimitHistory']!()
  expect(invoke).toHaveBeenLastCalledWith('codeburn:getLimitHistory')
  await bridge['setPlan']!('custom', 'codex', 60)
  expect(invoke).toHaveBeenLastCalledWith('codeburn:setPlan', 'custom', 'codex', 60)
})
