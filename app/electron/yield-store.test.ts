// @vitest-environment node
import { chmodSync, mkdtempSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { name: 'CodeBurn', whenReady: () => Promise.resolve(), on: () => {}, quit: () => {} },
  BrowserWindow: class {},
  dialog: { showOpenDialog: vi.fn() },
  ipcMain: { handle: () => {} },
  Menu: { buildFromTemplate: (template: unknown) => template, setApplicationMenu: () => {} },
  shell: { openExternal: vi.fn() },
}))

import { createBridgeHandlers } from './main'
import { readYield, writeYield } from './yield-store'

const dirs: string[] = []
const tempDir = () => { const dir = mkdtempSync(join(tmpdir(), 'codeburn-yield-')); dirs.push(dir); return dir }
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); vi.useRealTimers() })

function bridge(stateDir: string | undefined, spawnCli: (args: string[]) => Promise<unknown>, appVersion = '1.0') {
  const handlers = createBridgeHandlers({ spawnCli: vi.fn(spawnCli), spawnCliAction: vi.fn(async () => ({ ok: true, stdout: '', stderr: '', code: 0 })), resolveCodeburnPath: () => '/bin/codeburn', getQuota: vi.fn(), stateDir, appVersion } as unknown as Parameters<typeof createBridgeHandlers>[0])
  return { check: handlers['codeburn:getYield']!, saved: handlers['codeburn:getSavedYield']!, project: handlers['codeburn:setTransientProject']! }
}

describe('the last answer of a git check', () => {
  it('is there after a restart, with the moment it was given', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-22T16:40:00Z'))
    const dir = tempDir()
    expect(await bridge(dir, async () => ({ details: [1] })).check('week', 'all')).toEqual({ ok: true, value: { details: [1] } })
    vi.setSystemTime(new Date('2026-12-23T09:00:00Z'))
    expect(await bridge(dir, async () => null).saved('week', 'all')).toEqual({ ok: true, value: { at: '2026-12-22T16:40:00.000Z', report: { details: [1] } } })
  })

  it('answers only the very same view', async () => {
    const dir = tempDir(), { check, saved, project } = bridge(dir, async () => ({ details: [] })), range = { from: '2026-12-01', to: '2026-12-07' }
    await check('week', 'claude', range)
    const none = { ok: true, value: null }
    expect(await saved('week', 'claude')).toEqual(none)
    expect(await saved('week', 'all', range)).toEqual(none)
    expect(await saved('week', 'claude', { ...range, to: '2026-12-08' })).toEqual(none)
    expect((await saved('week', 'claude', range) as { value: unknown }).value).not.toBeNull()
    await project('/work/api')
    expect(await saved('week', 'claude', range)).toEqual(none)
  })

  it('files an answer under the project that was asked about, not the one chosen since', async () => {
    const dir = tempDir()
    let answer = (_: unknown) => {}
    const { check, saved, project } = bridge(dir, () => new Promise(resolve => { answer = resolve }))
    const running = check('week', 'all')
    await project('/work/api')
    answer({ details: [] })
    await running
    expect(await saved('week', 'all')).toEqual({ ok: true, value: null })
    await project(null)
    expect((await saved('week', 'all') as { value: unknown }).value).not.toBeNull()
  })

  it('is not written for a check that failed, and not read by another version of the app', async () => {
    const dir = tempDir()
    await bridge(dir, async () => { throw new Error('no git') }).check('week', 'all')
    expect(await bridge(dir, async () => null).saved('week', 'all')).toEqual({ ok: true, value: null })
    await bridge(dir, async () => ({ details: [] })).check('week', 'all')
    expect(await bridge(dir, async () => null, '1.1').saved('week', 'all')).toEqual({ ok: true, value: null })
    expect(await bridge(undefined, async () => null).saved('week', 'all')).toEqual({ ok: true, value: null })
  })

  it.skipIf(process.platform === 'win32')('is private to the user, also after an older app wrote it readable by others', () => {
    const dir = tempDir(), file = join(dir, 'yield-results.json'), mode = (path = file) => statSync(path).mode & 0o777
    const saved = { scope: 'a', at: 'x', appVersion: '1', report: { i: 1 } }
    writeYield(dir, saved)
    expect(mode()).toBe(0o600)
    chmodSync(file, 0o644)
    expect(readYield(dir, 'a', '1')).toEqual(saved)
    expect(mode()).toBe(0o600)
    chmodSync(file, 0o644)
    writeFileSync(`${file}.tmp`, '', { mode: 0o644 })
    writeYield(dir, saved)
    expect(mode()).toBe(0o600)
    // Not through a link: that would change the rights of whatever it points at.
    renameSync(file, join(dir, 'other'))
    chmodSync(join(dir, 'other'), 0o644)
    symlinkSync(join(dir, 'other'), file)
    expect(readYield(dir, 'a', '1')).toEqual(saved)
    expect(mode(join(dir, 'other'))).toBe(0o644)
  })

  it('keeps the last six views and survives a broken file', () => {
    const dir = tempDir()
    for (let i = 0; i < 8; i++) writeYield(dir, { scope: `v${i}`, at: 'x', appVersion: '1', report: { i } })
    expect(readYield(dir, 'v1', '1')).toBeNull()
    expect(readYield(dir, 'v2', '1')!.report).toEqual({ i: 2 })
    writeFileSync(join(dir, 'yield-results.json'), '{"half":')
    expect(readYield(dir, 'v7', '1')).toBeNull()
  })
})
