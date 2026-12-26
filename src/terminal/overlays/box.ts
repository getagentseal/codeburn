/// What every box on top of a page has in common: a click outside closes it, one inside does not.

import { panel, type PanelOptions } from '../draw/parts.js'
import type { Area, Screen } from '../draw/screen.js'
import type { Tone } from '../draw/theme.js'

export const CLOSE = { action: { do: 'close' }, tip: 'Close' } as const

/// Makes the page below unreachable. Everything clickable drawn after this belongs to the box.
export function coverPage(screen: Screen): void {
  screen.cover()
  screen.click({ x: 0, y: 0, w: screen.width, h: screen.height }, CLOSE.action, 'Click outside to close', { glow: 'none' })
}

export function centered(screen: Screen, w: number, h: number): Area {
  return { x: Math.floor((screen.width - w) / 2), y: Math.floor((screen.height - h) / 2), w, h }
}

export function box(screen: Screen, area: Area, tone: Tone, options: PanelOptions): Area {
  coverPage(screen)
  screen.click(area, null, '', { glow: 'none' })
  return panel(screen, area, tone, { surface: 'chip', note: 'close x', noteOpen: CLOSE, ...options })
}
