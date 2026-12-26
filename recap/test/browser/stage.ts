import { PEOPLE } from '../../fixtures/people.js'
import { FORMATS } from '../../src/film/formats.js'
import { STYLES, draw, timesOf } from '../../src/film/index.js'
import { prepare } from '../../src/film/prepare.js'
import { startOf } from '../../src/film/timetable.js'
import { LANGUAGES, type LanguageName } from '../../src/languages/index.js'
import { loadLogos } from '../../src/page/logos.js'
import type { FormatName, StyleName } from '../../src/types.js'

/** Lets the browser tests draw any moment for any of the invented people. */
const stage = {
  people: Object.keys(PEOPLE),
  styles: Object.keys(STYLES) as StyleName[],
  formats: Object.keys(FORMATS) as FormatName[],
  languages: Object.keys(LANGUAGES) as LanguageName[],
  async meet(person: string, style?: StyleName, untitled = false, language: LanguageName = 'en') {
    await Promise.all(['A', 'Я'].map(letter => document.fonts.load('700 100px G', letter)))
    const data = PEOPLE[person]
    const facts = prepare(data, LANGUAGES[language], await loadLogos(data.facts.tools.top.map(([id]) => id)))
    if (untitled) facts.who = null
    const times = timesOf(style ?? 'posters', facts, 120)
    const film = (style: StyleName, format: FormatName) => ({ style, facts, times, format: FORMATS[format] })
    return {
      total: times.total,
      /** Late in every scene, when all of its words are there, and the card. */
      moments: [...times.parts.slice(0, -1).map((_, i) => startOf(times, times.parts[i + 1]) - 0.4), times.total],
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
