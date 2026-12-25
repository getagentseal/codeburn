/// Colors by meaning. A page never names a color, only a tone; the theme turns it into one the terminal can show.

import { as256, type Hex, isDark, mix, readableOn } from './color.js'

export type Tone =
  | 'ink' | 'sub' | 'mute' | 'track' | 'on'
  | 'orange' | 'gold' | 'blue' | 'green' | 'purple' | 'amber' | 'teal' | 'pink' | 'violet' | 'red'
export type Surface = 'chip' | 'selected' | 'hover'
/// `#rrggbb`, one of the terminal's own 16 colors, or its usual text color, plain or faint.
export type Color = `#${string}` | `ansi:${number}` | 'default' | 'faint'
/// What the terminal can show: everything, 256 colors, its own 16, or none.
export type ColorDepth = 'full' | '256' | '16' | 'none'
export type Look = 'dark' | 'light'
export type ThemeId = 'ember' | 'ocean' | 'forest' | 'violet' | 'quiet'

type Accent = Exclude<Tone, 'ink' | 'sub' | 'mute' | 'track' | 'on'>
type Palette = { back: Hex; ink: Hex; sub: Hex; mute: Hex; heat: Hex[] } & Record<Accent, Hex>

const ACCENTS: Accent[] = ['orange', 'gold', 'blue', 'green', 'purple', 'amber', 'teal', 'pink', 'violet', 'red']

const PALETTES: Record<Look, Palette> = {
  dark: {
    back: '#1d1f27', ink: '#ececef', sub: '#b3b6c0', mute: '#9da0ac',
    orange: '#ff8c42', gold: '#ffd35c', blue: '#6aa5f7', green: '#6bd99a', purple: '#cf8df2', amber: '#f2c66a', teal: '#66d5ca', pink: '#f08ad8', violet: '#ab9df7', red: '#fb8683',
    heat: ['#5b9ef5', '#f5c85b', '#ff8c42', '#f55b5b'],
  },
  light: {
    back: '#ffffff', ink: '#1a1b1e', sub: '#50535c', mute: '#656872',
    orange: '#b04505', gold: '#855600', blue: '#2563c9', green: '#197345', purple: '#8a3cc2', amber: '#8c5e00', teal: '#0e746c', pink: '#ad2a8c', violet: '#5a4ac2', red: '#c4262e',
    heat: ['#4c8bea', '#e0a52c', '#ec7a2c', '#d8443f'],
  },
}

/// A color set changes the accent and the bars. `calm` also takes the topic colors of the panels away.
type Variant = { name: string } & Record<Look, { orange?: Hex; gold?: Hex; heat?: Hex[]; calm?: Hex }>
export const THEMES: Record<ThemeId, Variant> = {
  ember: { name: 'Ember', dark: {}, light: {} },
  ocean: {
    name: 'Ocean',
    dark: { orange: '#56b8ee', heat: ['#4a78e0', '#41a8e2', '#4fd0c8', '#a5ecb6'] },
    light: { orange: '#07618f', heat: ['#3b67c9', '#2f93c9', '#2aa79c', '#3f9f63'] },
  },
  forest: {
    name: 'Forest',
    dark: { orange: '#83cb71', heat: ['#3f8f6a', '#7cc46a', '#d8d05a', '#f2a64b'] },
    light: { orange: '#2b6f22', heat: ['#3c8a63', '#63a94f', '#bdae32', '#d98a2b'] },
  },
  violet: {
    name: 'Violet',
    dark: { orange: '#bfa0ff', heat: ['#6a7cf2', '#a07cf5', '#e07cd8', '#ff8f9c'] },
    light: { orange: '#6338c8', heat: ['#5566dd', '#8558dd', '#c452b8', '#e0576a'] },
  },
  quiet: {
    name: 'Quiet',
    dark: { orange: '#d5d8e0', gold: '#ececef', heat: ['#6b7080', '#8d92a2', '#b0b4c1', '#d5d8e0'], calm: '#b3b6c0' },
    light: { orange: '#33363f', gold: '#1a1b1e', heat: ['#a9adb9', '#858a98', '#626775', '#3d414c'], calm: '#50535c' },
  },
}
export const THEME_IDS = Object.keys(THEMES) as ThemeId[]

const ANSI: Record<Accent, Color> = {
  orange: 'ansi:33', gold: 'ansi:33', blue: 'ansi:34', green: 'ansi:32', purple: 'ansi:35', amber: 'ansi:33', teal: 'ansi:36', pink: 'ansi:35', violet: 'ansi:34', red: 'ansi:31',
}

export const lookOf = (background: string): Look => isDark(background) ? 'dark' : 'light'

export type Theme = {
  depth: ColorDepth
  tone: (tone: Tone) => Color
  /// The name CodeBurn has its own color in every set, on every background.
  brand: Color
  /// The dot that says who makes a model or tool: the same color in every set. Null where all of them would look alike.
  maker: (tone: Tone) => Color | null
  /// A panel's frame: its topic color, halfway to the background.
  frame: (tone: Tone) => Color
  /// From cold to hot, for bars that say "more". 0 to 1.
  heat: (share: number, faded?: boolean) => Color
  /// Null when the terminal has no color for it. Hovering then shows by swapping text and background.
  surface: (surface: Surface) => Color | null
  /// The empty part of a bar: a shade off what it lies on, the window or a surface.
  empty: (ground?: Color) => Color
}

const EMPTY = 0.1, BRAND_COLOR: Hex = '#ff8c42'

export function createTheme(id: ThemeId, depth: ColorDepth, background: string | null): Theme {
  const look = background ? lookOf(background) : 'dark'
  if (depth === 'none') return { depth, tone: () => 'default', brand: 'default', maker: () => null, frame: () => 'default', heat: () => 'default', surface: () => null, empty: () => 'default' }
  if (depth === '16') {
    const tone = (name: Tone): Color => name === 'ink' || name === 'sub' || name === 'on' ? 'default' : name === 'mute' || name === 'track' ? 'faint' : ANSI[name]
    const steps: Color[] = id === 'quiet' ? ['default'] : [ANSI.blue, ANSI.amber, ANSI.red]
    return { depth, tone, brand: ANSI.orange, maker: name => id === 'quiet' ? null : tone(name), frame: tone, heat: (share, faded) => faded ? 'faint' : steps[Math.min(steps.length - 1, Math.floor(Math.max(0, share) * steps.length))]!, surface: () => null, empty: () => 'faint' }
  }

  const { calm, ...own } = THEMES[id][look]
  const base = { ...PALETTES[look], ...own }
  if (calm) for (const accent of ACCENTS) if (!['orange', 'gold', 'red'].includes(accent)) base[accent] = calm
  const back = background ?? base.back
  const track = mix(back, base.ink, 0.13)
  const surfaces: Record<Surface, Hex> = { chip: mix(back, base.ink, 0.07), selected: mix(back, base.ink, 0.13), hover: mix(mix(back, base.ink, 0.1), base.blue, 0.1) }
  // The colors were chosen on plain black and white. People's own backgrounds lie anywhere in between.
  const shown = (hex: Hex): Hex => depth === '256' ? as256(hex) : hex, grounds = [back, ...Object.values(surfaces).map(shown)]
  for (const name of ['ink', 'sub', 'mute', ...ACCENTS] as const) base[name] = readableOn(grounds, base[name], shown)
  const maker = (name: Tone): Color | null => calm ? null : name === 'orange' ? readableOn(grounds, PALETTES[look].orange, shown) : tone(name)
  const heat = (share: number, faded = false): Color => {
    const at = Math.max(0, Math.min(0.9999, share)) * (base.heat.length - 1), step = Math.floor(at)
    const color = mix(base.heat[step]!, base.heat[step + 1]!, at - step)
    return faded ? mix(color, back, 0.6) : color
  }
  const tone = (name: Tone): Color => name === 'track' ? track : name === 'on' ? (look === 'dark' ? PALETTES.dark.back : '#ffffff') : base[name]
  return {
    depth, tone, brand: BRAND_COLOR, maker, heat,
    frame: name => mix(tone(name), back, 0.5),
    surface: surface => surfaces[surface],
    empty: ground => mix(ground?.startsWith('#') ? ground : back, base.ink, EMPTY),
  }
}

/// A maker keeps its color wherever its models and tools appear.
export function makerTone(name: string): Tone {
  if (/claude|opus|sonnet|haiku|fable/i.test(name)) return 'orange'
  if (/gpt|codex|\bo\d/i.test(name)) return 'green'
  if (/gemini|google|antigravity/i.test(name)) return 'blue'
  if (/grok/i.test(name)) return 'teal'
  if (/qwen|opencode|deepseek|glm|zcode|zed/i.test(name)) return 'violet'
  if (/kimi|k2/i.test(name)) return 'pink'
  return /cursor|copilot|composer/i.test(name) ? 'purple' : 'sub'
}

const WORK_TONES: Record<string, Tone> = {
  Coding: 'blue', Debugging: 'orange', Exploration: 'teal', Refactoring: 'amber', 'Feature Dev': 'green', Conversation: 'sub', Testing: 'purple', Planning: 'pink', Delegation: 'violet',
}
export const workTone = (name: string): Tone => WORK_TONES[name] ?? 'ink'
