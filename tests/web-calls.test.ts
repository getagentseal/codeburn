import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { dirname, join, resolve } from 'path'
import { pathToFileURL } from 'url'

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import * as cli from '../app/electron/cli.js'
import { OPEN_CALLS } from '../app/renderer/web/calls.js'
import { createWebCalls, withoutWords, type Tool } from '../src/web-calls.js'
import { setHome } from './setup/home.js'

const share = { status: async () => ({ sharing: false, always: false, pending: [], peers: 0 }) } as never
const FREE = { project: [] as string[], exclude: [] as string[] }
const reader = (project: string | null = null) => ({ full: false, project }), holder = (project: string | null = null) => ({ full: true, project })
const quiet = () => {}

let home: string
beforeAll(async () => { home = await mkdtemp(join(tmpdir(), 'codeburn-web-calls-')) })
afterAll(async () => { await cli.shutdownAll(); await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) })
beforeEach(() => { setHome(home); process.env['CODEBURN_CACHE_DIR'] = join(home, '.cache', 'codeburn') })

const PROJECTS = [
  { name: 'api', path: '/code/api', cost: 5, calls: 9, checkouts: [{ path: '/code/api', cost: 3 }, { path: '/code/api-next', cost: 2 }] },
  { name: 'client', path: '/code/client', cost: 7, calls: 9 },
]
function made(scope = FREE, answer: (args: string[]) => unknown = () => []) {
  const asked: string[][] = [], quota = vi.fn(async () => [{ provider: 'claude' }])
  const tool = { spawnCli: async (args: string[]) => { asked.push(args); return args[0] === 'report' ? { projects: PROJECTS } : answer(args) }, spawnCliAction: async () => ({ ok: true, stdout: '', stderr: '' }), stopYield: quiet, resolveCodeburnPath: () => null, getQuota: quota } as unknown as Tool
  return { asked, quota, calls: createWebCalls({ tool, share, scope, version: '1' }) }
}

describe('the projects a visitor may see', () => {
  it('asks for the project of each visitor, also when two ask at once', async () => {
    const { asked, calls } = made()
    await Promise.all([calls.answer('getSessions', ['week', 'all'], holder('/code/api'), quiet), calls.answer('getSessions', ['week', 'all'], holder(), quiet), calls.answer('getSessions', ['week', 'all'], reader('/code/client'), quiet)])
    const picked = asked.filter(args => args[0] === 'sessions').map(args => args.filter(arg => arg.startsWith('--project')).join())
    expect(picked.sort()).toEqual(['', '--project==/code/api', '--project==/code/client'])
  })

  it('keeps the projects of the command for every visitor', async () => {
    const { asked, calls } = made({ project: [], exclude: ['client'] })
    for (const visitor of [holder(), reader()]) await calls.answer('getSessions', ['week', 'all'], visitor, quiet)
    expect(asked.filter(args => args[0] === 'sessions')).toEqual([0, 1].map(() => expect.arrayContaining(['--exclude=client'])))
  })

  it('names no project that is left out to somebody without the key, and says only that there is one', async () => {
    const { calls } = made({ project: [], exclude: ['client', '/code/api-next'] })
    const list = await calls.answer('getUnfilteredProjects', [], reader(), quiet), filter = await calls.answer('getProjectFilter', [], reader(), quiet)
    expect(list).toMatchObject({ value: { projects: [{ name: 'api', cost: 3, checkouts: [{ path: '/code/api' }] }] } })
    expect(JSON.stringify([list, filter])).not.toMatch(/client|api-next/)
    expect(filter).toEqual({ ok: true, value: { project: [], exclude: ['\0'] } })
    expect(await calls.answer('getProjectFilter', [], holder(), quiet)).toEqual({ ok: true, value: { project: [], exclude: ['client', '/code/api-next'] } })
    expect(await calls.answer('getSessions', ['week', 'all'], reader('/code/client'), quiet)).toMatchObject({ ok: false, error: { message: 'invalid project' } })
  })

  it('takes no other project than the one the command was started with', async () => {
    const { calls } = made({ project: ['api'], exclude: [] })
    for (const visitor of [holder('/code/client'), reader('/code/client'), reader('/code/api')]) expect(await calls.answer('getSessions', ['week', 'all'], visitor, quiet)).toMatchObject({ ok: false })
  })

  it.each(['api', '../x', '/code/api\0', ''])('refuses %j as a project', async project => {
    const { asked, calls } = made()
    expect(await calls.answer('getSessions', ['week', 'all'], holder(project), quiet)).toMatchObject({ ok: false, error: { message: 'invalid project' } })
    expect(asked).toEqual([])
  })
})

it('reads the plans only for the key, and shows the others the last reading', async () => {
  const { quota, calls } = made()
  expect(await calls.answer('getQuota', [true], reader(), quiet)).toMatchObject({ ok: false })
  expect(quota).not.toHaveBeenCalled()
  await calls.answer('getQuota', [false], holder(), quiet)
  expect(await calls.answer('getQuota', [true], reader(), quiet)).toEqual({ ok: true, value: [{ provider: 'claude' }] })
  expect(quota).toHaveBeenCalledTimes(1)
})

it('leaves the answer itself as it is, which a page with the key can be waiting for too', () => {
  const answer = Object.freeze([Object.freeze({ sessionId: 'a', title: 'typed', opening: 'typed', identity: Object.freeze({ label: "ann@example.com's Organization" }), row: 'https://example.com/@a/b by ann.lee+x@example.co.uk' })])
  expect(withoutWords(answer)).toEqual([{ sessionId: 'a', title: '', identity: { label: "…'s Organization" }, row: 'https://example.com/@a/b by …' }])
  expect(answer[0]!.title).toBe('typed')
})

it('hides what a run was asked to do, also when its session is unknown', () => {
  expect(withoutWords({ runList: [{ kind: 'subagent', description: 'typed', costUSD: 1, link: 'named' }] })).toEqual({ runList: [{ kind: 'subagent', description: null, costUSD: 1, link: 'named' }] })
})

/// The tool itself over an invented home, asked for everything somebody without the key may have.
describe('what was typed or answered in a session', () => {
  const WORD = 'zebrafish', ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', HELPER = 'agent-a1b2c3d4'
  const now = Date.now(), at = (minutes: number) => new Date(now - minutes * 60_000).toISOString()

  beforeAll(async () => {
    const folder = join(home, '.claude', 'projects', '-code-api'), base = { cwd: '/code/api', gitBranch: 'main', version: '2.0.0' }
    const reply = (id: string, ago: number, content: unknown[], extra: object = {}) => ({ ...base, sessionId: ID, ...extra, type: 'assistant', uuid: id, timestamp: at(ago), message: { id, type: 'message', role: 'assistant', model: id === 'm3' ? 'claude-sonnet-4-6' : 'claude-opus-4-6', content, usage: { input_tokens: 900, output_tokens: 700, cache_read_input_tokens: 30_000, cache_creation_input_tokens: 2_000 } } })
    const prompt = (ago: number, content: unknown, extra: object = {}) => ({ ...base, sessionId: ID, ...extra, type: 'user', uuid: `u${ago}`, timestamp: at(ago), message: { role: 'user', content } })
    const pasted = `${WORD} notes `.repeat(400)
    const lines = [
      { type: 'summary', summary: `${WORD} summary`, leafUuid: 'x' }, { type: 'custom-title', customTitle: `${WORD} title`, sessionId: ID }, { type: 'ai-title', aiTitle: `${WORD} ai title`, sessionId: ID },
      ...[50, 40, 30, 20].flatMap((ago, i) => [
        prompt(ago, `${WORD} please fix this ${i}\n${pasted}`),
        reply(`m${i}`, ago - 1, [{ type: 'thinking', thinking: `${WORD} thought` }, { type: 'text', text: `${WORD} answer` }, { type: 'tool_use', id: `t${i}`, name: 'Bash', input: { command: i ? `echo ${WORD}` : 'gh pr create --title "Add retries" --body-file b.md', description: `${WORD} described` } }, { type: 'tool_use', id: `e${i}`, name: 'Edit', input: { file_path: '/code/api/a.ts', old_string: WORD, new_string: WORD } }, { type: 'tool_use', id: `a${i}`, name: 'Task', input: { description: `${WORD} review of #12`, prompt: `${WORD} do it`, subagent_type: 'Explore' } }]),
        prompt(ago - 2, [{ type: 'tool_result', tool_use_id: `t${i}`, content: i ? `${WORD} output` : 'https://github.com/acme/api/pull/12' }, { type: 'tool_result', tool_use_id: `a${i}`, content: `${WORD} found` }]),
        ...(i ? [] : [{ type: 'pr-link', sessionId: ID, prNumber: 12, prUrl: 'https://github.com/acme/api/pull/12', prRepository: 'acme/api', timestamp: at(ago - 3) }]),
      ]),
    ]
    await mkdir(join(folder, ID, 'subagents'), { recursive: true })
    await writeFile(join(folder, `${ID}.jsonl`), lines.map(line => JSON.stringify(line)).join('\n') + '\n')
    const side = { isSidechain: true, agentId: HELPER.slice(6) }
    await writeFile(join(folder, ID, 'subagents', `${HELPER}.jsonl`), [prompt(29, `${WORD} do it`, side), reply('h1', 28, [{ type: 'text', text: `${WORD} found` }], side)].map(line => JSON.stringify(line)).join('\n') + '\n')
    await writeFile(join(folder, ID, 'subagents', `${HELPER}.meta.json`), JSON.stringify({ agentType: 'Explore', description: `${WORD} review of #12` }))
    // The same block at the start of five sessions is something to save.
    for (let i = 0; i < 5; i++) await writeFile(join(folder, `bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeee${i}.jsonl`), [prompt(600 + i, pasted), reply(`p${i}`, 599 + i, [{ type: 'text', text: `${WORD} answer` }])].map(line => JSON.stringify({ ...line, sessionId: `bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeee${i}` })).join('\n') + '\n')
    // A client's project that is left out, with a session still running, and what was changed there.
    const hidden = join(home, '.claude', 'projects', '-code-axolotl-client'), away = { cwd: '/code/axolotl-client', gitBranch: 'axolotl/branch', sessionId: 'cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee' }
    await mkdir(hidden, { recursive: true })
    await writeFile(join(hidden, `${away.sessionId}.jsonl`), [prompt(9, 'go', away), reply('c1', 8, [{ type: 'text', text: 'done' }], away)].map(line => JSON.stringify(line)).join('\n') + '\n')
    const settings = join(home, '.config', 'codeburn'), login = (letter: string, label: string, ago: number) => ({ accountHash: letter.repeat(12), orgHash: letter.repeat(12), label, observedAt: at(ago), configDir: join(home, '.claude') })
    await mkdir(join(settings, 'actions'), { recursive: true })
    await writeFile(join(settings, 'identity-log.v1.json'), JSON.stringify({ version: 1, labels: {}, entries: [login('a', "ann@corp.example's Organization", 40_000), login('b', "bob@corp.example's Organization", 45)] }))
    await writeFile(join(settings, 'actions', 'journal.jsonl'), JSON.stringify({ id: 'act-1', at: at(1440 * 6), kind: 'claude-md-rule', findingId: 'x', description: 'Add a rule to /code/axolotl-client/CLAUDE.md', changes: [{ path: '/code/axolotl-client/CLAUDE.md', backup: null, op: 'edit', afterHash: 'x' }], status: 'applied' }) + '\n')
    // The one process that stays, as in the command, but of the source.
    await writeFile(join(home, 'cli.mjs'), `import ${JSON.stringify(pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href)}\nprocess.argv[1] = ${JSON.stringify(resolve('src/cli.ts'))}\nawait import(${JSON.stringify(pathToFileURL(resolve('src/cli.ts')).href)})\n`)
  })

  it('is counted by kind for the key, also for the beginning of an id as in codeburn context', async () => {
    const { calls } = made(), context = async (id: string) => (await calls.answer('getContext', ['claude', id], holder(), quiet) as { value: { used: number; parts: Array<{ id: string; now: number }> } | null }).value
    const whole = await context(ID)
    expect(whole).toMatchObject({ used: 33_600, compactions: 0 })
    expect(whole!.parts.filter(part => part.now > 0).map(part => part.id)).toEqual(['results', 'calls', 'replies', 'prompts'])
    expect(await context(ID.slice(0, 8))).toEqual(whole)
    expect(await context('deadbeef')).toBeNull()
  })

  const today = at(0).slice(0, 10), days = { from: at(1440 * 3).slice(0, 10), to: today }, earlier = { from: at(1440 * 9).slice(0, 10), to: at(1440 * 4).slice(0, 10) }, span = ['week', 'all']
  const args: Record<typeof OPEN_CALLS[number], unknown[]> = {
    getQuota: [], getOverview: [...span, null, null, false, null, true, true], getPlans: ['week'], getActReport: [], getModels: span, getSessions: span, getSessionsContributions: span, getSessionParts: [ID, ...span],
    getCompareModels: span, getCompare: [...span, 'Opus 4.6', 'Sonnet 4.6'], getPeriodCompare: [days, earlier, 'all'], getPeriodCompareSessions: [days, earlier, 'all', 'project', 'api'], getCompareCohortModels: span, getCompareCohort: [...span, 'Opus 4.6', 'Sonnet 4.6'],
    getSavedYield: span, getSavedLines: [], getResults: [], getBreakdown: span, getSpendFlow: span, getBranchSpend: span, getOptimizeReport: span, getOptimizeSnapshot: span,
    getDevices: ['week'], getProjectFilter: [], getUnfilteredProjects: [], getLanguage: [],
  }
  const real = (scope = FREE) => {
    process.env['CODEBURN_BUNDLED_CLI'] = join(home, 'cli.mjs')
    process.env['CODEBURN_NODE_BIN'] = process.execPath
    cli.startServe()
    return createWebCalls({ tool: { ...cli, getQuota: async () => [] } as unknown as Tool, share, scope, version: '1' })
  }

  it('reaches nobody without the key', async () => {
    const calls = real()
    await calls.answer('getQuota', [], holder(), quiet)
    const told: Record<string, unknown> = {}, withKey: string[] = [], failures: string[] = []
    let whole = ''
    for (const name of OPEN_CALLS) {
      const [open, full] = [await calls.answer(name, args[name], reader(), quiet), await calls.answer(name, args[name], holder(), quiet)]
      if (!full.ok) failures.push(`${name}: ${full.error.message}`)
      whole += JSON.stringify(full)
      if (JSON.stringify(full).includes(WORD)) withKey.push(name)
      if (JSON.stringify(open).toLowerCase().includes(WORD)) told[name] = open
    }
    expect(told).toEqual({})
    // The same answers hold it for the key, so the invented session has what it takes.
    expect(withKey).toEqual(expect.arrayContaining(['getSessions', 'getOverview', 'getBreakdown', 'getOptimizeReport']))
    expect(whole).toMatch(/"runList":\[\{[^\]]*zebrafish/)
    expect(failures).toEqual([])
  }, 90_000)

  it.each([['its name', 'axolotl-client'], ['its folder', '/code/axolotl-client']])('says nothing of a project left out by %s, nor whose accounts there are', async (_, exclude) => {
    const all = real(), calls = real({ project: [], exclude: [exclude] }), told: Record<string, string> = {}, shown: string[] = []
    const asks: Array<[name: string, args: unknown[]]> = [...OPEN_CALLS.map((name): [string, unknown[]] => [name, args[name]]),
      ['getOverview', span], ['getCompare', [...span, 'none', 'nobody']], ['getCompareCohort', [...span, 'none', 'nobody']], ['getSessions', ['week', 'all', { from: '2020-01-01', to: '2020-01-02' }]]]
    for (const [name, given] of asks) {
      const open = JSON.stringify(await calls.answer(name, given, reader(), quiet))
      const found = /.{0,60}(axolotl|corp\.example).{0,60}/i.exec(open)
      if (found) told[name] = found[0]
      if (/axolotl/.test(JSON.stringify(await all.answer(name, given, holder(), quiet)))) shown.push(name)
    }
    expect(told).toEqual({})
    expect(shown).toEqual(expect.arrayContaining(['getOverview', 'getBreakdown', 'getActReport', 'getSessions']))
    const whole = JSON.stringify(await all.answer('getBreakdown', span, holder(), quiet))
    expect(whole).toContain('ann@corp.example')
    expect(JSON.stringify(await all.answer('getOverview', args.getOverview, holder(), quiet))).toMatch(/"liveSessions":.*axolotl/)
  }, 90_000)
})

describe('a visitor without the key', () => {
  it('is not told why something could not be read, which can name a folder', async () => {
    const { calls } = made(FREE, () => { throw Object.assign(new Error('codeburn: no project matches /code/client'), { kind: 'nonzero' }) })
    expect(JSON.stringify(await calls.answer('getSessions', ['week', 'all'], reader(), quiet))).not.toContain('client')
    expect(await calls.answer('getSessions', ['week', 'all'], holder(), quiet)).toMatchObject({ ok: false, error: { message: expect.stringContaining('/code/client') } })
  })

  it('gets a project whose folder is named after an email, without the email', async () => {
    const { asked, calls } = made()
    PROJECTS.push({ name: 'app', path: '/cloud/Drive-ann@corp.example/app', cost: 1, calls: 1 })
    try {
      const list = await calls.answer('getUnfilteredProjects', [], reader(), quiet) as { value: { projects: Array<{ path: string }> } }, { path } = list.value.projects.at(-1)!
      expect(path).toBe('/cloud/…/app')
      expect(await calls.answer('getSessions', ['week', 'all'], reader(path), quiet)).toMatchObject({ ok: true })
      expect(asked.at(-1)).toContain('--project==/cloud/Drive-ann@corp.example/app')
    } finally { PROJECTS.pop() }
  })

  it('gets the scan that is there, and starts no new one because it asks for that', async () => {
    let scans = 0
    const { calls } = made(FREE, args => args[0] === 'status' ? (scans++, { optimize: { findingCount: 0, savingsUSD: 0, topFindings: [] } }) : [])
    const ask = (visitor: ReturnType<typeof reader>) => calls.answer('getOptimizeSnapshot', ['month', 'all', null, null, null, 0], visitor, quiet)
    expect(await ask(holder())).toMatchObject({ ok: true, value: { scope: expect.stringContaining('--period') } })
    expect(await ask(reader())).toEqual({ ok: true, value: expect.not.objectContaining({ scope: expect.anything() }) })
    expect(scans).toBe(1)
    await ask(holder())
    expect(scans).toBe(2)
  })

  it('does not make the one with the key wait behind everything the others ask', async () => {
    const order: string[] = [], open: Array<() => void> = []
    const { calls } = made(FREE, args => new Promise(done => { order.push(args.join(' ')); open.push(() => done([])) }))
    const asks = Array.from({ length: 12 }, (_, i) => calls.answer('getSessions', ['week', 'all', { from: `2026-01-${10 + i}`, to: '2026-02-01' }], reader(), quiet))
    await vi.waitFor(() => expect(order.length).toBeGreaterThan(0))
    const own = calls.answer('getModels', ['week', 'all', false], holder(), quiet)
    await vi.waitFor(() => expect(order.some(one => one.startsWith('models'))).toBe(true))
    expect(order.length).toBeLessThanOrEqual(3)
    // All of them get their answer in the end.
    const timer = setInterval(() => { while (open.length) open.pop()!() }, 5)
    try { expect((await Promise.all([own, ...asks])).every(answer => answer.ok)).toBe(true) } finally { clearInterval(timer) }
  })
})
