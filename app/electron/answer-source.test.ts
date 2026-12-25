import { describe, expect, it } from 'vitest'

import { joinSources, readSource, sourceOf, withSource, type AnswerSource } from './answer-source'

const asOf = '2026-12-23T13:03:00.000Z'

describe('readSource', () => {
  it('reads the three fields of a frame', () => {
    expect(readSource({ id: 1, ok: true, output: '{}', source: 'database', asOf })).toEqual({ source: 'database', asOf })
    expect(readSource({ source: 'logs', reason: 'filling', asOf })).toEqual({ source: 'logs', reason: 'filling', asOf })
    expect(readSource({ source: 'logs', asOf })).toEqual({ source: 'logs', asOf })
  })

  it('says nothing for a frame without them, or with fields it cannot trust', () => {
    for (const frame of [
      null, undefined, 'database', {}, { id: 1, ok: true, output: '{}' }, { source: 'database' }, { asOf },
      { source: 'cloud', asOf }, { source: 'logs', asOf: 'soon' }, { source: 'logs', asOf: 1 },
    ]) expect(readSource(frame)).toBeUndefined()
  })

  it('keeps a reason only beside the logs, and only one word', () => {
    expect(readSource({ source: 'database', reason: 'filling', asOf })).toEqual({ source: 'database', asOf })
    expect(readSource({ source: 'logs', reason: 'Error: /Users/x/usage.sqlite', asOf })).toEqual({ source: 'logs', asOf })
  })
})

it('carries on that macOS waits for the user, whatever answered', () => {
  const held = readSource({ source: 'database', asOf, held: true })
  expect(held).toEqual({ source: 'database', asOf, held: true })
  expect(readSource({ source: 'logs', reason: 'filling', asOf, held: true })).toEqual({ source: 'logs', reason: 'filling', asOf, held: true })
  expect(joinSources([held, { source: 'logs', reason: 'filling', asOf }])).toEqual({ source: 'logs', reason: 'filling', asOf, held: true })
})

describe('withSource', () => {
  it('leaves the payload as it was', () => {
    const payload = { rows: [1, 2] }
    const before = JSON.stringify(payload)
    expect(withSource(payload, { source: 'database', asOf })).toBe(payload)
    expect(JSON.stringify(payload)).toBe(before)
    expect(Reflect.ownKeys(payload)).toEqual(['rows'])
    expect(sourceOf(payload)).toEqual({ source: 'database', asOf })
  })

  it('takes payloads that are no object, and a missing source', () => {
    expect(withSource(null, { source: 'logs', asOf })).toBeNull()
    expect(sourceOf(null)).toBeUndefined()
    expect(sourceOf(withSource({}, undefined))).toBeUndefined()
  })
})

describe('joinSources', () => {
  const database: AnswerSource = { source: 'database', asOf: '2026-12-23T10:00:00.000Z' }
  const logs: AnswerSource = { source: 'logs', asOf: '2026-12-23T12:00:00.000Z' }
  const filling: AnswerSource = { source: 'logs', reason: 'filling', asOf: '2026-12-23T11:00:00.000Z' }

  it('names the logs when one part came from them, with the reason and the oldest time', () => {
    expect(joinSources([database, database])).toEqual(database)
    expect(joinSources([database, logs])).toEqual({ source: 'logs', asOf: database.asOf })
    expect(joinSources([logs, filling, database])).toEqual({ source: 'logs', reason: 'filling', asOf: database.asOf })
    expect(joinSources([filling, logs])).toEqual({ ...filling })
  })

  it('names nothing when a part has no source, or there is no part', () => {
    expect(joinSources([database, undefined])).toBeUndefined()
    expect(joinSources([])).toBeUndefined()
  })
})
