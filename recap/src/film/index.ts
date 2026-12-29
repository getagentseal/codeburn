import type { Film, Painter, Recap, StyleName, TuneName } from '../types.js'
import { arcade } from './arcade.js'
import { blocks } from './blocks.js'
import { city } from './city.js'
import { heightOf } from './formats.js'
import { line } from './line.js'
import { clamp } from './math.js'
import { useFonts } from './paint.js'
import { posters } from './posters.js'
import { sentences } from './sentences.js'
import { sparks } from './sparks.js'
import { timetable } from './timetable.js'

interface Style {
  paint: Painter
  tune: TuneName
  /** Bars that a fact stays, at least. */
  least?: number
  /** Its card does not show the title of the person. */
  untitled?: boolean
}
export const STYLES: Record<StyleName, Style> = {
  posters: { paint: posters, tune: 'funky-house', least: 2 },
  blocks: { paint: blocks, tune: 'party-sector', untitled: true },
  sparks: { paint: sparks, tune: 'hella-bumps' },
  line: { paint: line, tune: 'midnight-cruiser' },
  city: { paint: city, tune: 'hella-bumps', untitled: true },
  arcade: { paint: arcade, tune: 'party-sector' },
  sentences: { paint: sentences, tune: 'midnight-cruiser', untitled: true },
}

export const timesOf = (style: StyleName, facts: Recap, bpm: number) => timetable(facts, bpm, STYLES[style].least)

/** Draws one moment. The card, the film on the page and the saved video all come from here, so they always match. */
export function draw(canvas: HTMLCanvasElement, { style, facts, times, format }: Film, second: number, width: number) {
  const height = heightOf(format, width)
  if (canvas.width !== width || canvas.height !== height) Object.assign(canvas, { width, height })
  const c = canvas.getContext('2d')!
  useFonts(facts.language.fonts) // for each moment: a video can still be saved in the language that the page spoke before
  c.setTransform(width / format.W, 0, 0, width / format.W, 0, 0)
  c.globalAlpha = 1
  STYLES[style].paint(c, facts, times, clamp(second, 0, times.total - 0.001), format, width)
}
