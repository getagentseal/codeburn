import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { setActiveCurrency } from '../../lib/format'
import type { JsonPlanSummary } from '../../lib/types'
import { amountOf, LIST_PRICES, priceKey, priceOf, readPrices, writePrices } from './prices'

const preset = (id: JsonPlanSummary['id'], budget: number) => ({ id, budget }) as JsonPlanSummary
const usd = (tool: string, label: string | null, own = {}, plan?: JsonPlanSummary) => priceOf(tool, label, plan, own, 'USD')

beforeEach(() => setActiveCurrency({ code: 'USD', symbol: '$', rate: 1 }))
afterEach(() => vi.unstubAllGlobals())

describe('the list prices', () => {
  it('are the ones the command line tool uses', () => {
    const source = readFileSync(join(__dirname, '../../../../src/plans.ts'), 'utf8')
    for (const [id, { usd: amount }] of Object.entries(LIST_PRICES)) {
      expect([id, Number(new RegExp(`'${id}': \\{\\s+id: '${id}',\\s+monthlyUsd: ([\\d.]+)`).exec(source)?.[1])]).toEqual([id, amount])
    }
  })

  it('say from which month they are, in the shown currency', () => {
    expect(usd('claude', 'Max 5x')).toMatchObject({ amount: 100, from: '2026-04' })
    expect(['Pro', 'Ultra'].map(name => usd('claude', name)?.amount)).toEqual([20, 200])
    expect(['SuperGrok', 'SuperGrok Heavy'].map(name => usd('grokbot', name)?.amount)).toEqual([30, 300])
    expect(['gemini', 'antigravity'].map(tool => usd(tool, 'Google AI Pro')?.amount)).toEqual([19.99, 19.99])
    setActiveCurrency({ code: 'EUR', symbol: '€', rate: 0.5 })
    expect(priceOf('claude', 'Pro', undefined, {}, 'EUR')).toMatchObject({ amount: 10, from: '2026-04' })
  })

  it('are not guessed from a name that could be either of two plans, or that nobody has a price for', () => {
    for (const [tool, label] of [['claude', 'Max'], ['claude', null], ['gemini', 'Google AI Ultra'], ['codex', 'Plus'], ['kimi', 'Allegretto'], ['copilot', 'Pro']] as const) expect(usd(tool, label)).toBeNull()
  })
})

describe('the price of a plan', () => {
  it('is what the person typed, then its own list price, then the plan chosen in Settings', () => {
    const own = { [priceKey('claude', 'Max 5x')]: { amount: 90, currency: 'USD' } }
    expect(usd('claude', 'Max 5x', own, preset('claude-max', 200))).toEqual({ amount: 90 })
    expect(usd('claude', 'Max 5x', {}, preset('claude-max', 200))).toMatchObject({ amount: 100 })
    expect(usd('claude', 'Max', {}, preset('claude-max', 200))).toEqual({ amount: 200, from: '2026-04', plan: 'claude-max' })
  })

  it('typed for one plan is not the price of the next one', () => {
    const own = { [priceKey('codex', 'Plus')]: { amount: 23, currency: 'USD' } }
    expect(usd('codex', ' PLUS ', own)).toEqual({ amount: 23 })
    expect(usd('codex', 'Pro', own)).toBeNull()
  })

  it('typed in another currency is not used', () => {
    expect(usd('codex', 'Plus', { [priceKey('codex', 'Plus')]: { amount: 23, currency: 'EUR' } })).toBeNull()
  })

  it('is free only when the plan says so or somebody typed zero', () => {
    expect(usd('codex', 'Free')).toEqual({ amount: 0, free: true })
    expect(usd('codex', 'Plus', { [priceKey('codex', 'Plus')]: { amount: 0, currency: 'USD' } })).toEqual({ amount: 0, free: true })
    expect(usd('codex', 'Freedom')).toBeNull()
  })
})

it.each([['20', 20], [' 19.99 ', 19.99], ['19,99', 19.99], ['$1,200', 1200], ['1.200', 1200], ['20 €', 20], ['0', 0], ['-5', null], ['', null], ['abc', null], ['1.2.3', null], ['19.999.9', null]])('reads "%s" as an amount', (text, amount) => {
  expect(amountOf(text)).toBe(amount)
})

it('keeps what was typed, and survives a broken store', () => {
  const kept = new Map<string, string>()
  vi.stubGlobal('localStorage', { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, value) } })
  expect(readPrices()).toEqual({})
  writePrices({ 'codex|plus': { amount: 23, currency: 'USD' } })
  expect(readPrices()).toEqual({ 'codex|plus': { amount: 23, currency: 'USD' } })
  for (const [text, left] of [['{', {}], ['null', {}], ['{"a|b":{"amount":-1,"currency":"USD"},"c|d":{"amount":"5","currency":"USD"},"e|f":null,"g|h":{"amount":5,"currency":"USD"}}', { 'g|h': { amount: 5, currency: 'USD' } }]] as const) {
    kept.set([...kept.keys()][0], text)
    expect(readPrices()).toEqual(left)
  }
})
