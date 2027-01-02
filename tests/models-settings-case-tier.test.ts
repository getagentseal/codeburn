import { readFileSync } from 'node:fs'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'

import { aggregateAudit } from '../src/audit-report.js'
import {
  billedCostsFor,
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
import type { ParsedApiCall, ProjectSummary, SessionSummary } from '../src/types.js'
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

describe('a user override on the base of a speed id, in every spelling', () => {
  function makers(): string[] {
    const src = readFileSync(new URL('../src/models.ts', import.meta.url), 'utf8')
    const start = src.indexOf('const MAKER_PREFIXES')
    return [...src.slice(start, src.indexOf('])', start)).matchAll(/'([^']+)'/g)].map(m => m[1]!)
  }
  const answer = (id: string) => {
    const c = getModelCosts(id)
    return c && [c.inputCostPerToken, c.outputCostPerToken, c.cacheReadCostPerToken,
      calculateCost(id, 250_000, 10_000, 0, 0, 0, 'standard', 0, 'codex'), calculateCost(id, 300_000, 10_000, 0, 0, 0, 'fast', 0, 'codex'),
      speedPriceIsEstimated(id, 'standard'), speedPriceIsEstimated(id, 'fast'), speedPriceIsEstimated(id, 'fast', 300_000, 'codex')]
  }

  it('wins over a row found only by letter case or maker prefix', () => {
    setPriceOverrides({ 'grok-4.6-high-fast': OV })
    expect(calculateCost('GROK-4.6-HIGH-FAST', 250_000, 0, 0, 0, 0, 'standard', 0, 'codex')).toBe(calculateCost('grok-4.6-high-fast', 250_000, 0, 0, 0, 0, 'standard', 0, 'codex'))
    setPriceOverrides({ 'grok-3': OV, 'grok-4': OV })
    for (const id of ['grok-3-fast', 'GROK-3-FAST', 'Grok-3-Fast:Thinking', 'xai/grok-3-fast', 'XAI/GROK-3-FAST', 'GROK-4-FAST', 'xai/grok-4-fast']) {
      expect(isOv(getModelCosts(id)), id).toBe(true)
    }
  })

  // The override is written in lower case, as tools write ids. A :cloud form is left
  // out: its lower-case spelling takes the base override, its untagged form does not.
  it('every spelling and maker-prefixed form that resolves gives the rates and mark of the lower-case form, for every price key', () => {
    const lowerKeys = new Set(Object.keys(snapshotData).map(k => k.toLowerCase()))
    const makerList = makers()
    let checked = 0
    for (const key of priceKeys()) {
      setPriceOverrides({ [key.toLowerCase()]: OV })
      for (const word of ['fast', 'priority', 'ultrafast']) {
        for (const tag of ['', ':thinking']) {
          const id = `${key}-${word}`
          const lower = (id + tag).toLowerCase()
          const ref = answer(lower)
          if (!ref) continue
          const made = makerList.filter(m => lowerKeys.has(`${m}/${id.toLowerCase()}`)).map(m => `${m}/${id}${tag}`)
          for (const form of [...forms(id + tag), ...made.flatMap(forms)]) {
            const got = answer(form)
            // Rows that differ only by letter case, with no override involved, are not this rule.
            if (!got || (got[0] !== OV.input / 1e6 && ref[0] !== OV.input / 1e6)) continue
            checked++
            if (!got.every((v, i) => v === ref[i])) expect(got, `${form} (override ${key}) vs ${lower}`).toEqual(ref)
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(100_000)
  }, 600_000)
})

describe('a user setting written for a :thinking id', () => {
  it('an alias for the tagged id keeps the aliased model, also at the grok-4.6 long-prompt size', () => {
    setModelAliases({ 'grok-4.6:thinking': 'gpt-5.5' })
    for (const provider of [undefined, 'codex']) {
      expect(calculateCost('grok-4.6:thinking', 200_000, 0, 0, 0, 0, 'standard', 0, provider))
        .toBeCloseTo(calculateCost('gpt-5.5', 200_000, 0, 0, 0, 0, 'standard', 0, provider), 12)
    }
  })

  it('an override for the tagged id wins in any letter case', () => {
    setPriceOverrides({ 'glm-5:thinking': { input: 4, output: 8 } })
    for (const id of ['glm-5:thinking', 'GLM-5:THINKING', 'Glm-5:Thinking']) {
      expect(calculateCost(id, 1_000_000, 1_000_000, 0, 0, 0), id).toBeCloseTo(12, 9)
    }
    expect(calculateCost('GLM-5', 1_000_000, 1_000_000, 0, 0, 0)).not.toBeCloseTo(12, 9)
  })

  it('an override for a tagged id is found by its whole id in any letter case', () => {
    const id = '@cf/aisingapore/gemma-sea-lion-v4-27b-it-fast:thinking'
    setPriceOverrides({ [id]: OV })
    for (const form of forms(id)) expect(isOv(getModelCosts(form)), form).toBe(true)
  })

  it('an override for a tagged dated alias id keeps it off the dated swap in any letter case', () => {
    setPriceOverrides({ 'kimi-for-coding:thinking': OV })
    for (const id of ['kimi-for-coding:thinking', 'KIMI-FOR-CODING:THINKING']) {
      expect(pricingModelAt(id, '2026-03-01T00:00:00Z'), id).toBe(id)
      expect(isOv(getModelCosts(pricingModelAt(id, '2026-03-01T00:00:00Z'))), id).toBe(true)
    }
  })

  it('wins in every lookup for every price key: an override where the untagged override wins, an alias as its target', () => {
    const keys = priceKeys()
    let checked = 0
    for (const key of keys) {
      for (const plain of [key, `${key}-fast`]) {
        const tagged = `${plain}:thinking`
        const target = resolveCanonicalModelId(key) === 'gpt-5.5' ? 'claude-opus-4-8' : 'gpt-5.5'
        setPriceOverrides({ [plain]: OV })
        const plainWins = forms(plain).map(id => isOv(getModelCosts(id)))
        setPriceOverrides({ [tagged]: OV })
        forms(tagged).forEach((id, i) => {
          if (plainWins[i] && !isOv(getModelCosts(id))) expect(getModelCosts(id), `${id} (override ${tagged})`).toEqual(getModelCosts(plain))
        })
        setPriceOverrides({})
        const viaTarget = figures(target)
        setModelAliases({ [tagged]: target })
        const viaTagged = figures(tagged)
        if (!viaTagged.every((v, i) => typeof v === 'number' ? close(v, viaTarget[i] as number) : v === viaTarget[i])) {
          expect(viaTagged, `${tagged} aliased to ${target}`).toEqual(viaTarget)
        }
        setModelAliases({})
        checked++
      }
    }
    expect(checked).toBeGreaterThan(15_000)
  }, 600_000)
})

describe('the estimated mark follows the tier the call is billed at', () => {
  function call(model: string, provider: string, speed: CachedCall['speed'], inputTokens: number): CachedCall {
    return {
      provider, model, speed,
      usage: { inputTokens, outputTokens: 1000, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0, cacheCreationOneHourTokens: 0 },
      timestamp: '2026-12-01T10:00:00Z', tools: [], bashCommands: [], skills: [], subagentTypes: [], deduplicationKey: `${provider}:${model}:${speed}:${inputTokens}`,
    }
  }

  it('a fast call above a long-context threshold with no published Fast rate is estimated', () => {
    const tier = getModelCosts('gpt-5.5')!.longContextTiers![0]!
    expect(tier.fastMultiplier).toBe(1)
    const at = (model: string, speed: 'standard' | 'fast', prompt: number) => calculateCost(model, prompt, 1_000, 0, 0, 0, speed, 0, 'codex')
    expect(at('gpt-5.5-fast', 'standard', 300_000)).toBeCloseTo(at('gpt-5.5', 'standard', 300_000), 9)
    for (const [model, speed] of [['gpt-5.5-fast', 'standard'], ['gpt-5.5', 'fast']] as const) {
      expect(speedPriceIsEstimated(model, speed, tier.thresholdTokens, 'codex'), model).toBe(false)
      expect(speedPriceIsEstimated(model, speed, tier.thresholdTokens + 1, 'codex'), model).toBe(true)
      expect(speedPriceIsEstimated(model, speed, 300_000, 'cursor'), model).toBe(false)
      expect(cachedCallToApiCall(call(model, 'codex', speed, 100_000)).costBasis, model).toBe('calculated')
      expect(cachedCallToApiCall(call(model, 'codex', speed, 300_000)).costBasis, model).toBe('estimated')
    }
    expect(cachedCallToApiCall(call('gpt-5.5', 'codex', 'standard', 300_000)).costBasis).toBe('calculated')
  })

  it('a fast id on an ultrafast call is read at the ultrafast multiplier it is billed at', () => {
    const base = 'us.openai.gpt-6-astra'
    expect(getModelCosts(base)!.fastMultiplier).toBe(1)
    expect(getModelCosts(base)!.ultrafastMultiplier).toBeGreaterThan(1)
    expect(calculateCost(`${base}-fast`, 1_000, 1_000, 0, 0, 0, 'ultrafast')).toBeCloseTo(calculateCost(base, 1_000, 1_000, 0, 0, 0, 'ultrafast'), 12)
    expect(speedPriceIsEstimated(`${base}-fast`, 'ultrafast')).toBe(false)
    expect(speedPriceIsEstimated(`${base}-fast`, 'standard')).toBe(true)
  })

  it('is set exactly where the billed multiplier is one, either side of every long-context threshold', () => {
    const snapshot = snapshotData as unknown as Record<string, unknown[]>
    const keys = Object.keys(snapshot).filter(k => snapshot[k]![5] && !/[-.](fast|ultrafast|priority)(?=$|[-.[@:])/i.test(k))
    let checked = 0
    for (const key of keys) {
      for (const id of [key, `${key}-fast`, `${key}-priority`, `${key}-ultrafast`]) {
        const costs = getModelCosts(id)
        if (!costs || (costs.inputCostPerToken === 0 && costs.outputCostPerToken === 0)) continue
        for (const { thresholdTokens: threshold } of costs.longContextTiers ?? []) {
          for (const speed of ['standard', 'fast', 'ultrafast'] as const) {
            const unit = (prompt: number) => {
              const r = tieredCostsFor(id, costs, prompt, 'codex')
              return prompt * r.inputCostPerToken + 1_000 * r.outputCostPerToken
            }
            const applied = (prompt: number) => calculateCost(id, prompt, 1_000, 0, 0, 0, speed, 0, 'codex') / unit(prompt)
            const below = speedPriceIsEstimated(id, speed, threshold, 'codex')
            const billedAtTier = below || !close(applied(threshold), 1)
            const above = speedPriceIsEstimated(id, speed, threshold + 1, 'codex')
            const expected = billedAtTier && close(applied(threshold + 1), 1)
            if (above !== expected) expect(above, `${id} ${speed} above ${threshold}`).toBe(expected)
            checked++
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(3_000)
  }, 600_000)
})

describe('every consumer that re-prices a call reads the main path\'s rates', () => {
  function project(calls: ParsedApiCall[]): ProjectSummary {
    const session = {
      sessionId: 's1', project: 'p', firstTimestamp: calls[0]!.timestamp, lastTimestamp: calls[0]!.timestamp,
      totalCostUSD: 0, totalInputTokens: 0, totalOutputTokens: 0, totalCacheReadTokens: 0, totalCacheWriteTokens: 0, apiCalls: 0,
      turns: [{ userMessage: 't', assistantCalls: calls, timestamp: calls[0]!.timestamp, sessionId: 's1', category: 'feature', retries: 0, hasEdits: false }],
      modelBreakdown: {}, toolBreakdown: {}, mcpBreakdown: {}, bashBreakdown: {}, categoryBreakdown: {}, skillBreakdown: {},
    } as unknown as SessionSummary
    return { project: 'p', projectPath: 'p', sessions: [session], totalCostUSD: 0, totalApiCalls: 0 }
  }
  const PROMPTS = [150_000, 250_000, 300_000]
  function calls(model: string, provider: string): ParsedApiCall[] {
    return PROMPTS.map((inputTokens, i) => ({
      provider, model, costUSD: 0, speed: 'standard', timestamp: '2026-12-01T10:00:00.000Z',
      usage: { inputTokens, outputTokens: 10_000, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0 },
      tools: [], mcpTools: [], skills: [], hasAgentSpawn: false, hasPlanMode: false, bashCommands: [], deduplicationKey: `${provider}:${model}:${i}`,
    }) as ParsedApiCall)
  }
  /** The main path's cost of the same calls with the speed multiplier it billed taken out. */
  function mainAtX1(model: string, provider: string): number {
    return PROMPTS.reduce((sum, prompt) => {
      const billed = billedCostsFor(model, prompt, provider)
      const cost = calculateCost(model, prompt, 10_000, 0, 0, 0, 'standard', 0, provider)
      if (!billed || cost === 0) return sum
      const x1 = prompt * billed.inputCostPerToken + 10_000 * billed.outputCostPerToken
      const multipliers = [1, billed.fastMultiplier, billed.ultrafastMultiplier ?? 1]
      return sum + (multipliers.map(m => cost / m).find(v => close(v, x1)) ?? cost)
    }, 0)
  }

  it('audit recomputes a call priced by an override inherited from its speed base at the override, as the main path bills it', async () => {
    setPriceOverrides({ 'cursor-grok-4.6-high': { input: 1, output: 2 } })
    const [row] = await aggregateAudit([project(calls('cursor-grok-4.6-high-fast', 'claude').slice(1, 2))])
    expect(row!.cost.recomputedTotalUSD).toBeCloseTo(calculateCost('cursor-grok-4.6-high-fast', 250_000, 10_000, 0, 0, 0, 'standard', 0, 'claude'), 12)
    expect(row!.cost.recomputedTotalUSD).toBeCloseTo(0.27, 12)
  })

  it('audit rates equal the main path for every price key, spelling and setting', async () => {
    let checked = 0
    for (const key of priceKeys()) {
      const target = resolveCanonicalModelId(key) === 'gpt-5.5' ? 'claude-opus-4-8' : 'gpt-5.5'
      const ids = [...new Set([key, key.toUpperCase(), `${key}:thinking`, `${key}-fast`, `${key}-FAST`.toUpperCase(), `${key}-ultrafast`])]
      for (const settings of [{}, { ov: { [key.toLowerCase()]: OV } }, { ov: { [`${key}-fast`.toLowerCase()]: OV } }, { al: { [key]: target } }]) {
        setPriceOverrides(settings.ov ?? {})
        setModelAliases(settings.al ?? {})
        for (const provider of ['claude', 'cursor']) {
          const rows = await aggregateAudit([project(ids.flatMap(id => calls(id, provider)))])
          for (const row of rows) {
            const expected = mainAtX1(row.model, provider)
            checked++
            if (!close(row.cost.recomputedTotalUSD, expected)) expect(row.cost.recomputedTotalUSD, `${row.model} ${provider} ${JSON.stringify(settings)}`).toBe(expected)
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(300_000)
  }, 900_000)
})

