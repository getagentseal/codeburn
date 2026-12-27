import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { setCurrentLocale } from '../../i18n'
import type { PlanLook } from '../overview/plans'
import { closed, merged, open, pullOf } from '../pulls/sample'
import { dearOf, decidingOf, hoursOf, lanesOf, liveOf, roomOf, roomsOf, rowsOf, sinceText, waitingOf, workedOf, type Worked } from './rules'
import { at, dayBlock, dayPayload, liveOne, NOW, TODAY } from './sample'

const zone = process.env.TZ
beforeEach(() => { setCurrentLocale('en'); vi.useFakeTimers({ toFake: ['Date'], now: NOW }) })
afterEach(() => { vi.useRealTimers(); if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone })

describe('the time the numbers are from', () => {
  it('stands beside the day, and only the day where they are not of it', () => {
    vi.setSystemTime(new Date(2026, 11, 22, 12, 20))
    expect(sinceText(dayPayload())).toBe('Tuesday, December 22, as of 12:00')
    expect(sinceText(null)).toBe('Tuesday, December 22')
    expect(sinceText({ ...dayPayload(), generated: 'broken' })).toBe('Tuesday, December 22')
    vi.setSystemTime(new Date(2026, 11, 23, 0, 1))
    expect(sinceText(dayPayload())).toBe('Wednesday, December 23')
  })
})

describe('the sessions of a day', () => {
  it('know their names, their work and their price for one call', () => {
    const [first, second] = workedOf(dayBlock())
    expect(first).toMatchObject({ id: 's1', tool: 'claude', folder: '-w-api', project: 'api', model: 'Opus 5.5', title: 'Fix the login', cost: 30, estimated: false, prompts: 12, call: [0.1, 0.2] })
    expect(first!.at).toEqual([at(22, 9), at(22, 9, 40), at(22, 10, 30), at(22, 11)].map(minute => minute * 60_000))
    expect(second).toMatchObject({ estimated: true, project: 'site' })
    expect(second).not.toHaveProperty('title')
    expect(second).not.toHaveProperty('call')
  })

  it('have only their start with an older command line tool, and no project where none is recorded', () => {
    const block = dayBlock({}, { course: undefined, list: [['a', 0, -1, -1, at(22, 9), 3, 1, 0, 0]] })
    expect(workedOf(block)[0]).toMatchObject({ project: null, model: null, at: [at(22, 9) * 60_000, at(22, 9) * 60_000] })
  })

  const one = (id: string, project: string | null, cost: number, ...times: number[]): Worked => ({ key: id, id, tool: 'claude', folder: '', project, model: null, cost, estimated: false, prompts: 1, at: times })

  it('stand in one row for each project, the costliest first, by their time', () => {
    const { rows, untimed } = rowsOf([one('a', 'api', 9, 50, 60), one('b', 'web', 8, 5, 6), one('c', 'web', 4, 1, 2), one('d', null, 2, 7, 8), one('e', 'api', 1)])
    expect(rows.map(row => [row.project, row.cost, row.sessions.map(session => session.id)])).toEqual([['web', 12, ['c', 'b']], ['api', 10, ['a']], [null, 2, ['d']]])
    expect(untimed.map(session => session.id)).toEqual(['e'])
  })

  it('give no row to a project of which no time is known', () => {
    expect(rowsOf([one('a', 'api', 9)]).rows).toEqual([])
  })
})

describe('the hours', () => {
  const clock = (hours: number[]) => hours.map(hour => new Date(hour).getHours())
  const local = (day: number, hour: number, minute = 0, month = 11) => new Date(2026, month, day, hour, minute).getTime()

  it('go from eight to six, and further where something was used', () => {
    expect(clock(hoursOf(TODAY, []))).toEqual([8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18])
    expect(clock(hoursOf(TODAY, [local(22, 6, 30), local(22, 20, 10)]))).toEqual([6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21])
    expect(hoursOf(TODAY, [local(22, 0), local(23, 0)])).toHaveLength(25)
    expect(hoursOf(TODAY, [local(22, 23, 59)]).at(-1)).toBe(local(23, 0))
  })

  it('hold all that was used in the day of another time zone', () => {
    const hours = hoursOf(TODAY, [local(22, 3), local(23, 2, 30)])
    expect([hours[0], hours.at(-1)]).toEqual([local(22, 3), local(23, 3)])
    expect(hoursOf(TODAY, [local(21, 19, 10)])[0]).toBe(local(21, 19))
  })

  it('are 23 and 25 on the days the clocks change', () => {
    process.env.TZ = 'Europe/Berlin'
    const spring = hoursOf('2026-03-29', [local(29, 0, 0, 2), local(30, 0, 0, 2)]), autumn = hoursOf('2026-10-25', [local(25, 0, 0, 9), local(26, 0, 0, 9)])
    expect(clock(spring).slice(0, 5)).toEqual([0, 1, 3, 4, 5])
    expect((spring.at(-1)! - spring[0]!) / 3_600_000).toBe(23)
    expect((autumn.at(-1)! - autumn[0]!) / 3_600_000).toBe(25)
    // The hour that comes twice is drawn twice as wide, with one name.
    expect(clock(autumn).slice(0, 4)).toEqual([0, 1, 2, 3])
    for (const hours of [spring, autumn]) expect(new Set(hours).size).toBe(hours.length)
  })

  it('are those of the clock on the wall in any time zone', () => {
    for (const name of ['Pacific/Kiritimati', 'Asia/Kolkata', 'America/St_Johns', 'Pacific/Pago_Pago']) {
      process.env.TZ = name
      expect(clock(hoursOf(TODAY, []))).toEqual([8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18])
    }
  })
})

describe('sessions at the same time', () => {
  it('stand below each other, on the first line that is free', () => {
    expect(lanesOf([{ from: 0, to: 10 }, { from: 5, to: 20 }, { from: 14, to: 16 }, { from: 18, to: 19 }], 3)).toEqual([0, 1, 0, 2])
    expect(lanesOf([{ from: 0, to: 10 }, { from: 13, to: 20 }], 3)).toEqual([0, 0])
  })
})

describe('what runs now', () => {
  const worked = workedOf(dayBlock()), all = { provider: 'all', account: null, project: false }

  it('follows the filters', () => {
    const live = [liveOne(), liveOne({ id: 'k', provider: 'kimicode' }), liveOne({ id: 'b', claudeConfigSourceId: 'two' })]
    const ids = (filter: Partial<Parameters<typeof liveOf>[2]>) => liveOf(live, worked, { ...all, ...filter }).map(session => session.live.id)
    expect(ids({})).toEqual(['s3', 'k', 'b'])
    expect(ids({ provider: 'kimicode' })).toEqual(['k'])
    expect(ids({ account: 'two' })).toEqual(['b'])
    expect(ids({ project: true })).toEqual(['s3'])
  })

  it('finds what the day knows of a session by its tool too', () => {
    expect(liveOf([liveOne()], worked, all)[0]!.worked!.title).toBe('Write the tests')
    expect(liveOf([liveOne({ provider: 'kimicode' })], worked, all)[0]!.worked).toBeUndefined()
  })

  it('is dearer only by half and a cent, in a session that began today', () => {
    const dear = (call: [number, number] | undefined, over = {}) => dearOf({ live: liveOne(over), worked: { ...worked[0]!, call } }, TODAY)
    expect(dear([0.1, 0.151])).toEqual([0.1, 0.151])
    expect(dear([0.1, 0.149])).toBeNull()
    expect(dear([0.001, 0.009])).toBeNull()
    expect(dear(undefined)).toBeNull()
    expect(dear([0.1, 0.2], { startedAt: new Date(2026, 11, 21, 23).toISOString() })).toBeNull()
    expect(dearOf({ live: liveOne() }, TODAY)).toBeNull()
  })
})

describe('which plan has room', () => {
  const plan = (id: string, ...looks: Array<[0 | 1 | 2 | 3, number]>) => ({ id, name: id, looks: looks.map(([rank, end]) => ({ name: 'Weekly', used: 0.3, end, rank, at: null })), row: {} }) as unknown as PlanLook

  it('is measured at the tightest limit, and only where all of them last', () => {
    expect(roomOf(plan('a', [2, 0.4], [2, 0.7]))).toBeCloseTo(0.3)
    expect(roomOf(plan('a', [1, 1], [2, 0.7]))).toBeNull()
    expect(roomOf(plan('a', [3, 0.2]))).toBeNull()
    expect(roomOf(plan('a', [2, 0.6], [3, 0.6]))).toBeNull()
    expect(roomOf(plan('a'))).toBeNull()
  })

  it('puts what runs out first, the soonest on top, then what is used up, then the most room', () => {
    const { rows, best, all } = roomsOf([plan('gone', [0, 1]), plan('out', [1, 1]), plan('unread'), plan('unknown', [3, 0.2]), plan('some', [2, 0.8]), plan('most', [2, 0.3])])
    expect(rows.map(row => row.plan.id)).toEqual(['out', 'gone', 'most', 'some', 'unknown', 'unread'])
    expect([best!.id, all]).toEqual(['most', false])
    const late = plan('late', [1, 1]), soon = plan('soon', [1, 1])
    late.looks[0]!.at = 200; soon.looks[0]!.at = 100
    expect(roomsOf([late, plan('some', [2, 0.8]), soon]).rows.map(row => row.plan.id)).toEqual(['soon', 'late', 'some'])
    expect([roomsOf([late, soon]), roomsOf([late, plan('some', [2, 0.8])]), roomsOf([late, plan('gone', [0, 1])]), roomsOf([plan('gone', [0, 1])]), roomsOf([{ ...late, old: true }])].map(({ out, alone }) => [out?.id, alone])).toEqual([['soon', false], ['late', true], ['late', false], [undefined, true], [undefined, true]])
  })

  it('says the most only when every plan can be told', () => {
    expect(roomsOf([plan('a', [2, 0.3]), plan('b', [1, 1])]).all).toBe(true)
    expect(roomsOf([plan('a', [2, 0.3]), plan('b', [3, 0.1])]).all).toBe(false)
    expect(roomsOf([plan('a', [2, 0.3]), plan('b')]).all).toBe(false)
  })

  it('is held back by a limit that can\'t be told yet', () => {
    // A week that lasts, and five hours that began an hour ago and are more than half used.
    const early = { ...plan('early', [2, 0.4], [3, 0.6]) }
    early.looks[1]!.used = 0.6
    const { rows, best, all } = roomsOf([early, plan('calm', [2, 0.7], [2, 0.5])])
    expect(rows.map(row => [row.plan.id, row.room])).toEqual([['calm', expect.closeTo(0.3)], ['early', null]])
    expect([best!.id, all]).toEqual(['calm', false])
    expect(roomsOf([early, plan('spent', [2, 1])]).rows.map(row => row.plan.id)).toEqual(['spent', 'early'])
    expect(decidingOf(early)).toBe(early.looks[1])
    expect(decidingOf(plan('a', [1, 1], [3, 0.2]))!.rank).toBe(1)
    expect(decidingOf(plan('a'))).toBeUndefined()
  })

  it('names none with one plan, or with next to nothing left', () => {
    expect(roomsOf([plan('a', [2, 0.3])]).best).toBeNull()
    expect(roomsOf([plan('a', [2, 0.3]), plan('b', [2, 0.302])]).best).toBeNull()
    expect(roomsOf([plan('a', [2, 0.92]), plan('b', [1, 1])]).best).toBeNull()
    expect(roomsOf([plan('a', [0, 1]), plan('b', [1, 1])]).best).toBeNull()
  })
})

describe('what waits', () => {
  it('is what was last seen open or as a draft, the oldest first', () => {
    const old = pullOf({ url: 'old', openedAt: '2026-12-01T09:00:00Z', state: 'draft' }), undated = pullOf({ url: 'undated', state: 'open' })
    expect(waitingOf([merged, undated, open, closed, old, pullOf({ url: 'unknown' })]).map(pull => pull.url)).toEqual(['old', open.url, 'undated'])
  })
})
