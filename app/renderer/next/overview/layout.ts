/** Every card of the Overview in its first order, with the columns of six it needs and the ones it likes. */
const SIZES = {
  computers: [6, 6],
  chart: [4, 4],
  plans: [2, 2],
  savings: [3, 4],
  month: [2, 2],
  changes: [3, 3],
  sessions: [3, 3],
  flow: [6, 6],
  models: [3, 3],
  hours: [3, 3],
} as const
const COLUMNS = 6

export type CardId = keyof typeof SIZES
export const CARDS = Object.keys(SIZES) as CardId[]

export type Layout = { order: CardId[]; hidden: CardId[] }
/** What people come back for. The rest is offered below it. */
export const FIRST_LAYOUT: Layout = { order: CARDS, hidden: ['flow', 'models', 'hours'] }

const KEY = 'codeburn.overviewCards'

export function readLayout(): Layout {
  try {
    const kept = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Partial<Record<keyof Layout, unknown>> | null
    if (!Array.isArray(kept?.order)) return FIRST_LAYOUT
    const known = (list: unknown) => CARDS.filter(id => Array.isArray(list) && list.includes(id)).sort((a, b) => (list as CardId[]).indexOf(a) - (list as CardId[]).indexOf(b))
    const order = known(kept.order)
    // A card that came with a later version stands behind the one it follows in the first order.
    CARDS.forEach((id, at) => { if (!order.includes(id)) order.splice(at ? order.indexOf(CARDS[at - 1]!) + 1 : 0, 0, id) })
    return { order, hidden: known(kept.hidden) }
  } catch {
    return FIRST_LAYOUT
  }
}

/** False when it won't be there the next time. */
export function keepLayout(layout: Layout): boolean {
  try {
    if (isFirst(layout)) localStorage.removeItem(KEY)
    else localStorage.setItem(KEY, JSON.stringify(layout))
    return true
  } catch {
    return false
  }
}

export const isFirst = ({ order, hidden }: Layout) => CARDS.filter(id => hidden.includes(id)).join() === FIRST_LAYOUT.hidden.join() && order.join() === CARDS.join()

export function movedBeside(order: CardId[], id: CardId, target: CardId, side: 'before' | 'after'): CardId[] {
  const others = order.filter(other => other !== id)
  others.splice(others.indexOf(target) + (side === 'after' ? 1 : 0), 0, id)
  return others
}

export const fitBeside = (a: CardId, b: CardId) => SIZES[a][0] + SIZES[b][0] <= COLUMNS

/** The columns each card takes, so that every row is full and the order stays. */
export function widthsOf(cards: CardId[]): number[] {
  const widths: number[] = []
  const fill = (row: CardId[]) => {
    const own: number[] = row.map(id => SIZES[id][0])
    let left = COLUMNS - own.reduce((sum, width) => sum + width, 0)
    row.forEach((id, i) => { const more = Math.min(left, SIZES[id][1] - own[i]!); own[i]! += more; left -= more })
    for (; left > 0; left--) own[own.indexOf(Math.min(...own))]!++
    widths.push(...own)
  }
  let row: CardId[] = []
  for (const id of cards) {
    if (row.reduce((sum, other) => sum + SIZES[other][0], 0) + SIZES[id][0] > COLUMNS) { fill(row); row = [] }
    row.push(id)
  }
  if (row.length) fill(row)
  return widths
}
