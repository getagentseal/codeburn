import { describe, expect, it } from 'vitest'

import { contrast, derive, fromHsv, PRESETS, readHex, toHsv } from './color'

const LIGHT = '#ffffff', DARK = '#1b1c1f'
const sweep = Array.from({ length: 24 }, (_, i) => i * 15).flatMap(hue => [0.15, 0.5, 1].flatMap(strength => [0, 0.25, 0.6, 1].map(brightness => fromHsv([hue, strength, brightness]))))

describe('derive', () => {
  it.each([...PRESETS.map(([, color]) => color), ...sweep])('keeps charts, links and buttons readable for %s', color => {
    const { colors } = derive(color)
    expect(contrast(colors.accent[0], LIGHT)).toBeGreaterThanOrEqual(3)
    expect(contrast(colors.accent[1], DARK)).toBeGreaterThanOrEqual(3)
    for (const ground of [LIGHT, '#f1f2f4']) expect(contrast(colors['accent-text'][0], ground)).toBeGreaterThanOrEqual(4.5)
    for (const ground of [DARK, '#27282c']) expect(contrast(colors['accent-text'][1], ground)).toBeGreaterThanOrEqual(4.5)
    for (const mode of [0, 1] as const) expect(contrast(colors['on-fill'][mode], colors.fill[mode])).toBeGreaterThanOrEqual(4.5)
  })

  it('uses a preset as it is, and says when a color had to change', () => {
    for (const [name, color] of PRESETS) expect([name, derive(color).colors.accent[0], derive(color).moved]).toEqual([name, color, false])
    expect(derive('#ffe100').moved).toBe(true)
  })

  it('keeps warnings apart from it, also for people who mix up red and green', () => {
    expect(PRESETS.map(([name, color]) => `${name} ${derive(color).colors.alert[0]}`)).toEqual([
      'blue #c4262e', 'indigo #c4262e', 'purple #c4262e', 'pink #9a5600', 'red #6b0a4a', 'ember #850d18', 'gold #a8145a', 'green #850d18', 'teal #c4262e', 'sky #c4262e', 'graphite #c4262e',
    ])
  })

  it('never warns in the color the charts are drawn in', () => {
    const { colors } = derive('#c4262e')
    expect(colors.alert[0]).not.toBe(colors.accent[0])
    expect(derive('#2b62c4').colors.alert).toEqual(['#c4262e', '#f07178'])
  })
})

describe('reading a color', () => {
  it('takes the ways people write it and nothing else', () => {
    expect([' #2B62C4', '2b62c4', '26c'].map(readHex)).toEqual(['#2b62c4', '#2b62c4', '#2266cc'])
    expect(['', '#12', '#12345', 'blue', '#2b62c4ff', 'red;}'].map(readHex)).toEqual([null, null, null, null, null, null])
  })

  it('goes to hue, strength and brightness and back without a change', () => {
    for (const [, color] of PRESETS) expect(fromHsv(toHsv(color))).toBe(color)
  })
})
