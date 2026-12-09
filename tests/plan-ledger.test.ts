import { describe, expect, it } from 'vitest'

import type { IdentityEntry } from '../src/claude-identity.js'
import type { AccountPrice, PlanMap, UsageBudget } from '../src/config.js'
import { buildLedger, renderLedger, type LedgerInput, type ListPrice } from '../src/plan-ledger.js'
import type { LastReadings } from '../src/quota/last-reading.js'

const LIST: ListPrice[] = [
  { tier: 'Pro', monthly: 20, currency: 'USD', since: '2026-04-17' },
  { tier: 'Max 5x', monthly: 100, currency: 'USD', since: '2026-04-24' },
  { tier: 'Max 20x', monthly: 200, currency: 'USD', since: '2026-04-17' },
  { tier: 'Ultra', monthly: 200, currency: 'USD', since: '2026-04-17' },
]
const NOW = new Date('2026-12-08T12:00:00Z')
const ORG_HOME = 'aaaaaa111111'
const ORG_WORK = 'bbbbbb222222'

function seen(account: string, org: string | undefined, plan: string | undefined, at: string, configDir = '/tmp/h/.claude'): IdentityEntry {
  return { accountHash: account, ...(org ? { orgHash: org } : {}), label: '', ...(plan ? { plan } : {}), observedAt: at, configDir }
}

function ledger(entries: IdentityEntry[], more: Partial<LedgerInput> = {}) {
  return buildLedger({ log: { version: 1, entries, labels: {} }, readings: {}, typed: [], legacy: {}, list: LIST, now: NOW, ...more })
}

const FIVE = [
  seen('100000000001', ORG_HOME, 'Pro', '2026-07-01T09:00:00Z'),
  seen('200000000002', ORG_WORK, 'Team', '2026-08-01T09:00:00Z', '/tmp/h/work1'),
  seen('300000000003', ORG_WORK, 'Team', '2026-08-02T09:00:00Z', '/tmp/h/work2'),
  seen('400000000004', ORG_WORK, 'Team', '2026-08-03T09:00:00Z', '/tmp/h/work3'),
  seen('500000000005', ORG_WORK, 'Team', '2026-08-04T09:00:00Z', '/tmp/h/work4'),
]

describe('plan ledger', () => {
  it('L1: five accounts across two organisations give five lines, one per account', () => {
    const readings: LastReadings = { 'claude-account:aaaaaa100000': { at: '2026-12-01T09:00:00Z', plan: 'Pro', windows: [] } }
    const { lines } = ledger(FIVE, { readings })
    expect(lines).toHaveLength(5)
    expect(new Set(lines.map(l => l.account?.marker))).toEqual(new Set(['aaaaaa100000', 'bbbbbb200000', 'bbbbbb300000', 'bbbbbb400000', 'bbbbbb500000']))
    expect(lines.every(l => l.provider === 'claude' && l.state === 'current')).toBe(true)
    expect(lines.find(l => l.account?.marker === 'aaaaaa100000')?.planFrom).toEqual(['sign-in log'])
  })

  it('L1: an account seen with no plan still gets its own line, plan unknown', () => {
    const { lines } = ledger([seen('600000000006', undefined, undefined, '2026-09-01T00:00:00Z')])
    expect(lines).toEqual([expect.objectContaining({ account: { marker: '600000000006', label: 'account 6000' }, plan: null, price: null, state: 'current' })])
  })

  it('L2: a name the tool does not recognise is shown as it is, never mapped', () => {
    const { lines } = ledger([
      seen('100000000001', undefined, 'Max 10x', '2026-09-01T00:00:00Z'),
      seen('200000000002', undefined, 'Subscription', '2026-09-01T00:00:00Z', '/tmp/h/b'),
    ])
    expect(lines.map(l => [l.plan, l.price])).toEqual([['Max 10x', null], ['Subscription', null]])
  })

  it('L3: list prices only for Pro, Max 5x, Max 20x or Ultra; a plain Max has no price', () => {
    const plans = ['Pro', 'Max 5x', 'Max 20x', 'Ultra', 'Max', 'Team', 'Team Premium', 'Enterprise', 'Pro plus']
    const { lines } = ledger(plans.map((plan, i) => seen(`${i + 1}00000000000`.slice(0, 12), undefined, plan, '2026-09-01T00:00:00Z', `/tmp/h/${i}`)))
    const byPlan = Object.fromEntries(lines.map(l => [l.plan, l.price]))
    expect(byPlan['Pro']).toEqual({ monthly: 20, currency: 'USD', source: 'list price', since: '2026-04-17' })
    expect(byPlan['Max 5x']).toEqual({ monthly: 100, currency: 'USD', source: 'list price', since: '2026-04-24' })
    expect(byPlan['Max 20x']?.monthly).toBe(200)
    expect(byPlan['Ultra']?.monthly).toBe(200)
    for (const plan of ['Max', 'Team', 'Team Premium', 'Enterprise', 'Pro plus']) expect(byPlan[plan]).toBeNull()
  })

  it('L4: a typed price beats the list and survives a later list change', () => {
    const typed: AccountPrice[] = [{ provider: 'claude', account: 'aaaaaa100000', plan: 'Pro', cents: 1800, currency: 'EUR', from: '2026-07-01', typedAt: '2026-11-02T10:00:00Z' }]
    const before = ledger(FIVE, { typed }).lines[0]!
    const after = ledger(FIVE, { typed, list: LIST.map(e => e.tier === 'Pro' ? { ...e, monthly: 25, since: '2026-12-01' } : e) }).lines[0]!
    for (const line of [before, after]) {
      expect(line.price).toEqual({ monthly: 18, currency: 'EUR', source: 'typed by you', typedAt: '2026-11-02T10:00:00Z', from: '2026-07-01' })
    }
  })

  it('L4: a typed price applies from its date until a later typed price', () => {
    const entries = [
      seen('100000000001', undefined, 'Pro', '2026-05-01T00:00:00Z'),
      seen('100000000001', undefined, 'Max 5x', '2026-10-15T00:00:00Z'),
    ]
    const typed: AccountPrice[] = [
      { provider: 'claude', account: '100000000001', plan: 'Max 5x', cents: 9000, currency: 'EUR', from: '2026-10-15', typedAt: '2026-10-20T00:00:00Z' },
      { provider: 'claude', account: '100000000001', plan: 'Max 5x', cents: 9500, currency: 'EUR', from: '2026-12-01', typedAt: '2026-12-02T00:00:00Z' },
    ]
    const [pro, max] = ledger(entries, { typed }).lines
    expect(pro!.price?.source).toBe('list price')
    expect(max!.price).toMatchObject({ monthly: 95, from: '2026-12-01' })
  })

  it('L5: unknown stays unknown, and the total adds only known prices and counts the rest', () => {
    const result = ledger(FIVE)
    expect(result.lines.filter(l => l.plan === 'Team').every(l => l.price === null)).toBe(true)
    expect(result.total).toEqual({ USD: 20 })
    expect(result.unpriced).toBe(4)
  })

  it('L5: the total keeps currencies apart', () => {
    const typed: AccountPrice[] = [{ provider: 'claude', account: 'bbbbbb200000', plan: 'Team', cents: 2550, currency: 'EUR', from: '2026-08-01', typedAt: '2026-11-02T10:00:00Z' }]
    const result = ledger(FIVE, { typed })
    expect(result.total).toEqual({ USD: 20, EUR: 25.5 })
    expect(result.unpriced).toBe(3)
  })

  it('L6: a changed plan ends the old line on its last day and starts the new one on its first', () => {
    const { lines } = ledger([
      seen('100000000001', undefined, 'Pro', '2026-03-01T08:00:00Z'),
      seen('100000000001', undefined, 'Pro', '2026-06-30T08:00:00Z'),
      seen('100000000001', undefined, undefined, '2026-07-01T08:00:00Z'),
      seen('100000000001', undefined, 'Max 5x', '2026-07-02T08:00:00Z'),
    ])
    expect(lines.map(l => [l.plan, l.firstSeenAt, l.lastSeenAt, l.state])).toEqual([
      ['Pro', '2026-03-01T08:00:00Z', '2026-06-30T08:00:00Z', 'ended'],
      ['Max 5x', '2026-07-02T08:00:00Z', '2026-07-02T08:00:00Z', 'current'],
    ])
  })

  it('L6: an account not seen for months is still current', () => {
    const { lines } = ledger([seen('100000000001', undefined, 'Pro', '2025-01-01T00:00:00Z')])
    expect(lines[0]!.state).toBe('current')
  })

  it('L6: repeated and out-of-order observations change nothing', () => {
    const clean = [
      seen('100000000001', undefined, 'Pro', '2026-03-01T08:00:00Z'),
      seen('100000000001', undefined, 'Pro', '2026-06-30T08:00:00Z'),
      seen('100000000001', undefined, 'Max 5x', '2026-07-02T08:00:00Z'),
      seen('100000000001', undefined, 'Max 5x', '2026-09-02T08:00:00Z'),
    ]
    const messy = [clean[3]!, clean[1]!, clean[0]!, clean[2]!, clean[1]!, clean[3]!, clean[0]!]
    const readings: LastReadings = { 'claude-account:100000000001': { at: '2026-08-01T00:00:00Z', plan: 'Max 5x', windows: [] } }
    const base = ledger(clean, { readings })
    expect(ledger(messy, { readings })).toEqual(base)
    expect(base.lines).toHaveLength(2)
  })

  it('L7: every price carries a currency; the list is USD and a typed price keeps its own', () => {
    const typed: AccountPrice[] = [{ provider: 'claude', account: 'bbbbbb200000', plan: 'Team', cents: 3000, currency: 'GBP', from: '2026-08-01', typedAt: '2026-11-02T10:00:00Z' }]
    const { lines } = ledger(FIVE, { typed })
    const priced = lines.filter(l => l.price)
    expect(priced.map(l => l.price!.currency).sort()).toEqual(['GBP', 'USD'])
  })

  it('L8: the account-less plan setting is its own flagged line and changes no other line', () => {
    const legacy: PlanMap = { claude: { id: 'claude-max', monthlyUsd: 200, provider: 'claude', resetDay: 1, setAt: '2026-07-10T10:00:00Z' } }
    const without = ledger(FIVE)
    const withSetting = ledger(FIVE, { legacy })
    expect(withSetting.lines.slice(0, 5)).toEqual(without.lines)
    expect(withSetting.lines[5]).toEqual({
      id: expect.stringMatching(/^s[0-9a-f]{6}$/), provider: 'claude', account: null, plan: 'Claude Max 20x', planFrom: ['plan setting'],
      price: { monthly: 200, currency: 'USD', source: 'typed without an account', typedAt: '2026-07-10T10:00:00Z' },
      state: 'current', withoutAccount: true,
    })
    expect(withSetting.total).toEqual(without.total)
    expect(withSetting.unpriced).toBe(without.unpriced)
  })

  it('L10: other providers keep the stored plan name and have no list price', () => {
    const readings: LastReadings = {
      cursor: { at: '2026-12-01T00:00:00Z', plan: 'Pro', windows: [] },
      codex: { at: '2026-12-02T00:00:00Z', plan: 'Free', windows: [] },
      'antigravity-cli-attempt': { at: '2026-12-02T00:00:00Z', windows: [], outcome: 'failed' },
      'claude-config:abcdef': { at: '2026-12-02T00:00:00Z', plan: 'Max', windows: [] },
    }
    const typed: AccountPrice[] = [{ provider: 'codex', plan: 'Free', cents: 0, currency: 'USD', from: '2026-12-01', typedAt: '2026-12-03T00:00:00Z' }]
    const { lines } = ledger([], { readings, typed })
    expect(lines.map(l => [l.provider, l.account, l.plan, l.price?.source ?? null])).toEqual([
      ['claude', null, 'Max', null],
      ['codex', null, 'Free', 'typed by you'],
      ['cursor', null, 'Pro', null],
    ])
  })
})

describe('published Claude list', () => {
  it('L3: holds Pro, Max 5x, Max 20x and Ultra at the preset amounts, in USD, each with a date', async () => {
    const { CLAUDE_LIST_PRICES } = await import('../src/plans.js')
    expect(CLAUDE_LIST_PRICES.map(e => [e.tier, e.monthly, e.currency])).toEqual([
      ['Pro', 20, 'USD'], ['Max 5x', 100, 'USD'], ['Max 20x', 200, 'USD'], ['Ultra', 200, 'USD'],
    ])
    expect(CLAUDE_LIST_PRICES.every(e => /^\d{4}-\d{2}-\d{2}$/.test(e.since))).toBe(true)
  })
})

describe('plan ledger, rules from real bills', () => {
  const MAX5 = [seen('100000000001', undefined, 'Max 5x', '2026-06-01T08:00:00Z')]
  const price = (monthly: number, from: string, currency = 'USD'): AccountPrice => ({ provider: 'claude', account: '100000000001', plan: 'Max 5x', cents: monthly * 100, currency, from, typedAt: '2026-06-02T00:00:00Z' })

  it('L12: a typed 0 is a known price that adds 0, and a typed price can start in the future', () => {
    const typed = [price(0, '2026-06-01'), price(100, '2027-06-01')]
    const result = ledger(MAX5, { typed })
    expect(result.lines[0]!.price).toMatchObject({ monthly: 0, source: 'typed by you', from: '2026-06-01' })
    expect(result.total).toEqual({ USD: 0 })
    expect(result.unpriced).toBe(0)
    const nextYear = ledger(MAX5, { typed, now: new Date('2027-06-02T12:00:00Z') })
    expect(nextYear.lines[0]!.price).toMatchObject({ monthly: 100, from: '2027-06-01' })
  })

  it('L13: a typed price shows the list price beside it, and only the typed one counts', () => {
    const result = ledger(MAX5, { typed: [price(90, '2026-06-01', 'EUR')] })
    expect(result.lines[0]!.price).toMatchObject({ monthly: 90, currency: 'EUR', source: 'typed by you' })
    expect(result.lines[0]!.listPrice).toEqual({ monthly: 100, currency: 'USD', source: 'list price', since: '2026-04-24' })
    expect(result.total).toEqual({ EUR: 90 })
  })

  describe('L14: included in another line', () => {
    const readings: LastReadings = { cursor: { at: '2026-12-01T00:00:00Z', plan: 'Pro', windows: [] } }
    const link = { line: { provider: 'cursor', plan: 'Pro' }, in: { provider: 'claude', account: '100000000001', plan: 'Max 5x' } }

    it('shows the host, is not unknown and adds nothing to the total', () => {
      const result = ledger(MAX5, { readings, links: [link] })
      const cursor = result.lines.find(l => l.provider === 'cursor')!
      expect(cursor.includedIn).toEqual({ id: expect.stringMatching(/^p/), provider: 'claude', account: { marker: '100000000001', label: 'account 1000' } })
      expect(result.total).toEqual({ USD: 100 })
      expect(result.unpriced).toBe(0)
    })

    it('ignores a self-link and a chain', () => {
      const self = ledger(MAX5, { readings, links: [{ line: { provider: 'cursor', plan: 'Pro' }, in: { provider: 'cursor', plan: 'Pro' } }] })
      expect(self.lines.find(l => l.provider === 'cursor')!.includedIn).toBeUndefined()
      const chain = ledger(MAX5, { readings, links: [link, { line: link.in, in: link.line }] })
      expect(chain.lines.every(l => !l.includedIn)).toBe(true)
    })

    it('removing the link puts the line back as it was', () => {
      expect(ledger(MAX5, { readings, links: [] })).toEqual(ledger(MAX5, { readings }))
      expect(ledger(MAX5, { readings, links: [link] })).not.toEqual(ledger(MAX5, { readings }))
    })
  })

  describe('L15: a typed end', () => {
    const end = (date: string, plan = 'Max 5x') => ({ provider: 'claude', account: '100000000001', plan, end: date })

    it('shows the end while it is ahead, and is ended from the day after', () => {
      const ahead = ledger(MAX5, { ends: [end('2026-12-31')] })
      expect(ahead.lines[0]).toMatchObject({ state: 'current', endsOn: '2026-12-31' })
      expect(ahead.total).toEqual({ USD: 100 })
      const onTheDay = ledger(MAX5, { ends: [end('2026-12-31')], now: new Date('2026-12-31T20:00:00Z') })
      expect(onTheDay.lines[0]!.state).toBe('current')
      const after = ledger(MAX5, { ends: [end('2026-12-31')], now: new Date('2027-01-01T08:00:00Z') })
      expect(after.lines[0]).toMatchObject({ state: 'ended', endsOn: '2026-12-31' })
      expect(after.total).toEqual({})
      expect(after.unpriced).toBe(0)
    })

    it('the same plan seen after the end starts a new line and the end stays on the old one', () => {
      const entries = [...MAX5, seen('100000000001', undefined, 'Max 5x', '2026-11-20T08:00:00Z')]
      const { lines } = ledger(entries, { ends: [end('2026-10-31')] })
      expect(lines.map(l => [l.firstSeenAt, l.lastSeenAt, l.state, l.endsOn])).toEqual([
        ['2026-06-01T08:00:00Z', '2026-06-01T08:00:00Z', 'ended', '2026-10-31'],
        ['2026-11-20T08:00:00Z', '2026-11-20T08:00:00Z', 'current', undefined],
      ])
    })
  })
})

describe('L16: usage budgets', () => {
  const budget = (id: string, more: Partial<UsageBudget>): UsageBudget =>
    ({ id, provider: 'claude', amountCents: 10000, unit: 'USD', renews: 'monthly', from: '2026-07-01', typedAt: '2026-12-01T00:00:00Z', ...more })
  const budgets = [
    budget('a1', { account: 'aaaaaa100000' }),
    budget('o1', { org: ORG_WORK, amountCents: 50000 }),
    budget('p1', { provider: 'openai', amountCents: 5000, renews: 'once' }),
    budget('c1', { provider: 'copilot', amountCents: 2000000, unit: 'credits', worth: { micros: 10000, currency: 'USD' } }),
    budget('e1', { amountCents: 3000, from: '2026-01-01', end: '2026-06-30' }),
  ]

  it('shows each budget once with whom it belongs to, and its state', () => {
    const result = ledger(FIVE, { budgets })
    expect(result.budgets.map(b => [b.id, b.owner, b.state])).toEqual([
      ['e1', 'you', 'ended'], ['a1', 'account aaaa', 'current'], ['o1', 'organisation bbbb', 'current'], ['c1', 'you', 'current'], ['p1', 'you', 'current'],
    ])
  })

  it('keeps budget totals per provider, unit and renewal, apart from what the person pays', () => {
    const without = ledger(FIVE)
    const result = ledger(FIVE, { budgets })
    expect(result.total).toEqual(without.total)
    expect(result.unpriced).toBe(without.unpriced)
    expect(result.lines).toEqual(without.lines)
    expect(result.budgetTotals).toEqual([
      { provider: 'claude', unit: 'USD', renews: 'monthly', amount: 600 },
      { provider: 'copilot', unit: 'credits', worth: { amount: 0.01, currency: 'USD' }, renews: 'monthly', amount: 20000 },
      { provider: 'openai', unit: 'USD', renews: 'once', amount: 50 },
    ])
  })

  it('a plan line never invents a budget', () => {
    expect(ledger(FIVE).budgets).toEqual([])
    expect(ledger(FIVE).budgetTotals).toEqual([])
  })
})

describe('L17 and rulings on edge cases', () => {
  const A = '100000000001'
  const one = (plans: [string | undefined, string][], more: Partial<LedgerInput> = {}) => ledger(plans.map(([plan, at]) => seen(A, undefined, plan, at)), more)

  it('L17: a typed plan line for unseen seats counts price times count while current', () => {
    const typedPlans = [
      { id: 't1', provider: 'claude', label: 'Team seats', plan: 'Team', cents: 2000, currency: 'USD', count: 4, from: '2026-10-01', typedAt: '2026-12-01T00:00:00Z' },
      { id: 't2', provider: 'claude', label: 'Old seats', plan: 'Team', cents: 2000, currency: 'USD', count: 2, from: '2026-01-01', end: '2026-06-30', typedAt: '2026-12-01T00:00:00Z' },
      { id: 't3', provider: 'cursor', label: 'Next year', plan: 'Pro', cents: 2000, currency: 'USD', count: 1, from: '2027-01-01', typedAt: '2026-12-01T00:00:00Z' },
    ]
    const result = ledger([], { typedPlans })
    expect(result.lines.map(l => [l.id, l.planFrom, l.state])).toEqual([
      ['t1', ['typed by you'], 'current'], ['t2', ['typed by you'], 'ended'], ['t3', ['typed by you'], 'upcoming'],
    ])
    expect(result.total).toEqual({ USD: 80 })
    expect(result.unpriced).toBe(0)
  })

  it('R1: list matching ignores case, extra spaces and control characters, nothing else', () => {
    const { lines } = ledger([
      seen('100000000001', undefined, ' max  5X ', '2026-09-01T00:00:00Z', '/a'),
      seen('200000000002', undefined, 'Pro\u0007', '2026-09-01T00:00:00Z', '/b'),
      seen('300000000003', undefined, 'Max 5', '2026-09-01T00:00:00Z', '/c'),
    ])
    expect(lines.map(l => [l.plan, l.price?.monthly ?? null])).toEqual([['max 5X', 100], ['Pro', 20], ['Max 5', null]])
  })

  it('R2: a plan named Free, any case, any provider, is a known price of 0', () => {
    const readings: LastReadings = { cursor: { at: '2026-12-01T00:00:00Z', plan: 'FREE', windows: [] } }
    const result = ledger([seen(A, undefined, 'free', '2026-09-01T00:00:00Z')], { readings })
    expect(result.lines.map(l => l.price)).toEqual([{ monthly: 0, source: 'free plan' }, { monthly: 0, source: 'free plan' }])
    expect(result.unpriced).toBe(0)
    expect(result.total).toEqual({})
    const table = renderLedger(result, { color: false })
    expect(table).toContain('0 (free plan)')
    expect(table).toContain('Nothing to pay: only free plans.')
    expect(table).not.toContain('0.00 USD')
  })

  it('R10: a kept reading with no account is left out for a provider that has an observed account', () => {
    const readings: LastReadings = { 'claude-config:abcdef': { at: '2026-12-02T00:00:00Z', plan: 'Pro', windows: [] } }
    const withAccount = ledger([seen(A, undefined, 'Max 5x', '2026-09-01T00:00:00Z')], { readings })
    expect(withAccount.lines.map(l => l.account?.marker ?? null)).toEqual([A])
    expect(withAccount.total).toEqual({ USD: 100 })
    expect(ledger([], { readings }).lines.map(l => [l.account, l.plan])).toEqual([[null, 'Pro']])
  })

  it('R5: a typed price belongs to one plan and is not inherited after a plan change', () => {
    const typed: AccountPrice[] = [{ provider: 'claude', account: A, plan: 'Pro', cents: 1500, currency: 'EUR', from: '2026-01-01', typedAt: '2026-02-01T00:00:00Z' }]
    const [pro, max] = one([['Pro', '2026-03-01T00:00:00Z'], ['Max 5x', '2026-08-01T00:00:00Z']], { typed }).lines
    expect(pro!.price).toMatchObject({ monthly: 15, source: 'typed by you' })
    expect(max!.price).toMatchObject({ monthly: 100, source: 'list price' })
  })

  it('R6: on the same from date the price typed later wins; before its from date a price has no effect', () => {
    const p = (monthly: number, from: string, typedAt: string): AccountPrice => ({ provider: 'claude', account: A, plan: 'Pro', cents: monthly * 100, currency: 'USD', from, typedAt })
    const typed = [p(11, '2026-05-01', '2026-05-03T00:00:00Z'), p(12, '2026-05-01', '2026-05-02T00:00:00Z'), p(13, '2027-01-01', '2026-05-04T00:00:00Z')]
    expect(one([['Pro', '2026-03-01T00:00:00Z']], { typed }).lines[0]!.price?.monthly).toBe(11)
  })

  it('R7: the same account in two organisations is two lines', () => {
    const { lines } = ledger([seen(A, ORG_HOME, 'Pro', '2026-03-01T00:00:00Z'), seen(A, ORG_WORK, 'Team', '2026-03-02T00:00:00Z', '/w')])
    expect(lines.map(l => l.account?.marker)).toEqual(['aaaaaa100000', 'bbbbbb100000'])
  })

  it('R8: a single different reading between two of the same plan is ignored', () => {
    const { lines } = one([['Pro', '2026-03-01T00:00:00Z'], ['Max 5x', '2026-03-02T00:00:00Z'], ['Pro', '2026-03-03T00:00:00Z']])
    expect(lines.map(l => [l.plan, l.state])).toEqual([['Pro', 'current']])
  })

  it('R8: a change seen twice in a row, or as the latest observation, is accepted', () => {
    const twice = one([['Pro', '2026-03-01T00:00:00Z'], ['Max 5x', '2026-03-02T00:00:00Z'], ['Max 5x', '2026-03-03T00:00:00Z'], ['Pro', '2026-03-04T00:00:00Z'], ['Max 5x', '2026-03-05T00:00:00Z']])
    expect(twice.lines.map(l => l.plan)).toEqual(['Pro', 'Max 5x'])
    const latest = one([['Pro', '2026-03-01T00:00:00Z'], ['Pro', '2026-03-02T00:00:00Z'], ['Max 5x', '2026-03-03T00:00:00Z']])
    expect(latest.lines.map(l => [l.plan, l.state])).toEqual([['Pro', 'ended'], ['Max 5x', 'current']])
  })

  it('R8: at one instant the first recorded plan stands, and an empty plan changes nothing', () => {
    const { lines } = one([['Pro', '2026-03-01T00:00:00Z'], ['Max 5x', '2026-03-01T00:00:00Z'], [undefined, '2026-03-02T00:00:00Z'], ['  ', '2026-03-03T00:00:00Z']])
    expect(lines.map(l => [l.plan, l.lastSeenAt])).toEqual([['Pro', '2026-03-01T00:00:00Z']])
  })

  it('R9: Ultra and Max 20x, or a change of case only, are the same plan', () => {
    expect(one([['Ultra', '2026-03-01T00:00:00Z'], ['Max 20x', '2026-04-01T00:00:00Z']]).lines).toHaveLength(1)
    expect(one([['Pro', '2026-03-01T00:00:00Z'], ['PRO', '2026-04-01T00:00:00Z']]).lines).toHaveLength(1)
  })

  it('R10: the sign-in log wins over a kept reading, which is used only where the log has no plan', () => {
    const readings: LastReadings = {
      [`claude-account:${A}`]: { at: '2026-12-01T00:00:00Z', plan: 'Max 5x', windows: [] },
      'claude-account:900000000009': { at: '2026-12-01T00:00:00Z', plan: 'Max 5x', windows: [] },
    }
    const { lines } = ledger([seen(A, undefined, 'Pro', '2026-03-01T00:00:00Z'), seen('900000000009', undefined, undefined, '2026-03-01T00:00:00Z', '/n')], { readings })
    expect(lines.map(l => [l.account?.marker, l.plan, l.planFrom])).toEqual([[A, 'Pro', ['sign-in log']], ['900000000009', 'Max 5x', ['limit reading']]])
  })

  it('R11: when the line it is included in ends, the link ends and the line shows its own price with a note', () => {
    const readings: LastReadings = { cursor: { at: '2026-12-01T00:00:00Z', plan: 'Free', windows: [] } }
    const links = [{ line: { provider: 'cursor', plan: 'Free' }, in: { provider: 'claude', account: A, plan: 'Pro' } }]
    const kept = one([['Pro', '2026-03-01T00:00:00Z']], { readings, links })
    expect(kept.lines.find(l => l.provider === 'cursor')!.includedIn).toBeDefined()
    const changed = one([['Pro', '2026-03-01T00:00:00Z'], ['Max 5x', '2026-09-01T00:00:00Z']], { readings, links })
    const cursor = changed.lines.find(l => l.provider === 'cursor')!
    expect(cursor.includedIn).toBeUndefined()
    expect(cursor.inclusionEnded).toEqual({ id: expect.stringMatching(/^p/), provider: 'claude', account: { marker: A, label: 'account 1000' }, on: '2026-03-01' })
    expect(cursor.price?.source).toBe('free plan')
  })

  it('R13: a budget can belong to an account or organisation the tool has never seen', () => {
    const budgets: UsageBudget[] = [{ id: 'u1', provider: 'claude', ownerLabel: 'Client org', ownerKind: 'organisation', amountCents: 50000, unit: 'USD', renews: 'monthly', from: '2026-01-01', typedAt: '2026-12-01T00:00:00Z' }]
    expect(ledger([], { budgets }).budgets[0]!.owner).toBe('Client org (organisation never seen)')
  })
})

describe('rulings R14 to R21', () => {
  const A = '100000000001'
  const one = (plans: [string | undefined, string][], more: Partial<LedgerInput> = {}) => ledger(plans.map(([plan, at]) => seen(A, undefined, plan, at)), more)

  it('R14: an account never seen with a plan name is "not reported", neither priced nor unpriced', () => {
    const result = ledger([...FIVE, seen('600000000006', undefined, '', '2026-09-01T00:00:00Z', '/n')])
    expect(result.lines.find(l => l.account?.marker === '600000000006')).toMatchObject({ plan: null, price: null, state: 'current' })
    expect(result.unpriced).toBe(4)
    expect(result.total).toEqual({ USD: 20 })
    expect(renderLedger(result, { color: false })).toMatch(/account 6000\s+not reported/)
  })

  it('R15: only current lines are counted as having no price', () => {
    const result = one([['Team', '2026-03-01T00:00:00Z'], ['Pro', '2026-05-01T00:00:00Z']])
    expect(result.lines.map(l => [l.plan, l.state, l.price?.monthly ?? null])).toEqual([['Team', 'ended', null], ['Pro', 'current', 20]])
    expect(result.unpriced).toBe(0)
  })

  it('R16: for A, B, A, B the first B is ignored and the last B accepted', () => {
    const { lines } = one([['Pro', '2026-03-01T00:00:00Z'], ['Max 5x', '2026-03-02T00:00:00Z'], ['Pro', '2026-03-03T00:00:00Z'], ['Max 5x', '2026-03-04T00:00:00Z']])
    expect(lines.map(l => [l.plan, l.firstSeenAt, l.lastSeenAt])).toEqual([
      ['Pro', '2026-03-01T00:00:00Z', '2026-03-03T00:00:00Z'], ['Max 5x', '2026-03-04T00:00:00Z', '2026-03-04T00:00:00Z'],
    ])
  })

  it('R17: a line merged from two spellings shows the latest one', () => {
    expect(one([['Ultra', '2026-03-01T00:00:00Z'], ['Max 20x', '2026-04-01T00:00:00Z']]).lines[0]!.plan).toBe('Max 20x')
  })

  it('R19 and R20: a future typed plan line starts on its date and is not counted; a listed plan shows the list price beside', () => {
    const typedPlans = [
      { id: 't1', provider: 'claude', label: 'Spare', plan: 'Max 5x', cents: 9000, currency: 'EUR', count: 1, from: '2026-11-01', typedAt: '2026-12-01T00:00:00Z' },
      { id: 't2', provider: 'claude', label: 'Later', plan: 'Pro', cents: 2000, currency: 'USD', count: 2, from: '2027-01-01', typedAt: '2026-12-01T00:00:00Z' },
    ]
    const result = ledger([], { typedPlans })
    expect(result.lines[0]!.listPrice).toEqual({ monthly: 100, currency: 'USD', source: 'list price', since: '2026-04-24' })
    expect(result.total).toEqual({ EUR: 90 })
    const table = renderLedger(result, { color: false })
    expect(table).toContain("list price 100.00 USD, in CodeBurn's list since 2026-04-24")
    expect(table).toContain('starts on 2027-01-01')
  })

  it('R21: matching never repairs a name', () => {
    expect(one([['Max20x', '2026-03-01T00:00:00Z']]).lines[0]!.price).toBeNull()
  })
})
