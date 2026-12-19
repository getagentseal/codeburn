import { describe, expect, it } from 'vitest'
import { sameNumber } from '../src/payload-equality.js'
import { alignNumbers } from './helpers/menubar-equality.js'
import { comparePayload } from '../src/shadow/payload.js'

describe('payload equality rule', () => {
  it('treats float summation order as equal and anything larger as a difference', () => {
    expect(sameNumber(0.1 + 0.2 + 0.3, 0.3 + 0.2 + 0.1)).toBe(true)
    expect(sameNumber(123.456, 123.456 * (1 + 7.4e-12))).toBe(true)
    expect(sameNumber(123.456, 123.456 * (1 + 1e-6))).toBe(false)
    expect(sameNumber(0, 5e-10)).toBe(true)
    expect(sameNumber(0, 2e-9)).toBe(false)
  })

  it('needs counts to match exactly', () => {
    expect(sameNumber(5, 6)).toBe(false)
    expect(sameNumber(1e12, 1e12 + 1)).toBe(false)
  })

  it('is the rule the test helper and the sampler apply', () => {
    const normal = { current: { cost: 123.456, calls: 3, name: 'a' }, history: { daily: [{ date: 'd', cost: 1 }] } }
    const noise = { current: { cost: 123.456 * (1 + 7.4e-12), calls: 3, name: 'a' }, history: { daily: [{ date: 'd', cost: 1 + 7.4e-12 }] } }
    const drift = { ...noise, current: { ...noise.current, cost: 123.456 * (1 + 1e-6) } }
    const count = { ...noise, current: { ...noise.current, calls: 4 } }
    expect(alignNumbers(normal, noise)).toEqual(normal)
    expect(alignNumbers(normal, drift)).not.toEqual(normal)
    expect(alignNumbers(normal, count)).not.toEqual(normal)
    const json = (value: unknown) => JSON.stringify(value)
    expect(comparePayload(json(noise), json(normal), 'v')).toBeUndefined()
    expect(comparePayload(json(drift), json(normal), 'v')?.field).toBe('payload.current.cost')
    expect(comparePayload(json(count), json(normal), 'v')?.field).toBe('payload.current.calls')
  })
})
