import { PEOPLE } from '../../fixtures/people.js'
import { FORMATS } from '../../src/film/formats.js'
import { STYLES, draw, timesOf } from '../../src/film/index.js'
import { prepare } from '../../src/film/prepare.js'
import { loadLogos } from '../../src/page/logos.js'
import type { FormatName, StyleName } from '../../src/types.js'

/** Lets the browser tests draw any moment for any of the invented people. */
const stage = {
  people: Object.keys(PEOPLE),
  styles: Object.keys(STYLES) as StyleName[],
  formats: Object.keys(FORMATS) as FormatName[],
  async meet(person: string, style?: StyleName, untitled = false) {
    await document.fonts.load('700 100px G')
    const data = PEOPLE[person]
    const facts = prepare(data, await loadLogos(data.facts.tools.top.map(([id]) => id)))
    if (untitled) facts.who = null
    const times = timesOf(style ?? 'posters', facts, 120)
    const film = (style: StyleName, format: FormatName) => ({ style, facts, times, format: FORMATS[format] })
    return {
      total: times.total,
      draw(canvas: HTMLCanvasElement, style: StyleName, format: FormatName, second: number, width: number) {
        draw(canvas, film(style, format), second, width)
      },
    }
  },
}
declare global {
  interface Window {
    stage: typeof stage
  }
}
window.stage = stage
