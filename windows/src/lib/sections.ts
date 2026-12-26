/// The icons of the popover and the sections they open: their order, which are hidden and which
/// are always open. Port of mac/.../Data/PopoverLayout.swift.

import type { MenubarPayload } from './payload'
import { hasSavings } from './savings'
import { readSetting, writeSetting } from './settings'

/// In the order a first launch shows.
export const SECTIONS = [
  'limits', 'trend', 'forecast', 'calendar', 'activity', 'models', 'savings', 'pulls', 'stats', 'pulse', 'tooling',
] as const

export type Section = (typeof SECTIONS)[number]
type SectionGroup = 'shown' | 'hidden'

/// Catalog keys.
export const SECTION_LABELS: Record<Section, string> = {
  limits: 'Limits',
  trend: 'Trend',
  forecast: 'Forecast',
  calendar: 'Calendar',
  activity: 'Activity',
  models: 'Models',
  savings: 'Savings',
  pulls: 'Pull requests',
  stats: 'Stats',
  pulse: 'Pulse',
  tooling: 'Tooling',
}

/// Short enough for one icon.
export const iconLabel = (section: Section): string => (section === 'pulls' ? 'Pulls' : SECTION_LABELS[section])

export type Layout = {
  shown: Section[]
  hidden: Section[]
  /// Always open.
  pinned: Section[]
  /// Came with an update and has not been opened yet.
  unseen: Section[]
}

export const ORIGINAL_LAYOUT: Layout = { shown: [...SECTIONS], hidden: [], pinned: ['trend'], unseen: [] }

const known = (names: unknown): Section[] =>
  Array.isArray(names) ? [...new Set(names)].filter((name): name is Section => SECTIONS.includes(name)) : []

/// Names this version does not know are dropped. A section the save does not mention goes behind
/// the neighbour it has in the original order and counts as unseen.
export function parseLayout(saved: string | null): Layout {
  let raw: Partial<Record<keyof Layout, unknown>> | null = null
  try {
    raw = JSON.parse(saved ?? 'null')
  } catch {
    // A damaged save starts over.
  }
  if (!Array.isArray(raw?.shown)) return ORIGINAL_LAYOUT
  const shown = known(raw.shown)
  const hidden = known(raw.hidden).filter(section => !shown.includes(section))
  const unseen = known(raw.unseen)
  SECTIONS.forEach((section, place) => {
    if (shown.includes(section) || hidden.includes(section)) return
    const neighbour = SECTIONS.slice(0, place).reverse().find(before => shown.includes(before))
    shown.splice(neighbour ? shown.indexOf(neighbour) + 1 : 0, 0, section)
    if (!unseen.includes(section)) unseen.push(section)
  })
  const isShown = (section: Section) => shown.includes(section)
  return { shown, hidden, pinned: known(raw.pinned).filter(isShown), unseen: unseen.filter(isShown) }
}

export const loadLayout = (): Layout => parseLayout(readSetting('layout'))
export const saveLayout = (layout: Layout): void => writeSetting('layout', JSON.stringify(layout))

const without = (list: Section[], section: Section) => list.filter(other => other !== section)
const inserted = (list: Section[], section: Section, index: number) => {
  const rest = without(list, section)
  const at = Math.min(Math.max(index, 0), rest.length)
  return [...rest.slice(0, at), section, ...rest.slice(at)]
}

/// `index` is counted without the section itself. Hiding a pinned section also unpins it.
export function place(layout: Layout, section: Section, group: SectionGroup, index: number): Layout {
  if (group === 'shown') {
    return { ...layout, shown: inserted(layout.shown, section, index), hidden: without(layout.hidden, section) }
  }
  return {
    shown: without(layout.shown, section),
    hidden: inserted(layout.hidden, section, index),
    pinned: without(layout.pinned, section),
    unseen: without(layout.unseen, section),
  }
}

export const hide = (layout: Layout, section: Section): Layout => place(layout, section, 'hidden', layout.hidden.length)
export const show = (layout: Layout, section: Section): Layout => place(layout, section, 'shown', layout.shown.length)

export const markSeen = (layout: Layout, section: Section): Layout =>
  layout.unseen.includes(section) ? { ...layout, unseen: without(layout.unseen, section) } : layout

export function togglePin(layout: Layout, section: Section): Layout {
  if (!layout.shown.includes(section)) return layout
  return layout.pinned.includes(section)
    ? { ...layout, pinned: without(layout.pinned, section) }
    : markSeen({ ...layout, pinned: [...layout.pinned, section] }, section)
}

export const isOriginal = (layout: Layout): boolean =>
  layout.hidden.length === 0 && layout.unseen.length === 0 && layout.pinned.join() === 'trend'
  && layout.shown.join() === SECTIONS.join()

/// The Arrange list: both groups under their headings in one list, so a line can go from one
/// group to the other.
type LayoutLine = Section | `heading:${SectionGroup}`

export const layoutLines = (layout: Layout): LayoutLine[] => ['heading:shown', ...layout.shown, 'heading:hidden', ...layout.hidden]

/// The same list with one section moved to `index`; the first heading stays first.
export function linesMoving(layout: Layout, section: Section, index: number): LayoutLine[] {
  const rest = layoutLines(layout).filter(line => line !== section)
  const at = Math.min(Math.max(index, 1), rest.length)
  return [...rest.slice(0, at), section, ...rest.slice(at)]
}

export function moveToLine(layout: Layout, section: Section, index: number): Layout {
  const lines = linesMoving(layout, section, index)
  const at = lines.indexOf(section)
  const hidden = lines.indexOf('heading:hidden')
  return at < hidden ? place(layout, section, 'shown', at - 1) : place(layout, section, 'hidden', at - hidden - 1)
}

/// What is open, from top to bottom: the one opened by its icon, where the click is seen at once,
/// then the pinned ones in the order of the icons.
export function openSections(layout: Layout, visited: Section | null): Section[] {
  const isExtra = visited !== null && layout.shown.includes(visited) && !layout.pinned.includes(visited)
  return [...(isExtra ? [visited] : []), ...layout.shown.filter(section => layout.pinned.includes(section))]
}

/// A second click closes a section, and a pinned one is open anyway.
export function visitedAfter(layout: Layout, click: Section, visited: Section | null): Section | null {
  if (layout.pinned.includes(click)) return visited
  return click === visited ? null : click
}

export const CELL_HEIGHT = 43
const ROW_GAP = 2

/// Where the icons sit: one row up to six, two rows above that.
export function iconGrid(count: number, width: number) {
  const columns = count > 6 ? Math.ceil(count / 2) : Math.max(5, count)
  const rows = Math.ceil(count / columns)
  const cellWidth = width / columns
  const height = rows * CELL_HEIGHT + Math.max(0, rows - 1) * ROW_GAP
  const center = (index: number) => ({
    x: ((index % columns) + 0.5) * cellWidth,
    y: Math.floor(index / columns) * (CELL_HEIGHT + ROW_GAP) + CELL_HEIGHT / 2,
  })
  /// The place nearest to a dragged icon. Height counts three times: past the end of the second
  /// row the last icon there is meant, not the one above.
  const slot = (x: number, y: number) => {
    const distance = (index: number) => (center(index).x - x) ** 2 + ((center(index).y - y) * 3) ** 2
    let nearest = 0
    for (let index = 1; index < count; index++) if (distance(index) < distance(nearest)) nearest = index
    return nearest
  }
  return { width, height, cellWidth, center, slot }
}

export function hasContent(section: Section, payload: MenubarPayload): boolean {
  const { current, history } = payload
  const some = (list?: unknown[]) => (list?.length ?? 0) > 0
  switch (section) {
    case 'limits': return true
    case 'trend':
    case 'forecast':
    case 'calendar': return history.daily.some(day => day.calls > 0 || day.cost > 0)
    case 'activity': return some(current.topActivities)
    case 'models': return some(current.topModels) || some(current.unpricedModels)
    case 'savings': return hasSavings(payload)
    case 'pulls': return some(current.pullRequests?.rows)
    case 'stats': return current.calls > 0 || some(history.daily)
    case 'pulse': return current.calls > 0
    case 'tooling': return some(current.tools) || some(current.skills) || some(current.subagents) || some(current.mcpServers)
  }
}
