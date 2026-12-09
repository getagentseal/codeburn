import { spawnSync } from 'node:child_process'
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

  it('L11: prints a cleaned table and a JSON form with every field', async () => {
    await seed()
    const table = cli(['plans', '--no-color'])
    expect(table.status, table.stderr).toBe(0)
    expect(table.stdout).not.toMatch(/\u001b/)
    expect(table.stdout).toContain('Home box')
    expect(table.stdout + cli(['plans', '--format', 'json']).stdout).not.toContain('Made-up Org')
    expect(table.stdout).toContain('ended 2026-03-01')
    expect(table.stdout).toContain("list price, in CodeBurn's list since 2026-04-24")
    expect(table.stdout).toContain('Total a month, current lines with a known price: 100.00 USD. 3 current lines have no price.')
    const json = JSON.parse(cli(['plans', '--format', 'json']).stdout)
    expect(json.lines.find((l: { plan: string }) => l.plan === 'Pro')).toEqual({
      provider: 'claude', account: { marker: 'aaaaaa100000', label: 'Home box' }, plan: 'Pro', planFrom: ['sign-in log'],
      firstSeen: '2026-03-01T09:00:00Z', lastSeen: '2026-03-01T09:00:00Z',
      price: { monthly: 20, currency: 'USD', source: 'list price', since: '2026-04-17' }, state: 'ended',
    })
    expect(json.total).toEqual({ USD: 100 })
    expect(json.unpriced).toBe(3)
  }, 60_000)

  it('L4, L7, L12, L13: types a price with a currency and a from date, and removes it', async () => {
    await seed()
    expect(cli(['plans', 'price', 'aaaa', '90', '--currency', 'eur', '--from', '2026-07-02']).status).toBe(0)
    expect(cli(['plans', 'price', 'cursor', '0']).status).toBe(0)
    expect(cli(['plans', 'price', 'aaaa', '95', '--currency', 'EUR', '--from', '2099-01-01']).status).toBe(0)
    const stored = (await readConfigFile()).accountPrices
    expect(stored.map((p: Record<string, unknown>) => [p.provider, p.account, p.monthly, p.currency, p.from])).toEqual([
      ['claude', 'aaaaaa100000', 90, 'EUR', '2026-07-02'],
      ['cursor', undefined, 0, 'USD', new Date().toISOString().slice(0, 10)],
      ['claude', 'aaaaaa100000', 95, 'EUR', '2099-01-01'],
    ])
    const table = cli(['plans', '--no-color']).stdout
    expect(table).toMatch(/90\.00 EUR\s+│\s+typed by you \d{4}-\d{2}-\d{2}, from 2026-07-02; list price 100\.00 USD, in CodeBurn's list since 2026-04-24/)
    expect(table).toMatch(/0\.00 USD\s+│\s+typed by you/)
    expect(table).toContain('known price: 90.00 EUR, 0.00 USD. 2 current lines have no price.')

    const bad = cli(['plans', 'price', 'aaaa', '10', '--currency', 'euro'])
    expect(bad.status).toBe(1)
    expect(bad.stderr).toContain('three-letter code')
    expect(cli(['plans', 'price', 'claude', '10']).stderr).toContain('No line matches "claude"')

    expect(cli(['plans', 'remove-price', 'Home box']).status).toBe(0)
    expect((await readConfigFile()).accountPrices.map((p: { provider: string }) => p.provider)).toEqual(['cursor'])
  }, 60_000)

  it('L14: includes a line in another, refuses self-links and chains plainly, and removes the link', async () => {
    await seed()
    expect(cli(['plans', 'include', 'cursor', 'aaaa']).status).toBe(0)
    expect(cli(['plans', '--no-color']).stdout).toContain('included in claude Home box (aaaaaa100000)')
    expect(cli(['plans', 'include', 'bbbbbb2', 'bbbbbb2']).stderr).toContain('A line cannot be included in itself.')
    expect(cli(['plans', 'include', 'bbbbbb2', 'cursor']).stderr).toContain('cursor is itself included in another line, so nothing can be included in it.')
    expect(cli(['plans', 'include', 'aaaa', 'bbbbbb2']).stderr).toContain('Other lines are included in claude Home box (aaaaaa100000), so it cannot be included in another line.')
    expect(cli(['plans', 'remove-include', 'cursor']).status).toBe(0)
    expect((await readConfigFile()).includedIn).toBeUndefined()
    expect(cli(['plans', 'end', 'aaaa', '2026-08-01']).status).toBe(0)
    const ended = cli(['plans', 'include', 'cursor', 'aaaa'])
    expect(ended.status).toBe(1)
    expect(ended.stderr).toContain('claude Home box (aaaaaa100000) has ended, so nothing can be included in it.')
  }, 60_000)

  it('L15: types an end, refuses one before the line began, and removes it', async () => {
    await seed()
    const before = cli(['plans', 'end', 'aaaa', '2026-07-01'])
    expect(before.status).toBe(1)
    expect(before.stderr).toContain('2026-07-01 is before 2026-07-02, the first day of the Max 5x line for claude Home box (aaaaaa100000). Type a later day.')
    expect(cli(['plans', 'end', 'aaaa', '2099-12-31']).status).toBe(0)
    expect((await readConfigFile()).planEnds).toEqual([{ provider: 'claude', account: 'aaaaaa100000', plan: 'Max 5x', end: '2099-12-31' }])
    expect(cli(['plans', '--no-color']).stdout).toContain('ends on 2099-12-31')
    expect(cli(['plans', 'remove-end', 'aaaa']).status).toBe(0)
    expect((await readConfigFile()).planEnds).toBeUndefined()
  }, 60_000)

  it('L16: adds usage budgets, lists them under the plans with their own totals, and removes one', async () => {
    await seed()
    expect(cli(['plans', 'budget', 'claude', '100', '--account', 'aaaa', '--from', '2026-07-01']).status).toBe(0)
    expect(cli(['plans', 'budget', 'claude', '500', '--org', 'bbbb', '--from', '2026-07-01']).status).toBe(0)
    expect(cli(['plans', 'budget', 'copilot', '20000', '--unit', 'credits', '--worth', '0.01']).status).toBe(0)
    expect(cli(['plans', 'budget', 'openai', '50', '--once', '--unit', 'eur']).status).toBe(0)
    const both = cli(['plans', 'budget', 'claude', '5', '--account', 'aaaa', '--org', 'bbbb'])
    expect(both.stderr).toContain('A budget belongs to one account or one organisation, not both.')
    const out = cli(['plans', '--no-color']).stdout
    expect(out).toContain('Total a month, current lines with a known price: 100.00 USD. 3 current lines have no price.')
    expect(out).toContain('Usage budgets, typed by you. They are not seats and are never added to what you pay.')
    expect(out).toMatch(/claude\s+│\s+organisation bbbb\s+│\s+500\.00 USD\s+│\s+every month/)
    expect(out).toContain('Budget totals, current: claude 600.00 USD a month; copilot 20000 credits at 0.01 USD each a month; openai 50.00 EUR bought once.')
    const ids = (await readConfigFile()).usageBudgets.map((b: { id: string }) => b.id)
    expect(cli(['plans', 'remove-budget', ids[0]]).status).toBe(0)
    expect((await readConfigFile()).usageBudgets.map((b: { id: string }) => b.id)).toEqual(ids.slice(1))
  }, 60_000)

  it('L17: types a plan line for unseen seats, counts it, refuses a price for an unseen marker, and removes it', async () => {
    await seed()
    const added = cli(['plans', 'add', 'claude', 'Team seats', '--plan', 'Team', '--price', '20', '--count', '4', '--from', '2026-10-01'])
    expect(added.status, added.stderr).toBe(0)
    const out = cli(['plans', '--no-color']).stdout
    expect(out).toMatch(/Team seats \([0-9a-f]{6}\).*Team.*typed by you, never seen by this tool.*4 × 20\.00 USD/)
    expect(out).toContain('Total a month, current lines with a known price: 180.00 USD. 3 current lines have no price.')
    const unseen = cli(['plans', 'price', '7777', '20'])
    expect(unseen.status).toBe(1)
    expect(unseen.stderr).toContain('This tool has never seen an account with the marker 7777; for seats it has never seen, type a whole plan line with `codeburn plans add')
    const id = (await readConfigFile()).typedPlans[0].id
    expect(cli(['plans', 'remove-plan', id]).status).toBe(0)
    expect((await readConfigFile()).typedPlans).toBeUndefined()
  }, 60_000)

  it('R13: a budget can name an organisation the tool has never seen', async () => {
    await seed()
    expect(cli(['plans', 'budget', 'claude', '500', '--org', 'Client org']).status).toBe(0)
    expect(cli(['plans', '--no-color']).stdout).toContain('Client org (organisation never seen)')
  }, 60_000)

  it('L8: the account-less plan setting shows as its own line with how to remove or attach it', async () => {
    await seed({ plans: { claude: { id: 'claude-max', monthlyUsd: 200, setAt: '2026-07-10T10:00:00Z' } } })
    const out = cli(['plans', '--no-color']).stdout
    expect(out).toMatch(/none \(whole tool\).*Claude Max 20x.*200\.00 USD.*typed without an account 2026-07-10/)
    expect(out).toContain('remove it with `codeburn plan reset --provider claude`')
    expect(out).toContain('100.00 USD. 3 current lines have no price.')
  }, 60_000)
})
