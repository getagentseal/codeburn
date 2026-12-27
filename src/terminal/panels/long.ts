/// A page that needs more lines than the window has: nothing is left out, the page scrolls.

import { scrollbar } from '../draw/parts.js'
import { type Area, contains, Screen, type Wheel } from '../draw/screen.js'
import { LONG_PAGE } from '../state.js'
import type { Context } from './context.js'

/// The wheel, Space and the arrows at the end of a list move the whole page. Each `name` keeps a place of its own.
export function longPage(ctx: Context, area: Area, name: string, height: number, draw: (ctx: Context, area: Area) => void): void {
  if (height <= area.h) { draw(ctx, area); return }
  const { screen, state } = ctx, { mouse } = state, list = LONG_PAGE + name, last = height - area.h, top = Math.min(state.scroll[list] ?? 0, last)
  const whole = new Screen(screen.width, height, screen.theme, screen.chars, true)
  draw({ ...ctx, screen: whole, state: { ...state, mouse: mouse && contains(area, mouse.x, mouse.y) ? { x: mouse.x, y: mouse.y - area.y + top } : null } }, { ...area, y: 0, w: area.w - 1, h: height })
  screen.show(whole, area, top)
  scrollbar(screen, { x: area.x + area.w - 1, y: area.y, w: 1, h: area.h }, list, top, height)
  screen.wheels.push({ ...area, list, top, last, page: area.h, ids: [], rows: whole.clicks.filter(click => click.row) })
}

/// The wheel of a page that is longer than the window. Its `rows` are those of every list on it, seen or not.
export const pageWheel = (screen: Screen): Wheel | undefined => screen.wheels.find(wheel => wheel.rows)

/// Panels side by side, as high as the highest of them needs. All equally wide without `shares`, which add up to 1.
export type Line = { h: number; parts: Array<(ctx: Context, area: Area) => unknown>; shares?: number[] }

/// The same panels in the same order at every width, in as many columns as fit.
export function linesOf(panels: Array<{ rows: number; draw: Line['parts'][number] }>, across: number): Line[] {
  const lines: Line[] = []
  for (let i = 0; i < panels.length; i += across) {
    const line = panels.slice(i, i + across)
    lines.push({ h: Math.max(1, ...line.map(panel => panel.rows)) + 2, parts: line.map(panel => panel.draw) })
  }
  return lines
}

export const heightOf = (lines: Line[]): number => lines.reduce((sum, line) => sum + line.h, 0)

export function drawLines(ctx: Context, area: Area, lines: Line[]): void {
  let { y } = area
  for (const { h, parts, shares } of lines) {
    const width = Math.floor(area.w / parts.length)
    let x = area.x
    parts.forEach((draw, i) => {
      const w = i === parts.length - 1 ? area.x + area.w - x : shares ? Math.floor(area.w * shares[i]!) : width
      draw(ctx, { x, y, w, h })
      x += w
    })
    y += h
  }
}
