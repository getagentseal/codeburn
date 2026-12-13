import { readFileSync } from 'node:fs'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'

import {
  calculateCost,
  calculateLocalModelSavings,
  findUnpricedModels,
  getModelCosts,
  getShortModelName,
  isExpectedFreeModel,
  isFlatRateModel,
  isStandInPricedAt,
  loadPricing,
  pricingModelAt,
  resolveCanonicalModelId,
  setFlatRateModels,
  setFlatRateRemoved,
  setLocalModelSavings,
  setModelAliases,
  setPriceDiscounts,
  setPriceOverrides,
  speedPriceIsEstimated,
} from '../src/models.js'
import snapshotData from '../src/data/litellm-snapshot.json' with { type: 'json' }
import fallbackData from '../src/data/pricing-fallback.json' with { type: 'json' }

// No price file has a `:thinking` row, so every expectation is the untagged id
// priced through the same lookup; no rate is written down here. A `:cloud` id
// keeps the answer main gives it.

const M = 1_000_000

function rates(model: string): number[] {
  return [
    calculateCost(model, M, 0, 0, 0, 0, 'standard', 0, undefined, false, 0),
    calculateCost(model, 0, M, 0, 0, 0, 'standard', 0, undefined, false, 0),
    calculateCost(model, 0, 0, M, 0, 0, 'standard', 0, undefined, false, 0),
    calculateCost(model, 0, 0, 0, M, 0, 'standard', 0, undefined, false, 0),
    calculateCost(model, M, M, 0, 0, 0, 'fast', 0, undefined, false, 0),
    calculateCost(model, 300_000, M, 0, 0, 0, 'standard', 0, 'claude', false),
  ]
}

const listed = (model: string) => findUnpricedModels([{ model, calls: 1, cost: 0, tokens: 1 }]).length === 1

function sameAs(tagged: string, plain: string): boolean {
  const [a, b] = [rates(tagged), rates(plain)]
  return a.every((v, i) => Math.abs(v - b[i]!) <= 1e-9 * Math.max(1, Math.abs(v)))
    && speedPriceIsEstimated(tagged, 'standard') === speedPriceIsEstimated(plain, 'standard')
    && listed(tagged) === listed(plain)
    && isExpectedFreeModel(tagged) === isExpectedFreeModel(plain)
}

function expectSameAs(tagged: string, plain: string): void {
  expect(rates(tagged), tagged).toEqual(rates(plain))
  expect(speedPriceIsEstimated(tagged, 'standard'), tagged).toBe(speedPriceIsEstimated(plain, 'standard'))
  expect(listed(tagged), tagged).toBe(listed(plain))
}

const snapshot = snapshotData as unknown as Record<string, number[]>
const fallback = fallbackData as unknown as Record<string, number[]>

function builtinAliasIds(): string[] {
  const src = readFileSync(new URL('../src/models.ts', import.meta.url), 'utf8')
  const start = src.indexOf('const BUILTIN_ALIASES')
  const block = src.slice(start, src.indexOf('\n}\n', start))
  return [...block.matchAll(/^\s*'([^']+)'\s*:/gm)].map(m => m[1]!)
}

beforeAll(async () => {
  await loadPricing()
})

afterEach(() => {
  setModelAliases({})
  setPriceOverrides({})
  setPriceDiscounts({})
  setLocalModelSavings({})
  setFlatRateModels([])
  setFlatRateRemoved([])
})

describe('a :thinking tag prices as the untagged id', () => {
  it('every price key and built-in alias costs what it costs untagged, mark and unpriced listing included', () => {
    const aliases = builtinAliasIds()
    expect(aliases.length).toBeGreaterThan(50)
    const ids = [...new Set([...Object.keys(snapshot), ...Object.keys(fallback), ...aliases])]
    let checked = 0
    for (const id of ids) {
      if (!sameAs(`${id}:thinking`, id)) expectSameAs(`${id}:thinking`, id)
      checked++
    }
    expect(checked).toBeGreaterThan(9_500)
  }, 180_000)

  it('an Opus 4.8 id with a tag is priced as Opus 4.8, not from the Opus 4 row', () => {
    expect(rates('claude-opus-4-8')).not.toEqual(rates('claude-opus-4'))
    expectSameAs('claude-opus-4-8:thinking', 'claude-opus-4-8')
  })

  it('upper and mixed case tags are stripped', () => {
    for (const id of ['claude-opus-4-8', 'glm-5', 'gpt-5.5', 'CLAUDE-OPUS-4-8', 'Kimi-K2.6']) {
      for (const tag of [':THINKING', ':Thinking', ':tHiNkInG']) expectSameAs(id + tag, id)
    }
  })

  it('a tag after a dated suffix, a provider or router prefix, or a bracket tag', () => {
    for (const id of [
      'claude-opus-4-8-20260416', 'anthropic/claude-opus-4-8', 'openrouter/anthropic/claude-opus-4.8',
      'cliproxy/claude-opus-4-8', 'claude-opus-4-8[1m]', 'cliproxy/glm-5[1m]', 'us.anthropic.claude-opus-4-8-v1:0',
    ]) {
      expectSameAs(`${id}:thinking`, id)
    }
  })

  it('a tag before or after an @ version is stripped and the version kept', () => {
    expectSameAs('claude-opus-4-8:thinking@20260101', 'claude-opus-4-8@20260101')
    expectSameAs('claude-opus-4-8@20260101:thinking', 'claude-opus-4-8@20260101')
    expectSameAs('vertex_ai/codestral@2405:thinking', 'vertex_ai/codestral@2405')
  })

  it('a long-context tier applies as it does untagged', () => {
    for (const id of ['grok-4.6', 'claude-sonnet-4-5', 'gpt-5.5']) {
      expect(calculateCost(`${id}:thinking`, 400_000, M, 0, 0, 0, 'standard', 0, 'codex'), id)
        .toBeCloseTo(calculateCost(id, 400_000, M, 0, 0, 0, 'standard', 0, 'codex'), 9)
    }
  })

  it('a date-dependent alias follows the call date as it does untagged', () => {
    for (const id of ['kimi-for-coding', 'codex-auto-review']) {
      for (const at of ['2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z', '2026-05-01T00:00:00Z', '2026-10-01T00:00:00Z']) {
        expect(rates(pricingModelAt(`${id}:thinking`, at)), `${id} ${at}`).toEqual(rates(pricingModelAt(id, at)))
        expect(isStandInPricedAt(`${id}:thinking`, at)).toBe(isStandInPricedAt(id, at))
      }
    }
  })

  it('a tagged id is not a local model; one whose untagged form is unpriced is listed; a local tag stays local', () => {
    expect(isExpectedFreeModel('glm-5:thinking')).toBe(false)
    expect(getModelCosts('nosuchmodel-9:thinking')).toBeNull()
    expect(listed('nosuchmodel-9:thinking')).toBe(true)
    expect(listed('qwen3:8b:thinking')).toBe(false)
    expect(listed('qwen3:8b')).toBe(false)
  })

  it('names, report keys and grouping keep the tag as main shows them', () => {
    const NAMES: [string, string, string][] = [
      ['claude-opus-4-8:thinking', 'Opus 4.8', 'claude-opus-4-8:thinking'],
      ['claude-opus-4-8[1m]:thinking', 'Opus 4.8', 'claude-opus-4-8[1m]:thinking'],
      ['anthropic/claude-opus-4-8:cloud', 'Opus 4.8', 'claude-opus-4-8:cloud'],
      ['glm-5:thinking', 'glm-5:thinking', 'glm-5:thinking'],
      ['gpt-5.5:cloud', 'gpt-5.5:cloud', 'gpt-5.5:cloud'],
    ]
    for (const [id, short, canonical] of NAMES) {
      expect(getShortModelName(id), id).toBe(short)
      expect(resolveCanonicalModelId(id), id).toBe(canonical)
    }
  })
})

describe('a :cloud id keeps the answer main gives it', () => {
  it('rates, mark, unpriced listing and local treatment are main\'s', () => {
    const MAIN: [string, string | null, boolean][] = [
      ['claude-opus-4-8:cloud', 'claude-opus-4', false],
      ['CLAUDE-OPUS-4-8:Cloud', 'claude-opus-4-8', false],
      ['glm-4.6:cloud', 'glm-4.6', false],
      ['gpt-5.5-fast:cloud', 'gpt-5.5-fast', false],
      ['grok-4.7-turbo:cloud', 'grok-4.7-turbo', true],
      ['nosuchmodel-9:cloud', null, false],
    ]
    for (const [id, pricedAs, estimated] of MAIN) {
      if (pricedAs) expect(rates(id), id).toEqual(rates(pricedAs))
      else expect(getModelCosts(id), id).toBeNull()
      expect(speedPriceIsEstimated(id, 'standard'), id).toBe(estimated)
      expect(listed(id), id).toBe(false)
      expect(isExpectedFreeModel(id), id).toBe(true)
    }
    expect(pricingModelAt('kimi-for-coding:cloud', '2026-02-01T00:00:00Z')).toBe('kimi-for-coding:cloud')
    expect(isStandInPricedAt('kimi-for-coding:cloud', '2026-10-01T00:00:00Z')).toBe(false)
  })
})

describe('tags with a meaning of their own are untouched', () => {
  it('a :batch or :tee row and a Bedrock version keep their own row', () => {
    for (const key of ['gpt-6.2-astra:batch', 'glm-5.2:tee', 'anthropic.claude-3-haiku-20240307-v1:0']) {
      const row = fallback[key] ?? snapshot[key]
      expect(row, key).toBeDefined()
      expect(rates(key).slice(0, 2), key).toEqual([row![0]! * M, row![1]! * M].map(v => expect.closeTo(v, 9)))
    }
  })
})

describe('user settings for a tagged id', () => {
  it('an exact override or alias on the tagged id wins', () => {
    setPriceOverrides({ 'glm-5:thinking': { input: 1, output: 2 } })
    expect(rates('glm-5:thinking').slice(0, 2)).toEqual([1, 2].map(v => expect.closeTo(v, 9)))
    setPriceOverrides({})
    setModelAliases({ 'glm-5:thinking': 'gpt-5.5' })
    expect(rates('glm-5:thinking')).toEqual(rates('gpt-5.5'))
  })

  it('an override or alias on the untagged id applies to its tagged forms', () => {
    setPriceOverrides({ 'glm-5': { input: 1, output: 2 } })
    expectSameAs('glm-5:thinking', 'glm-5')
    setPriceOverrides({})
    setModelAliases({ 'glm-5': 'gpt-5.5' })
    expectSameAs('glm-5:thinking', 'gpt-5.5')
  })

  it('a zero-rate override on the untagged id declares the tagged id free too', () => {
    setPriceOverrides({ 'nosuchmodel-9': { input: 0, output: 0 } })
    for (const id of ['nosuchmodel-9', 'nosuchmodel-9:thinking']) {
      expect(listed(id), id).toBe(false)
      expect(isExpectedFreeModel(id), id).toBe(true)
    }
  })

  it('a discount on the untagged id applies to the tagged id; one on the tagged id wins', () => {
    const billed = (id: string) => calculateCost(id, M, M, 0, 0, 0, 'standard', 0, undefined, true)
    const list = billed('glm-5')
    setPriceDiscounts({ 'glm-5': 50 })
    expect(billed('glm-5:thinking')).toBeCloseTo(list / 2, 9)
    setPriceDiscounts({ 'glm-5:input': 50 })
    expect(billed('glm-5:thinking')).toBeCloseTo(billed('glm-5'), 9)
    setPriceDiscounts({ 'glm-5': 50, 'glm-5:thinking': 10 })
    expect(billed('glm-5:thinking')).toBeCloseTo(list * 0.9, 9)
  })

  it('a local-savings mapping on the untagged id applies to the tagged id; one on the tagged id wins', () => {
    const savings = (id: string) => calculateLocalModelSavings(id, M, M, 0, 0, 0)
    setLocalModelSavings({ 'my-local-model': 'gpt-5.5' })
    expect(savings('my-local-model:thinking')).toEqual(savings('my-local-model'))
    expect(savings('my-local-model:thinking')?.baselineModel).toBe('gpt-5.5')
    expect(listed('my-local-model:thinking')).toBe(false)
    expect(isExpectedFreeModel('my-local-model:thinking')).toBe(true)
    setLocalModelSavings({ 'my-local-model': 'gpt-5.5', 'my-local-model:thinking': 'glm-5' })
    expect(savings('my-local-model:thinking')?.baselineModel).toBe('glm-5')
  })

  it('a flat-rate entry or opt-out on the untagged id applies to the tagged id; one on the tagged id wins', () => {
    setFlatRateModels(['my-plan-model'])
    expect(isFlatRateModel('my-plan-model:thinking')).toBe(true)
    expect(listed('my-plan-model:thinking')).toBe(false)
    setFlatRateRemoved(['my-plan-model:thinking'])
    expect(isFlatRateModel('my-plan-model:thinking')).toBe(false)
    setFlatRateModels([])
    setFlatRateRemoved(['auto'])
    expect(isFlatRateModel('auto:thinking')).toBe(isFlatRateModel('auto'))
  })
})
