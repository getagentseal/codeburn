import { spawn, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const TRACE = resolve('tests/fixtures/plans/trace-io.mjs')
let home: string
let cache: string
let config: string

function cli(args: string[], extra: Record<string, string> = {}) {
  return spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], {
    cwd: process.cwd(),
    env: { ...process.env, HOME: home, USERPROFILE: home, CODEBURN_CACHE_DIR: cache, TZ: 'UTC', ...extra },
    encoding: 'utf-8',
  })
}

const entry = (account: string, org: string | undefined, plan: string | undefined, at: string, dir: string) =>
  ({ accountHash: account, ...(org ? { orgHash: org } : {}), label: 'Made-up Org', ...(plan ? { plan } : {}), observedAt: at, configDir: join(home, dir) })

async function seed(settings: Record<string, unknown> = {}) {
  await mkdir(config, { recursive: true })
  await mkdir(cache, { recursive: true })
  await writeFile(join(config, 'identity-log.v1.json'), JSON.stringify({
    version: 1,
    labels: {},
    entries: [
      entry('100000000001', 'aaaaaa111111', 'Pro', '2026-03-01T09:00:00Z', '.claude'),
      entry('100000000001', 'aaaaaa111111', 'Max 5x', '2026-07-02T09:00:00Z', '.claude'),
      entry('200000000002', 'bbbbbb222222', 'Team', '2026-08-01T09:00:00Z', 'work'),
      entry('300000000003', 'bbbbbb222222', 'Max\u001b[31m', '2026-08-02T09:00:00Z', 'work2'),
    ],
  }))
  await writeFile(join(cache, 'quota-last-readings.json'), JSON.stringify({ version: 1, readings: { cursor: { at: '2026-12-01T00:00:00Z', plan: 'Pro', windows: [] } } }))
  await writeFile(join(config, 'config.json'), JSON.stringify({ claudeConfigLabels: { aaaaaa100000: 'Home \u001b[2Jbox' }, ...settings }))
}

const readConfigFile = async () => JSON.parse(await readFile(join(config, 'config.json'), 'utf-8'))
type JsonLine = { id: string; provider: string; plan: string | null; state: string; account: { marker: string; label: string } | null; [key: string]: unknown }
const json = () => JSON.parse(cli(['plans', '--format', 'json']).stdout) as { lines: JSON_LINE[]; total: Record<string, number>; unpriced: number; budgets: { id: string }[] }
type JSON_LINE = JsonLine
const lineId = async (find: (l: JsonLine) => boolean) => json().lines.find(find)!.id
const ok = (args: string[]) => {
  const result = cli(args)
  expect(result.status, result.stderr).toBe(0)
  return result.stdout
}
const refused = (args: string[]) => {
  const result = cli(args)
  expect(result.status, result.stdout).toBe(1)
  return result.stderr
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'codeburn-cli-plans-'))
  cache = join(home, 'cache')
  config = join(home, '.config', 'codeburn')
})

afterEach(async () => {
  await rm(home, { recursive: true, force: true })
})

describe('codeburn plans', () => {
  it('L9: reads only its own config and cache folders, and starts no program, socket or fetch', async () => {
    await seed({ currency: { code: 'EUR' }, plans: { claude: { id: 'claude-max', monthlyUsd: 200, setAt: '2026-07-10T10:00:00Z' } } })
    // Logins the command must never open.
    await mkdir(join(home, '.claude'), { recursive: true })
    await writeFile(join(home, '.claude.json'), '{"oauthAccount":{"accountUuid":"00000000-0000-4000-8000-000000000000"}}')
    await writeFile(join(home, '.claude', '.credentials.json'), '{}')
    const trace = join(home, 'trace.jsonl')
    for (const args of [['plans'], ['plans', '--format', 'json']]) {
      await writeFile(trace, '')
      const result = spawnSync(process.execPath, ['--import', TRACE, '--import', 'tsx', 'src/cli.ts', ...args], {
        cwd: process.cwd(),
        env: { ...process.env, HOME: home, USERPROFILE: home, CODEBURN_CACHE_DIR: cache, CODEBURN_TEST_TRACE: trace, TZ: 'UTC' },
        encoding: 'utf-8',
      })
      expect(result.status, result.stderr).toBe(0)
      const touched = (await readFile(trace, 'utf-8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as [string, string])
      // The test's own TypeScript loader talks to its pipe, and a bundled module loads from an inline data: URL.
      const tooling = ([kind, target]: [string, string]) => (kind === 'socket' && target.includes('/tsx-')) || (kind === 'fetch' && target.startsWith('data:'))
      expect(touched.filter(([kind]) => kind !== 'fs').filter(t => !tooling(t))).toEqual([])
      const own = [config, cache].map(dir => resolve(dir))
      // Loading CodeBurn's own code under the test's TypeScript loader reads the checkout and the loader's cache.
      const code = (path: string) => path.toLowerCase().startsWith(process.cwd().toLowerCase()) || path.startsWith(join(tmpdir(), 'tsx'))
      const outside = touched.map(([, path]) => resolve(path)).filter(path => !code(path) && !own.some(dir => path === dir || path.startsWith(dir + '/')))
      expect(outside).toEqual([])
      expect(touched.length).toBeGreaterThan(0)
    }
  }, 60_000)

  it('L11, R27, R28: prints a cleaned table and a JSON form with every field, days beside instants', async () => {
    await seed()
    const table = ok(['plans', '--no-color'])
    expect(table).not.toMatch(/[\u001b\u009b]/)
    expect(table).toContain('Home box')
    expect(table).toContain('ended 2026-03-01')
    expect(table).toContain("list price, in CodeBurn's list since 2026-04-24")
    expect(table).toContain('Total a month, current lines with a known price: 100.00 USD. 3 current lines have no price.')
    const raw = cli(['plans', '--format', 'json']).stdout
    expect(raw + table).not.toContain('Made-up Org')
    expect(raw).not.toMatch(/\\u001b|\\u009b|\u009b/)
    const pro = (JSON.parse(raw).lines as JsonLine[]).find(l => l.plan === 'Pro')
    expect(pro).toEqual({
      id: expect.stringMatching(/^p[0-9a-f]{6}$/), provider: 'claude', account: { marker: 'aaaaaa100000', label: 'Home box' }, plan: 'Pro', planFrom: ['sign-in log'],
      firstSeen: '2026-03-01', lastSeen: '2026-03-01', firstSeenAt: '2026-03-01T09:00:00Z', lastSeenAt: '2026-03-01T09:00:00Z',
      price: { monthly: 20, currency: 'USD', source: 'list price', since: '2026-04-17' }, state: 'ended',
    })
    expect(JSON.parse(raw).lines.map((l: JsonLine) => l.plan)).toContain('Max')
    expect(json().lines.map(l => l.id)).toEqual(JSON.parse(raw).lines.map((l: JsonLine) => l.id))
  }, 60_000)

  it('L18: every line has an id, a line with no account takes typing, and an ended line refuses it', async () => {
    await seed()
    const cursor = await lineId(l => l.provider === 'cursor')
    expect(ok(['plans', '--no-color'])).toContain(cursor)
    ok(['plans', 'price', cursor, '20'])
    expect(json().lines.find(l => l.id === cursor)!.price).toMatchObject({ monthly: 20, source: 'typed by you' })
    const pro = await lineId(l => l.plan === 'Pro')
    expect(refused(['plans', 'price', pro, '10'])).toContain('ended on 2026-03-01. Only something typed earlier can be removed from an ended line.')
    ok(['plans', 'price', 'aaaa', '90', '--currency', 'EUR', '--from', '2026-07-02'])
    expect(json().lines.find(l => l.plan === 'Max 5x')!.price).toMatchObject({ monthly: 90, currency: 'EUR' })
  }, 60_000)

  it('R12: an end date aimed at an ended line is refused instead of landing on the current line', async () => {
    await seed()
    const pro = await lineId(l => l.plan === 'Pro')
    expect(refused(['plans', 'end', pro, '2026-05-01'])).toContain('ended on 2026-03-01')
    expect((await readConfigFile()).planEnds).toBeUndefined()
  }, 60_000)

  it('R30: a marker start that fits more than one account is refused with the matching accounts and their ids', async () => {
    await seed()
    const err = refused(['plans', 'price', 'bbbb', '10'])
    expect(err).toContain('"bbbb" matches more than one account or line:')
    for (const id of json().lines.filter(l => l.account?.marker.startsWith('bbbb')).map(l => l.id)) expect(err).toContain(id)
  }, 60_000)

  it('L4, L7, L12, L13, L20, R29: typed prices and typed list prices', async () => {
    await seed()
    ok(['plans', 'price', 'aaaa', '90', '--currency', 'eur', '--from', '2026-07-02'])
    ok(['plans', 'price', 'cursor', '0'])
    ok(['plans', 'price', 'aaaa', '95', '--currency', 'EUR', '--from', '2099-01-01'])
    expect((await readConfigFile()).accountPrices.map((p: Record<string, unknown>) => [p.provider, p.account, p.plan, p.cents, p.currency])).toEqual([
      ['claude', 'aaaaaa100000', 'Max 5x', 9000, 'EUR'], ['cursor', undefined, 'Pro', 0, 'USD'], ['claude', 'aaaaaa100000', 'Max 5x', 9500, 'EUR'],
    ])
    let out = ok(['plans', '--no-color'])
    expect(out).toContain("price typed by you")
    expect(out).toContain("list price 100.00 USD, in CodeBurn's list since 2026-04-24")
    expect(out).toContain('known price: 90.00 EUR, 0.00 USD. 2 current lines have no price.')
    ok(['plans', 'list-price', 'cursor', '100'])
    expect(json().lines.find(l => l.provider === 'cursor')!.listPrice).toMatchObject({ monthly: 100, source: 'list price typed by you' })
    expect(json().total).toEqual({ EUR: 90, USD: 0 })
    const team = await lineId(l => l.plan === 'Team')
    ok(['plans', 'list-price', team, '30'])
    expect(json().lines.find(l => l.id === team)!.price).toMatchObject({ monthly: 30, source: 'list price typed by you' })
    out = ok(['plans', '--no-color'])
    expect(out).toContain('known price: 30.00 USD, 90.00 EUR. 1 current line has no price.')
    expect(refused(['plans', 'price', 'aaaa', '10', '--currency', 'euro'])).toContain('three-letter code')
    ok(['plans', 'remove-price', 'Home box'])
    ok(['plans', 'remove-list-price', team])
    expect((await readConfigFile()).accountPrices.map((p: { provider: string }) => p.provider)).toEqual(['cursor'])
  }, 120_000)

  it('R24: amounts are strict, stored in cents, and survive another program re-saving the file', async () => {
    await seed()
    for (const bad of ['', '0x10', '1e3', '+5', '1 0', '19.999', '1000000000.01', 'abc', '1e308']) {
      expect(refused(['plans', 'price', 'aaaa', bad])).toContain('Nothing was saved')
    }
    refused(['plans', 'price', 'aaaa', '-5'])
    expect(refused(['plans', 'add', 'claude', 'Seats', '--plan', 'Team', '--price', '20', '--count', '1e10'])).toContain('--count must be a whole number from 1 to 100000')
    expect(refused(['plans', 'budget', 'claude', ''])).toContain('Nothing was saved')
    expect((await readConfigFile()).accountPrices).toBeUndefined()
    ok(['plans', 'price', 'aaaa', '19.99'])
    ok(['plans', 'price', 'cursor', '0.01'])
    ok(['plans', 'add', 'claude', 'Seats', '--plan', 'Team', '--price', '0.10', '--count', '3'])
    const saved = await readConfigFile()
    expect(saved.accountPrices.map((p: { cents: number }) => p.cents)).toEqual([1999, 1])
    await writeFile(join(config, 'config.json'), JSON.stringify(JSON.parse(JSON.stringify(saved)), null, 4))
    expect(json().total).toEqual({ USD: 20.3 })
  }, 120_000)

  it('R25: a typed end and a link follow the plan under any spelling, and not onto a new plan', async () => {
    await seed()
    ok(['plans', 'include', 'cursor', 'aaaa'])
    const log = JSON.parse(await readFile(join(config, 'identity-log.v1.json'), 'utf-8'))
    log.entries.push(entry('100000000001', 'aaaaaa111111', 'max 5X', '2026-09-01T09:00:00Z', '.claude'))
    await writeFile(join(config, 'identity-log.v1.json'), JSON.stringify(log))
    ok(['plans', 'end', 'aaaa', '2099-12-31'])
    expect(json().lines.find(l => l.account?.marker === 'aaaaaa100000' && l.state === 'current')!.endsOn).toBe('2099-12-31')
    ok(['plans', 'remove-end', 'aaaa'])
    expect((await readConfigFile()).planEnds).toBeUndefined()
    expect(json().lines.find(l => l.provider === 'cursor')!.includedIn).toBeDefined()
    log.entries.push(entry('100000000001', 'aaaaaa111111', 'Max 20x', '2026-10-01T09:00:00Z', '.claude'))
    await writeFile(join(config, 'identity-log.v1.json'), JSON.stringify(log))
    const cursor = json().lines.find(l => l.provider === 'cursor')!
    expect(cursor.includedIn).toBeUndefined()
    expect(cursor.inclusionEnded).toMatchObject({ provider: 'claude', on: '2026-09-01' })
  }, 120_000)

  it('R26: parallel typing all takes effect, and bad entries are ignored with one warning and kept', async () => {
    await seed({ accountPrices: { not: 'a list' }, typedPlans: [{ id: 'tbad', provider: 'claude', label: 'x', plan: 'Team', count: 1, from: '2026-01-01', typedAt: 'x', currency: 'USD' }] })
    const listed = cli(['plans', '--format', 'json'])
    expect(listed.status, listed.stderr).toBe(0)
    expect(listed.stderr.trim().split('\n')).toHaveLength(1)
    expect(listed.stderr).toContain('ignoring entries of accountPrices, typedPlans')
    expect(JSON.parse(listed.stdout).total).toEqual({ USD: 100 })
    expect(refused(['plans', 'price', 'aaaa', '5'])).toContain('accountPrices in')
    const runs = await Promise.all(Array.from({ length: 6 }, (_, i) => new Promise<number>(done => {
      const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'plans', 'add', 'claude', `Seat ${i}`, '--plan', 'Team', '--price', '20'], {
        cwd: process.cwd(), env: { ...process.env, HOME: home, USERPROFILE: home, CODEBURN_CACHE_DIR: cache, TZ: 'UTC' }, stdio: 'ignore',
      })
      child.on('exit', code => done(code ?? 1))
    })))
    expect(runs).toEqual([0, 0, 0, 0, 0, 0])
    const saved = await readConfigFile()
    expect(saved.typedPlans).toHaveLength(7)
    expect(saved.typedPlans[0].id).toBe('tbad')
    expect(saved.accountPrices).toEqual({ not: 'a list' })
  }, 120_000)

  it.skipIf(process.platform === 'linux')('R27: claude-accounts add and plans price started together both take effect', async () => {
    await seed()
    const start = (args: string[]) => new Promise<number>(done => {
      const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], {
        cwd: process.cwd(), env: { ...process.env, HOME: home, USERPROFILE: home, CODEBURN_CACHE_DIR: cache, TZ: 'UTC' }, stdio: 'ignore',
      })
      child.on('exit', code => done(code ?? 1))
    })
    const names = Array.from({ length: 5 }, (_, i) => `acct${i}`)
    for (const name of names) await mkdir(join(home, name), { recursive: true })
    const runs = await Promise.all([
      ...names.map(name => start(['claude-accounts', 'add', join(home, name), name])),
      ...names.map((_, i) => start(['plans', 'price', 'aaaa', '5', '--from', `2026-0${i + 1}-01`])),
    ])
    expect(runs).toEqual(Array(10).fill(0))
    const saved = await readConfigFile()
    expect(saved.claudeConfigDirs).toEqual(expect.arrayContaining(names.map(name => join(home, name))))
    expect(Object.keys(saved.claudeConfigLabels)).toEqual(expect.arrayContaining(names.map(name => join(home, name))))
    expect(saved.accountPrices).toHaveLength(5)
  }, 120_000)

  it.skipIf(process.platform === 'linux')('R28: plan set and plans price started together both take effect', async () => {
    const start = (args: string[]) => new Promise<number>(done => {
      const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], {
        cwd: process.cwd(), env: { ...process.env, HOME: home, USERPROFILE: home, CODEBURN_CACHE_DIR: cache, TZ: 'UTC' }, stdio: 'ignore',
      })
      child.on('exit', code => done(code ?? 1))
    })
    await seed()
    for (let round = 0; round < 4; round++) {
      const runs = await Promise.all([
        ...Array.from({ length: 3 }, () => start(['plan', 'set', 'claude-pro'])),
        ...Array.from({ length: 3 }, (_, i) => start(['plans', 'price', 'aaaa', '5', '--from', `2026-0${i + 1}-0${round + 1}`])),
      ])
      expect(runs).toEqual(Array(6).fill(0))
      const saved = await readConfigFile()
      expect(saved.plans.claude.id).toBe('claude-pro')
      expect(saved.accountPrices).toHaveLength(3 * (round + 1))
    }
  }, 120_000)

  it('L14, R11, R21: includes a line in another, refuses self-links, chains and ended targets, and removes the link', async () => {
    await seed()
    const home = await lineId(l => l.plan === 'Max 5x')
    ok(['plans', 'include', 'cursor', 'aaaa'])
    expect(ok(['plans', '--no-color'])).toContain(`included in claude Home box (${home})`)
    expect(refused(['plans', 'include', 'bbbbbb2', 'bbbbbb2'])).toContain('A line cannot be included in itself.')
    expect(refused(['plans', 'include', 'bbbbbb2', 'cursor'])).toContain('is itself included in another line, so nothing can be included in it.')
    expect(refused(['plans', 'include', 'aaaa', 'bbbbbb2'])).toContain(`Other lines are included in claude Home box (${home}), so it cannot be included in another line.`)
    ok(['plans', 'remove-include', 'cursor'])
    expect((await readConfigFile()).includedIn).toBeUndefined()
    ok(['plans', 'end', 'aaaa', '2026-08-01'])
    expect(refused(['plans', 'include', 'cursor', home])).toContain('ended on 2026-08-01')
  }, 120_000)

  it('L15: types an end, refuses one before the line began, and removes it', async () => {
    await seed()
    expect(refused(['plans', 'end', 'aaaa', '2026-07-01'])).toContain('2026-07-01 is before 2026-07-02, the first day of the Max 5x line')
    ok(['plans', 'end', 'aaaa', '2099-12-31'])
    expect((await readConfigFile()).planEnds).toEqual([{ provider: 'claude', account: 'aaaaaa100000', plan: 'Max 5x', end: '2099-12-31' }])
    expect(ok(['plans', '--no-color'])).toContain('ends on 2099-12-31')
    ok(['plans', 'remove-end', 'aaaa'])
    expect((await readConfigFile()).planEnds).toBeUndefined()
  }, 60_000)

  it('L16, R13: adds usage budgets, lists them under the plans with their own totals, and removes one', async () => {
    await seed()
    ok(['plans', 'budget', 'claude', '100', '--account', 'aaaa', '--from', '2026-07-01'])
    ok(['plans', 'budget', 'claude', '500', '--org', 'bbbb', '--from', '2026-07-01'])
    ok(['plans', 'budget', 'copilot', '20000', '--unit', 'credits', '--worth', '0.01'])
    ok(['plans', 'budget', 'openai', '50', '--once', '--unit', 'eur'])
    ok(['plans', 'budget', 'claude', '20', '--org', 'Client org'])
    expect(refused(['plans', 'budget', 'claude', '5', '--account', 'aaaa', '--org', 'bbbb'])).toContain('not both')
    const out = ok(['plans', '--no-color'])
    expect(out).toContain('Total a month, current lines with a known price: 100.00 USD. 3 current lines have no price.')
    expect(out).toContain('Usage budgets, typed by you. They are not seats and are never added to what you pay.')
    expect(out).toContain('Client org (organisation never seen)')
    expect(out.replace(/\s+/g, ' ')).toContain('Budget totals, current: claude 620.00 USD a month; copilot 20000 credits at 0.01 USD each a month; openai 50.00 EUR bought once.')
    const ids = (await readConfigFile()).usageBudgets.map((b: { id: string }) => b.id)
    ok(['plans', 'remove-budget', ids[0]])
    expect((await readConfigFile()).usageBudgets.map((b: { id: string }) => b.id)).toEqual(ids.slice(1))
  }, 120_000)

  it('L17, L21: a typed plan line for unseen seats, later prices on it, and a refused price for an unseen marker', async () => {
    await seed()
    ok(['plans', 'add', 'claude', 'Team seats', '--plan', 'Team', '--price', '20', '--count', '4', '--from', '2026-10-01'])
    const id = (await readConfigFile()).typedPlans[0].id
    let out = ok(['plans', '--no-color'])
    expect(out).toContain('typed by you, never seen by this tool')
    expect(out).toContain('4 × 20.00 USD')
    expect(out).toContain('Total a month, current lines with a known price: 180.00 USD. 3 current lines have no price.')
    ok(['plans', 'price', id, '25', '--from', '2026-11-01'])
    ok(['plans', 'price', id, '30', '--from', '2099-01-01'])
    expect(json().lines.find(l => l.id === id)!.price).toMatchObject({ monthly: 25, from: '2026-11-01' })
    out = ok(['plans', '--no-color'])
    expect(out).toContain('known price: 200.00 USD')
    expect(refused(['plans', 'price', '7777', '20'])).toContain('type a whole plan line with `codeburn plans add')
    ok(['plans', 'remove-plan', id])
    expect((await readConfigFile()).typedPlans).toBeUndefined()
  }, 120_000)

  it('L19: a typed plan line takes the place of a provider seen with no plan, and removing it brings that back', async () => {
    await seed()
    await writeFile(join(cache, 'quota-last-readings.json'), JSON.stringify({ version: 1, readings: { antigravity: { at: '2026-12-01T00:00:00Z', windows: [] } } }))
    expect(json().lines.filter(l => l.provider === 'antigravity').map(l => l.plan)).toEqual([null])
    ok(['plans', 'add', 'antigravity', 'Google plan', '--plan', 'AI Pro', '--price', '19.99'])
    const lines = json().lines.filter(l => l.provider === 'antigravity')
    expect(lines.map(l => [l.plan, l.limitReadingsSeen])).toEqual([['AI Pro', true]])
    expect(ok(['plans', '--no-color'])).toContain('CodeBurn sees limit readings for antigravity but no plan')
    ok(['plans', 'remove-plan', lines[0]!.id])
    expect(json().lines.filter(l => l.provider === 'antigravity').map(l => l.plan)).toEqual([null])
  }, 120_000)

  it('L22: the default table fits 120 characters and --wide keeps every column', async () => {
    await seed({ plans: { claude: { id: 'claude-max', monthlyUsd: 200, setAt: '2026-07-10T10:00:00Z' } } })
    ok(['plans', 'price', 'aaaa', '90', '--currency', 'EUR', '--from', '2026-07-02'])
    ok(['plans', 'budget', 'copilot', '20000', '--unit', 'credits', '--worth', '0.01'])
    const out = ok(['plans', '--no-color'])
    expect(Math.max(...out.split('\n').map(line => line.length))).toBeLessThanOrEqual(120)
    expect(out).toContain('marker aaaaaa100000')
    const wide = ok(['plans', '--no-color', '--wide'])
    expect(wide).toMatch(/│\s+Plan from\s+│\s+Seen\s+│\s+Price a month\s+│\s+Price from\s+│/)
    expect(Math.max(...wide.split('\n').map(line => line.length))).toBeGreaterThan(120)
  }, 60_000)

  it('L8: the account-less plan setting shows as its own line with how to remove or attach it', async () => {
    await seed({ plans: { claude: { id: 'claude-max', monthlyUsd: 200, setAt: '2026-07-10T10:00:00Z' } } })
    const out = ok(['plans', '--no-color', '--wide'])
    expect(out).toMatch(/none \(whole tool\).*Claude Max 20x.*200\.00 USD.*typed without an account 2026-07-10/)
    expect(ok(['plans', '--no-color']).replace(/\s+/g, ' ')).toContain('remove it with `codeburn plan reset --provider claude`')
    expect(out).toContain('100.00 USD. 3 current lines have no price.')
  }, 60_000)

  it('R31: a price typed on a "not reported" line counts in the total', async () => {
    await seed()
    await writeFile(join(cache, 'quota-last-readings.json'), JSON.stringify({ version: 1, readings: { antigravity: { at: '2026-12-01T00:00:00Z', windows: [] }, zai: { at: '2026-12-01T00:00:00Z', windows: [] } } }))
    const before = json()
    expect([before.total, before.unpriced]).toEqual([{ USD: 100 }, 2])
    ok(['plans', 'price', 'antigravity', '20', '--from', '2026-12-01'])
    ok(['plans', 'list-price', 'zai', '3'])
    const after = json()
    expect([after.total, after.unpriced]).toEqual([{ USD: 123 }, 2])
  }, 60_000)

  it.runIf(process.platform === 'darwin')('R32: a typing command gives up after 10 seconds when another program holds the settings lock', async () => {
    await seed()
    const before = await readFile(join(config, 'config.json'), 'utf-8')
    const holder = spawn(process.execPath, ['-e', `
      const fs = require('fs'); const c = fs.constants
      fs.openSync(process.argv[1], c.O_CREAT | c.O_RDWR | 0x20, 0o600)
      process.stdout.write('locked'); setTimeout(() => {}, 40000)
    `, join(config, '.config.lock')], { stdio: ['ignore', 'pipe', 'ignore'] })
    try {
      await new Promise<void>(done => holder.stdout!.once('data', () => done()))
      const started = Date.now()
      const result = cli(['plans', 'add', 'claude', 'Seats', '--plan', 'Team', '--price', '20'])
      expect(Date.now() - started).toBeGreaterThanOrEqual(10_000)
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('Another CodeBurn program is holding the settings')
      expect(result.stderr).toContain('Nothing was saved')
      expect(await readFile(join(config, 'config.json'), 'utf-8')).toBe(before)
    } finally {
      process.kill(holder.pid!)
    }
  }, 60_000)

  it('restores --verbose for plans', async () => {
    await seed()
    const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      process.argv = [process.argv[0], '--verbose', 'plans', '--format', 'json']
      await import('./src/cli.ts')
      await new Promise(r => setTimeout(r, 2000))
      process.stderr.write('VERBOSE=' + process.env.CODEBURN_VERBOSE)
    `], { cwd: process.cwd(), env: { ...process.env, HOME: home, USERPROFILE: home, CODEBURN_CACHE_DIR: cache, TZ: 'UTC' }, encoding: 'utf-8' })
    expect(result.stderr).toContain('VERBOSE=1')
  }, 60_000)
})
