// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createBridgeHandlers } from './bridge-handlers'
import { CliError } from './cli'

const dirs: string[] = []
const tempDir = () => { const dir = mkdtempSync(join(tmpdir(), 'codeburn-results-')); dirs.push(dir); return dir }
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

type Spawn = (args: string[], opts?: { onStderr?: (chunk: string) => void }) => Promise<unknown>
function bridge(spawnCli: Spawn, more: Record<string, unknown> = {}) {
  const spawn = vi.fn(spawnCli)
  const handlers = createBridgeHandlers({ spawnCli: spawn, spawnCliAction: vi.fn(), resolveCodeburnPath: () => '/bin/codeburn', getQuota: vi.fn(), scopeProjectFilter: () => ({ project: [], exclude: [] }), ...more } as unknown as Parameters<typeof createBridgeHandlers>[0])
  return { ask: async (name: string, ...args: unknown[]) => await handlers[`codeburn:${name}`]!(...args) as { ok: boolean; value: any }, argvs: () => spawn.mock.calls.map(([args]) => args) }
}
const filter = { scopeProjectFilter: () => ({ project: ['work'], exclude: ['secret'] }) }

describe('the check of lines still on main', () => {
  it('follows the saved project filter and not the project picked in the bar', async () => {
    const { ask, argvs } = bridge(async () => ({}), filter)
    await ask('setTransientProject', '/work/api')
    await ask('getLines')
    expect(argvs()).toEqual([['lines', '--format', 'json', '--project=work', '--exclude=secret']])
  })

  it('keeps its last answer apart from those of the other check', async () => {
    const stateDir = tempDir(), { ask } = bridge(async args => ({ from: args[0] }), { stateDir })
    expect(await ask('getSavedLines')).toEqual({ ok: true, value: null })
    await ask('getLines')
    for (let i = 0; i < 7; i++) await ask('getYield', 'week', 'all', { from: `2026-12-0${i + 1}`, to: '2026-12-09' })
    expect((await ask('getSavedLines')).value).toEqual({ at: expect.stringMatching(/^2\d{3}-/), report: { from: 'lines' } })
    expect((await bridge(async () => null, { stateDir, ...filter }).ask('getSavedLines')).value).toBeNull()
  })

  it('sends on how far it is, and nothing about the sessions read before', async () => {
    const emitProgress = vi.fn()
    const { ask } = bridge(async (_, opts) => {
      for (const event of [{ kind: 'providers', providers: ['claude'] }, { kind: 'tick', provider: 'claude', done: 1, total: 2 }, { kind: 'tick', provider: 'lines', done: 3, total: 12 }]) opts?.onStderr?.(`CODEBURN_PROGRESS ${JSON.stringify(event)}\n`)
      return {}
    }, { emitProgress })
    await ask('getLines')
    expect(emitProgress.mock.calls).toEqual([[{ kind: 'tick', provider: 'lines', done: 3, total: 12 }]])
  })
})

describe('what the Results page reads', () => {
  const answer = (args: string[]) => ({ current: { calls: 4, pullRequests: { rows: [args.length] }, cost: 9 }, overview: { firstDay: '2026-05-04', months: [['2026-12', args.some(arg => arg.startsWith('--project')) ? 'some' : 'all', 1, 0]] }, history: { daily: [1] } })
  const whole = ['status', '--format', 'menubar-json', '--period', 'lifetime', '--no-timeline', '--no-optimize', '--overview']

  it('is one answer over all time, and only the parts it draws', async () => {
    const { ask, argvs } = bridge(async args => answer(args))
    expect((await ask('getResults')).value).toEqual({ pullRequests: { rows: [8] }, used: true, firstDay: '2026-05-04', months: [['2026-12', 'all', 1, 0]] })
    expect(argvs()).toEqual([whole])
  })

  it('takes the work of the plans from every project, and the pull requests from those that are not hidden', async () => {
    const { ask, argvs } = bridge(async args => answer(args), filter)
    await ask('setTransientProject', '/work/api')
    expect((await ask('getResults')).value).toMatchObject({ pullRequests: { rows: [10] }, months: [['2026-12', 'all', 1, 0]] })
    expect(argvs()).toEqual([[...whole, '--project=work', '--exclude=secret'], whole])
  })

  it('says that months are unknown when an older command line tool answers, or only the second read fails', async () => {
    const older = bridge(async args => {
      if (args.includes('--overview')) throw new CliError('nonzero', "error: unknown option '--overview'")
      return { current: { calls: 0 }, hydration: { complete: false } }
    })
    expect((await older.ask('getResults')).value).toEqual({ pullRequests: null, used: false, firstDay: null, months: null, hydration: { complete: false } })
    const half = bridge(async args => { if (!args.includes('--project=work')) throw new CliError('timeout', 'slow'); return answer(args) }, filter)
    expect((await half.ask('getResults')).value).toMatchObject({ pullRequests: { rows: [10] }, months: null })
    expect(await bridge(async () => { throw new CliError('nonzero', 'broken') }).ask('getResults')).toMatchObject({ ok: false, error: { message: 'broken' } })
  })
})
