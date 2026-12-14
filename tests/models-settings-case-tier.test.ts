import { readFileSync } from 'node:fs'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'

import {
  calculateCost,
  getModelCosts,
  loadPricing,
  pricingModelAt,
  resolveCanonicalModelId,
  setModelAliases,
  setPriceOverrides,
  speedPriceIsEstimated,
  tieredCostsFor,
  type ModelCosts,
} from '../src/models.js'
import { cachedCallToApiCall } from '../src/parser.js'
import type { CachedCall } from '../src/session-cache.js'
import snapshotData from '../src/data/litellm-snapshot.json' with { type: 'json' }
import fallbackData from '../src/data/pricing-fallback.json' with { type: 'json' }

// Every expectation is a user setting or the lookup's own answer for another
// id; no catalog rate is written down here.

const OV = { input: 1.234567, output: 2.345678 }
const isOv = (c: ModelCosts | null) => !!c && c.inputCostPerToken === OV.input / 1e6 && c.outputCostPerToken === OV.output / 1e6
const mixed = (s: string) => s.toLowerCase().replace(/(^|[-./:_@])([a-z])/g, (_, a: string, b: string) => a + b.toUpperCase())
const forms = (s: string) => [s, s.toLowerCase(), s.toUpperCase(), mixed(s)]
const close = (a: number, b: number) => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b))

function priceKeys(): string[] {
  const src = readFileSync(new URL('../src/models.ts', import.meta.url), 'utf8')
  const start = src.indexOf('const BUILTIN_ALIASES')
  const aliases = [...src.slice(start, src.indexOf('\n}\n', start)).matchAll(/^\s*'([^']+)'\s*:/gm)].map(m => m[1]!)
  return [...new Set([...Object.keys(snapshotData), ...Object.keys(fallbackData), ...aliases])]
    .filter(k => !k.includes('@') && !/[-.](fast|ultrafast|priority|turbo|highspeed|instant|lightning)(?=$|[-.[:])/i.test(k))
}

/** Cost of a call at several prompt sizes either side of the grok-4.6 and long-context thresholds, with its marks. */
function figures(model: string): (number | boolean)[] {
  const out: (number | boolean)[] = []
  for (const [prompt, provider] of [[1_000, undefined], [199_999, 'codex'], [200_000, 'codex'], [272_001, 'codex'], [300_000, undefined]] as const) {
    for (const speed of ['standard', 'fast'] as const) {
      out.push(calculateCost(model, prompt, 10_000, 0, 0, 0, speed, 0, provider))
      out.push(speedPriceIsEstimated(model, speed, prompt, provider))
    }
  }
  return out
}

function expectSameFigures(actual: string, expected: string): void {
  const [a, b] = [figures(actual), figures(expected)]
  a.forEach((v, i) => {
    if (typeof v === 'number') expect(close(v, b[i] as number), `${actual} vs ${expected} [${i}]: ${v} / ${b[i]}`).toBe(true)
    else expect(v, `${actual} vs ${expected} [${i}]`).toBe(b[i])
  })
}

beforeAll(async () => {
  await loadPricing()
})

afterEach(() => {
  setModelAliases({})
  setPriceOverrides({})
})

describe('a user override on the base of a speed id', () => {
  it('prices the speed id in every letter case', () => {
    setPriceOverrides({ 'gpt-5.5': { input: 1, output: 2 } })
    for (const id of ['gpt-5.5-fast', 'GPT-5.5-FAST', 'Gpt-5.5-Fast']) {
      expect(getModelCosts(id), id).toEqual(getModelCosts('gpt-5.5'))
      expect(calculateCost(id, 1_000_000, 1_000_000, 0, 0, 0), id).toBeCloseTo(3, 9)
      expect(speedPriceIsEstimated(id, 'standard'), id).toBe(false)
    }
  })

  it('is never discarded for any price key, word and letter case', () => {
    const keys = priceKeys()
    let checked = 0
    for (const key of keys) {
      const ids = ['fast', 'priority', 'ultrafast'].flatMap(word => forms(`${key}-${word}`).map((id, i) => [id, forms(key)[i]!] as const))
      setPriceOverrides({})
      // A speed id priced from its base shares the base row; one with a row of its own does not.
      const derived = new Map(ids.map(([id, base]) => [id, getModelCosts(id) === null || getModelCosts(id) === getModelCosts(base)]))
      const own = new Map(ids.map(([id]) => [id, getModelCosts(id)]))
      setPriceOverrides({ [key]: OV })
      for (const [id, base] of ids) {
        if (!isOv(getModelCosts(base))) continue
        checked++
        if (derived.get(id)) {
          if (!isOv(getModelCosts(id))) expect(getModelCosts(id), `${id} (base ${base} is overridden)`).toEqual(getModelCosts(base))
        } else if (!isOv(getModelCosts(id)) && getModelCosts(id) !== own.get(id)) {
          expect(getModelCosts(id), `${id} keeps its own row`).toBe(own.get(id))
        }
      }
    }
    expect(checked).toBeGreaterThan(50_000)
  }, 600_000)
})
