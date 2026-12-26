/// The whole page while its figures are being read: one bar, and nothing else that would only be empty.

import type { Loading } from '../data/history.js'
import { percent } from '../draw/numbers.js'
import { bar } from '../draw/parts.js'
import type { Area } from '../draw/screen.js'
import type { Context } from '../panels/context.js'

const WIDEST = 60, LINES = 4

export function loadingPage({ screen }: Context, area: Area, { title, share, details }: Loading): void {
  const w = Math.min(WIDEST, area.w - 2), x = area.x + Math.floor((area.w - w) / 2), end = area.y + area.h
  let y = area.y + Math.max(0, Math.floor((area.h - LINES) / 2))
  screen.put(x, y, screen.cut(title, w - 5), 'ink', { bold: true })
  if (share !== null) {
    screen.putRight(x + w, y++, percent(share), 'gold', { bold: true })
    if (y < end) bar(screen, x, y, w, share)
  }
  for (const detail of details) if (++y < end) screen.put(x, y, screen.cut(detail, w), 'sub')
}
