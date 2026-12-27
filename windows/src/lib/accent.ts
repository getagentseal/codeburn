/// The accent colour: seven presets and one of the reader's own. Port of
/// mac/.../Theme/ThemeState.swift.

import { readSetting, writeSetting } from './settings'
import { parseHex, toHex, tonesOf, type RGB } from './tones'

export type AccentPreset = { id: string; label: string; color: RGB }

/// The labels are catalog keys.
export const ACCENT_PRESETS: AccentPreset[] = [
  { id: 'ember', label: 'Ember', color: [0xb4, 0x50, 0x1f] },
  { id: 'blue', label: 'Blue', color: [0x2b, 0x62, 0xc4] },
  { id: 'purple', label: 'Purple', color: [0x7a, 0x4b, 0xa6] },
  { id: 'pink', label: 'Pink', color: [0xb3, 0x3a, 0x70] },
  { id: 'red', label: 'Red', color: [0xb9, 0x3a, 0x34] },
  { id: 'green', label: 'Green', color: [0x2b, 0x78, 0x48] },
  { id: 'graphite', label: 'Graphite', color: [0x1a, 0x1b, 0x1e] },
]

export const OWN_ACCENT = 'own'
const DEFAULT_OWN_COLOR = '#3A7D8C'

/// Orange and Yellow were presets up to 0.9.31. Whoever chose one keeps that colour as their own.
const RETIRED: Record<string, string> = { orange: '#FF9F0A', yellow: '#FFD60A' }

/// What the settings hold: a preset's id or `own`, and the own colour, which is kept while a
/// preset is chosen so going back to it finds it again.
export type Accent = { accent: string; accentOwn: string }

export function parseAccent(accent: unknown, own: unknown): Accent {
  const id = typeof accent === 'string' ? accent : ''
  const retired = RETIRED[id]
  const accentOwn = typeof own === 'string' && parseHex(own) ? own : retired ?? DEFAULT_OWN_COLOR
  if (retired || id === OWN_ACCENT) return { accent: OWN_ACCENT, accentOwn }
  return { accent: ACCENT_PRESETS.some(preset => preset.id === id) ? id : ACCENT_PRESETS[0].id, accentOwn }
}

export function accentColor({ accent, accentOwn }: Accent): RGB {
  return (accent === OWN_ACCENT ? parseHex(accentOwn) : null)
    ?? ACCENT_PRESETS.find(preset => preset.id === accent)?.color
    ?? ACCENT_PRESETS[0].color
}

export const savedAccent = (): Accent => parseAccent(readSetting('accent'), readSetting('accentOwn'))

/// Hands both themes' shades to the stylesheet, which picks one, and keeps the choice for the next
/// start's first paint.
export function applyAccent(choice: Accent): void {
  const tones = tonesOf(accentColor(choice))
  const style = document.documentElement.style
  for (const name of ['mark', 'fill', 'text', 'second', 'third'] as const) {
    style.setProperty(`--accent-${name}-light`, toHex(tones[name].light))
    style.setProperty(`--accent-${name}-dark`, toHex(tones[name].dark))
  }
  writeSetting('accent', choice.accent)
  writeSetting('accentOwn', choice.accentOwn)
}
