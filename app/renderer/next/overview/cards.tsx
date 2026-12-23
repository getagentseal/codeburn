import { useContext, useMemo } from 'react'

import { localeTag, t } from '../../i18n'
import { formatCount, formatMoney, isEstimatedCost, moneyTicks } from '../../lib/format'
import { localDateKey } from '../../lib/period'
import { sessionFilters } from '../../lib/investigation'
import { providerLabel } from '../../lib/providers'
import type { OverviewBlock, OverviewSession } from '../../lib/types'
import { Dots } from '../charts/Dots'
import { Hours } from '../charts/Hours'
import { Stream } from '../charts/Stream'
import { tipOn } from '../charts/Tip'
import type { Check } from '../check'
import { dayOf, shiftDays } from '../frame/dates'
import { kindOfWork } from '../names'
import { nameOf as sessionName } from '../today/words'
import { asOfText, changeText, clockText, costText, dayName, Guess, monthMarks, percentText, useCostText } from '../text'
import { keepChoice, readChoice } from '../compare/days'
import { keepPair } from '../compare/pair'
import { Card } from './Card'
import { nameOf } from './ChartCard'
import { wayTo, type Ways } from './open'
import { colorsOf, goneCost, hourGrid, modelRows, mostlyKnown, movesOf, promptPrices, rowId, shippedOf, streamOf, type Compared, type Moves, type SplitBy, type Stop } from './story'

// --- what changed ---

export const changesOf = (block: OverviewBlock, compared: Compared, dims: SplitBy[]) => dims.map(by => ({ by, moves: movesOf(block, by, compared) })).filter(({ moves }) => moves.rows.length > 0)

export function Changes({ block, compared, than, dims, ways }: { block: OverviewBlock; compared: Compared; than: string; dims: SplitBy[]; ways: Ways }) {
  const lists = changesOf(block, compared, dims), whole = useContext(Guess)
  if (!lists.length) return null
  const all = lists.flatMap(({ moves }) => [...moves.rows, ...(moves.others ? [moves.others] : [])])
  const up = Math.max(0, ...all.map(move => move.by)), down = Math.max(0, ...all.map(move => -move.by))
  const zero = down / (up + down) * 100
  const days = ({ from, to }: Compared['now']) => ({ from, to })
  const compare = () => { keepChoice({ ...readChoice(), last7: false, before: days(compared.before), now: days(compared.now) }); ways.go('periods') }
  return (
    <Card title={changesTitle(lists[0].moves)} hint={t('next.over.moves.against', { than })} action={<button type="button" className="cb-link" onClick={compare}>{t('next.over.moves.compare')}</button>}>
      {lists.map(({ by, moves }) => (
        <div key={by} className="cb-list cb-moves" style={{ '--cols': 'minmax(0, 1.15fr) minmax(56px, 1fr) max-content' }}>
          <p className="cb-cols"><span>{t(`next.over.split.${by}`)}</span><span /><span className="r">{by === lists[0].by ? t('next.over.moves.change') : ''}</span></p>
          {[...moves.rows, ...(moves.others ? [moves.others] : [])].map(move => {
            const named = 'id' in move, guess = named ? move.guess : whole
            const name = named ? move.name ?? t('next.over.unknown') : t('next.over.moves.others', { count: move.count })
            const way = named ? wayTo(by, block.splits[by].rows.find(row => rowId(by, row) === move.id), ways) : undefined
            const width = Math.abs(move.by) / (up + down) * 100
            const Row = way ? 'button' : 'div'
            return (
              <Row
                key={named ? move.id : '\u0000others'} className="cb-row" {...(way ? { type: 'button' as const, onClick: way.open } : {})}
                {...tipOn(() => ({ name, amount: changeText(move.by, guess), note: [t('next.over.moves.fromTo', { before: costText(move.before, guess), now: costText(move.now, guess) }), way && t(way.filters ? 'next.over.only' : 'next.over.itsSessions')].filter(Boolean).join('. ') }))}
              >
                <span className="cb-named"><span className="cb-cut">{name}</span>{named && move.isNew && <span className="cb-tag">{t('next.over.moves.new')}</span>}</span>
                <span className="cb-ways" style={{ '--z': `${zero}%`, '--x': `${move.by > 0 ? zero : zero - width}%`, '--w': `${width}%` }}><i className={move.by < 0 ? 'down' : undefined} /></span>
                <b className="r">{changeText(move.by, guess)}</b>
              </Row>
            )
          })}
        </div>
      ))}
    </Card>
  )
}

function changesTitle(moves: Moves): string {
  if (moves.unsure) return t('next.over.moves.title')
  const named = moves.rows.filter(move => move.name !== undefined)
  const up = named.find(move => move.by > 0), down = named.find(move => move.by < 0), big = named[0]
  if (!big) return t('next.over.moves.title')
  if (up && down && Math.min(up.by, -down.by) > 0.15 * Math.max(up.by, -down.by)) {
    return t(up.by >= -down.by ? 'next.over.moves.upWhile' : 'next.over.moves.downWhile', { up: up.name!, rise: costText(up.by, up.guess), down: down.name!, fall: costText(-down.by, down.guess) })
  }
  return t(big.by > 0 ? 'next.over.moves.up' : 'next.over.moves.down', { name: big.name!, amount: costText(Math.abs(big.by), big.guess) })
}

// --- how few sessions carry the cost ---

const MINUTE = 60_000
const DAY = 86_400_000

export function SessionDots({ block, ways }: { block: OverviewBlock; ways: Ways }) {
  const { sessions, total, firstDay } = block, money = useCostText()
  const { list, count, half } = sessions
  const first = firstDay && firstDay > total.from && firstDay <= total.to ? firstDay : total.from
  const one = first === total.to
  const daysSince = (key: string) => Math.round((dayOf(key).getTime() - dayOf(first).getTime()) / DAY)
  const days = daysSince(total.to) + 1
  // By the clock on the wall: a day the clocks change has 23 or 25 hours, and the names below stay where they are.
  const hourOf = (minutes: number) => { const when = new Date(minutes * MINUTE); return daysSince(localDateKey(when)) * 24 + when.getHours() + when.getMinutes() / 60 }
  const hours = list.map(session => hourOf(session[4]))
  const from = one ? Math.max(0, Math.floor(Math.min(8, ...hours))) : 0
  const to = one ? Math.min(24, Math.ceil(Math.max(20, ...hours))) : days * 24
  const at = (hour: number) => Math.min(1, Math.max(0, (hour - from) / (to - from)))

  const names: Array<{ at: number; text: string }> = []
  if (one) for (let hour = Math.ceil(from / 3) * 3; hour <= to; hour += 3) names.push({ at: at(hour), text: `${hour}:00` })
  else if (days > 62) names.push(...monthMarks(first, days, 6))
  else for (let i = 0; i < days; i += days <= 8 ? Math.ceil(days / 4) : days <= 31 ? 7 : 14) {
    const day = shiftDays(first, i)
    names.push(days <= 8 ? { at: (i + 0.5) / days, text: dayName(day, true) } : { at: i / days, text: dayName(day) })
  }
  const dots = list.map((session, i) => {
    const [id, , , model, minutes, cost, prompts, estimated, folder, title] = session
    const project = sessions.projects[session[2]], begun = new Date(minutes * MINUTE)
    const tool = sessions.tools[session[1]], name = sessionName({ title, id, tool, project }, providerLabel)
    const open = () => ways.sessions(sessionFilters({ provider: tool, sessionId: id }), `${tool}\u0000${sessions.folders[folder]}\u0000${id}`)
    const amount = money(cost, !!estimated)
    return {
      key: `${tool}\u0000${id}\u0000${i}`, x: at(hours[i]), cost, big: i < half, label: `${name}, ${amount}`, onOpen: open,
      tip: () => ({ name, amount, note: [title && project, sessions.models[model], prompts > 0 && formatCount(prompts, 'prompt'), `${begun.toLocaleDateString(localeTag(), { day: 'numeric', month: 'short' })} ${clockText(begun)}`].filter(Boolean).join(', ') }),
    }
  })
  const top = Math.max(0, ...list.map((session: OverviewSession) => session[5]))
  const border = half > 0 && half < list.length && list[half - 1][5] > list[half][5] ? (list[half - 1][5] + list[half][5]) / 2 : null
  const numbers = (n: number) => formatCount(n, 'session')
  const missing = goneCost(block, sessions.cost)
  const share = list.slice(0, half).reduce((sum, session) => sum + session[5], 0) / Math.max(total.cost, sessions.cost)
  const known = mostlyKnown(missing, total.cost), halved = known && share < 0.55
  const parts = { few: half.toLocaleString(localeTag()), all: numbers(count), share: percentText(share) }
  return (
    <Card
      className="fill" title={!known ? t('next.over.sessions.plain') : half === 1 ? t(halved ? 'next.over.sessions.one' : 'next.over.sessions.onePart', parts) : t(halved ? 'next.over.sessions.half' : 'next.over.sessions.part', parts)} hint={t('next.over.sessions.hint')}
      action={<button type="button" className="cb-link" onClick={() => ways.go('sessions')}>{t('next.over.seeAll')}</button>}
    >
      <Dots label={t('next.over.sessions.hint')} dots={dots} ticks={moneyTicks(top)} names={names} border={border} />
      <ul className="cb-legend">
        <li><i className="cb-dot round" style={{ '--c': 'var(--accent)' }} />{halved ? t('next.over.sessions.big') : t('next.over.sessions.costly', { sessions: numbers(half) })}</li>
        <li><i className="cb-dot round" style={{ '--c': 'var(--series-4)' }} />{t(halved ? 'next.over.sessions.rest' : 'next.over.sessions.others', { sessions: numbers(count - half) })}</li>
        {list.length < count && <li className="cb-sub">{t('next.over.sessions.costliest', { count: list.length.toLocaleString(localeTag()) })}</li>}
      </ul>
      {missing > total.cost / 100 && <p className="cb-hint cb-below">{t('next.over.flow.missing', { amount: money(missing) })}</p>}
    </Card>
  )
}

// --- where it went, and whether it shipped ---

export function FlowCard({ block, whole, outcome, ways }: { block: OverviewBlock; whole?: OverviewBlock; outcome: Check | null; ways: Ways }) {
  const { flow, splits } = block, money = useCostText()
  const colors = useMemo(() => colorsOf('model', splits.model, whole?.splits.model), [splits.model, whole])
  const stream = useMemo(() => streamOf(flow, name => colors.get(name)), [flow, colors])
  const shipped = outcome?.report ? shippedOf(outcome.report) : null
  if (!stream.stops.length) return null
  const total = stream.trips.reduce((sum, trip) => sum + trip.cost, 0) + flow.missing
  const titles = (['model', 'project', 'work'] as const).map(by => t(`next.over.split.${by}`))
  const from = (stop: Stop) => {
    const by = (['model', 'project', 'work'] as const)[stop.column]
    return { by, row: stop.name === null ? undefined : splits[by].rows.find(row => row.name === stop.name) }
  }
  const way = (stop: Stop) => { const { by, row } = from(stop); return wayTo(by, row, ways) }
  const guess = (stop: Stop) => { const { row } = from(stop); return row && isEstimatedCost(row.cost, row.estimated) }
  const stopName = (stop: Stop) => stop.column === 2 && stop.name !== null ? kindOfWork(stop.name) : nameOf(stop)
  const committed = shipped?.parts.find(part => part.id === 'committed')
  return (
    <Card title={committed && shipped!.known >= 0.5 && !outcome!.old ? t('next.over.flow.committed', { share: percentText(committed.share) }) : t('next.over.flow.title')} hint={t('next.over.flow.hint')}>
      <Stream
        label={t('next.over.flow.title')} stream={stream} titles={titles} nameOf={stopName} amountOf={stop => money(stop.cost, guess(stop))} onOpen={stop => way(stop)?.open}
        tipOf={stop => { const open = way(stop); return { name: stopName(stop), amount: money(stop.cost, guess(stop)), note: [t('next.over.ofCost', { share: percentText(stop.cost / total) }), open && t(open.filters ? 'next.over.only' : 'next.over.itsSessions')].filter(Boolean).join('. ') } }}
        bandTip={band => ({ name: t('next.over.flow.band', { from: stopName(band.from), to: stopName(band.to) }), amount: money(band.cost, guess(band.from) === false ? false : guess(band.to)), note: band.from.column ? t('next.over.flow.by', { model: nameOf({ name: flow.models[band.model] ?? null }) }) : t('next.over.ofCost', { share: percentText(band.cost / total) }) })}
      />
      {flow.missing >= 0.005 && <p className="cb-hint cb-below">{t('next.over.flow.missing', { amount: money(flow.missing) })}</p>}
      {outcome && <Outcome outcome={outcome} shipped={shipped} />}
    </Card>
  )
}

export const OUTCOME_COLORS = { committed: 'var(--accent)', notShipped: 'var(--series-3)', reverted: 'var(--series-2)', unclear: 'var(--series-rest)' }

function Outcome({ outcome, shipped }: { outcome: Check; shipped: ReturnType<typeof shippedOf> }) {
  const money = useCostText()
  if (!shipped || !outcome.report) {
    return (
      <div className="cb-ask" role="status">
        <p><b>{t('next.over.result.ask')}</b> <span className="cb-sub">{outcome.running ? t('next.over.result.running') : outcome.error ? t('next.over.result.failed') : outcome.report ? t('next.over.result.none') : t('next.over.result.why')}</span></p>
        {outcome.running
          ? <button type="button" className="cb-button plain" onClick={outcome.stop}>{t('next.over.result.stop')}</button>
          : <button type="button" className="cb-button plain" onClick={outcome.request}>{t(outcome.error || outcome.report ? 'next.over.result.again' : 'next.over.result.check')}</button>}
      </div>
    )
  }
  return (
    <div className="cb-result">
      <span className="cb-share big" aria-hidden="true">{shipped.parts.map(part => <i key={part.id} className={part.id === 'unclear' ? 'cb-hatch' : undefined} style={{ '--v': `${part.share * 100}%`, '--c': OUTCOME_COLORS[part.id] }} />)}</span>
      <ul className="cb-legend">
        {shipped.parts.map(part => <li key={part.id}><i className={part.id === 'unclear' ? 'cb-dot cb-hatch' : 'cb-dot'} style={{ '--c': OUTCOME_COLORS[part.id] }} />{t(`next.over.result.${part.id}`)}<span className="cb-sub">{money(part.cost)}, {percentText(part.share)}</span></li>)}
        {(outcome.running || outcome.error) && <li className="cb-sub">{asOfText(outcome.at)}</li>}
        <li className="cb-sub" role="status">{outcome.running ? t('next.over.result.running') : outcome.error ? t('next.over.result.failed') : asOfText(outcome.at)}</li>
        <li><button type="button" className="cb-link" onClick={outcome.running ? outcome.stop : outcome.request}>{t(outcome.running ? 'next.over.result.stop' : 'next.over.result.again')}</button></li>
      </ul>
    </div>
  )
}

// --- what each model gives for its cost ---

const MODELS = 7

export function ModelsCard({ block, whole, unpriced, ways }: { block: OverviewBlock; whole?: OverviewBlock; unpriced: string[]; ways: Ways }) {
  const rows = modelRows(block)
  if (!rows.length) return null
  const colors = colorsOf('model', block.splits.model, whole?.splits.model)
  const prices = promptPrices(block), money = useCostText()
  const compare = () => { if ('high' in prices) keepPair({ a: prices.high, b: prices.low }); ways.go('compare') }
  const guess = (row: { cost: number; estimated?: number } | undefined) => row && isEstimatedCost(row.cost, row.estimated) ? '~' : ''
  const title = prices.kind === 'none' ? t('next.over.models.title')
    : prices.kind === 'one' ? t('next.over.models.one', { model: prices.name, amount: guess(rows.find(row => row.name === prices.name)) + formatMoney(prices.cost) })
      : prices.kind === 'same' ? t('next.over.models.same')
        : prices.kind === 'sameTwo' ? t('next.over.models.sameTwo', { high: prices.high, low: prices.low })
          : t('next.over.models.apart', { high: prices.high, low: prices.low, times: prices.times.toLocaleString(localeTag(), { maximumFractionDigits: 1, minimumFractionDigits: prices.times < 10 ? 1 : 0 }) })
  return (
    <Card title={title} hint={t('next.over.models.hint')} action={rows.length > 1 && <button type="button" className="cb-link" onClick={compare}>{t('next.over.models.compare')}</button>}>
      <table className="cb-table cb-models" aria-label={t('next.over.models.title')}>
        <thead><tr><th>{t('next.over.split.model')}</th><th className="r">{t('next.over.cost')}</th><th className="r">{t('next.over.models.prompt')}</th><th className="r">{t('next.over.models.firstTry')}</th></tr></thead>
        <tbody>
          {rows.slice(0, MODELS).map(row => (
            <tr key={row.name}>
              <td>
                <button type="button" className="cb-named" onClick={wayTo('model', row, ways)!.open}><i className="cb-dot" style={{ '--c': colors.get(row.name) ?? 'var(--series-rest)' }} /><b className="cb-cut">{row.name}</b></button>
                {row.work && <p className="cb-hint cb-named"><span className="cb-cut">{kindOfWork(row.work.name)}</span> <span>{percentText(row.work.share)}</span></p>}
              </td>
              <td className="r"><b>{guess(row)}{formatMoney(row.cost)}</b></td>
              <td className="r">{row.perPrompt === null ? <span className="cb-sub">{t('next.over.models.helper')}</span> : guess(row) + formatMoney(row.perPrompt)}</td>
              <td className="r">{row.firstTry === null ? <span className="cb-sub">{t('next.over.models.noEdits')}</span> : percentText(row.firstTry)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {(rows.length > MODELS || unpriced.length > 0) && (
        <p className="cb-hint cb-below">
          {[rows.length > MODELS && t('next.over.models.more', { count: rows.length - MODELS, amount: money(rows.slice(MODELS).reduce((sum, row) => sum + row.cost, 0)) }), unpriced.length > 0 && t('next.over.models.unpriced', { names: unpriced.slice(0, 4).join(', ') + (unpriced.length > 4 ? ` +${unpriced.length - 4}` : '') })].filter(Boolean).join(' ')}
        </p>
      )}
    </Card>
  )
}

// --- when ---

export function HoursCard({ block, ways }: { block: OverviewBlock; ways: Ways }) {
  const grid = useMemo(() => hourGrid(block), [block]), money = useCostText()
  if (!grid) return null
  const { best } = grid
  const title = grid.missing ? t('next.over.hours.plain') : t('next.over.hours.title', { share: percentText(best.share), from: `${best.from}:00`, to: `${best.from + 3}:00` })
  const one = block.total.from === block.total.to
  return (
    <Card className="fill" title={title} hint={t(!block.hours.days ? 'next.over.hours.weekdays' : one ? 'next.over.hours.week' : 'next.over.hours.days')}>
      <Hours label={title} grid={grid} onOpen={ways.day} />
      {block.hours.missing >= 0.005 && <p className="cb-hint cb-below">{t('next.over.hours.missing', { amount: money(block.hours.missing) })}</p>}
    </Card>
  )
}

