import { expect, it, vi } from 'vitest'

const world = vi.hoisted(() => ({ codeburn: undefined as undefined | Record<string, (...args: unknown[]) => Promise<unknown>>, invoke: vi.fn() }))
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: (_: string, bridge: typeof world.codeburn) => { world.codeburn = bridge } },
  ipcRenderer: { invoke: world.invoke, on: vi.fn(), removeListener: vi.fn(), send: vi.fn() },
}))

it('hands the page everything that is said about where an answer came from, and the bare answer when nothing is', async () => {
  await import('./preload')
  const from = { source: 'logs', reason: 'filling', asOf: '2026-12-24T13:00:00.000Z', held: true }
  world.invoke.mockResolvedValueOnce({ ok: true, value: [1], ...from }).mockResolvedValueOnce({ ok: true, value: [2] })
  expect(await world.codeburn!.getModels!('week', 'all', false)).toEqual({ answer: [1], ...from })
  expect(await world.codeburn!.getModels!('week', 'all', false)).toEqual([2])
})
