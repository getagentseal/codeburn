import type { Film, Painter, Recap, StyleName, TuneName } from '../types.js'
import { blocks } from './blocks.js'
import { city } from './city.js'
import { heightOf } from './formats.js'
import { clamp } from './math.js'
import { posters } from './posters.js'
import { ring } from './ring.js'
import { sentences } from './sentences.js'
import { timetable } from './timetable.js'

export const STYLES: Record<StyleName, { name: string; paint: Painter; tune: TuneName; /** Bars that a fact stays, at least. */ least?: number }> = {
  posters: { name: 'Posters', paint: posters, tune: 'house', least: 2 },
  blocks: { name: 'Blocks', paint: blocks, tune: 'house' },
  city: { name: 'City', paint: city, tune: 'strings' },
  ring: { name: 'Year ring', paint: ring, tune: 'deep' },
  lines: { name: 'Sentences', paint: sentences, tune: 'snaps' },
}

export const timesOf = (style: StyleName, facts: Recap, bpm: number) => timetable(facts, bpm, STYLES[style].least)

/** Draws one moment. The card, the film on the page and the saved video all come from here, so they always match. */
export function draw(canvas: HTMLCanvasElement, { style, facts, times, format }: Film, second: number, width: number) {
  const height = heightOf(format, width)
  if (canvas.width !== width || canvas.height !== height) Object.assign(canvas, { width, height })
  const c = canvas.getContext('2d')!
  c.setTransform(width / format.W, 0, 0, width / format.W, 0, 0)
  c.globalAlpha = 1
  STYLES[style].paint(c, facts, times, clamp(second, 0, times.total - 0.001), format, width)
}
