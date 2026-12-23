import { afterEach, describe, expect, it } from 'vitest'
import { setCurrentLocale } from '../i18n'
import { itemsOf } from './breakdown/sample'
import { shiftText } from './breakdown/words'
import { percentText } from './text'

afterEach(() => setCurrentLocale('en'))

describe('a share', () => {
  it('is never rounded to nothing, to one percent or to all of it', () => {
    expect([0, 0.0004, 0.0099, 0.01, 0.014, 0.9999, 1, 1.4].map(percentText)).toEqual(['0%', 'under 1%', 'under 1%', '1%', '1%', '99%', '100%', '140%'])
    setCurrentLocale('ja')
    expect(percentText(0.004)).toBe('1%未満')
  })

  it('has no sign where a change is that small', () => {
    const change = (now: number, before: number) => shiftText({ ...itemsOf([now])[0]!, change: { now, before } })
    expect([change(1006, 1000), change(995, 1000), change(1000, 1000), change(1020, 1000), change(980, 1000)]).toEqual(['under 1%', 'under 1%', '0%', '+2%', '−2%'])
  })
})
