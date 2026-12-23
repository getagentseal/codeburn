import { useMemo } from 'react'

import { localeTag, t } from '../../i18n'
import { formatCount, formatMoney, moneyTicks } from '../../lib/format'
import { sessionFilters } from '../../lib/investigation'
import type { OverviewBlock, OverviewSession } from '../../lib/types'
import type { YieldOnRequest } from '../../hooks/useYieldOnRequest'
import { Dots } from '../charts/Dots'
import { Hours } from '../charts/Hours'
import { Stream } from '../charts/Stream'
import { tipOn } from '../charts/Tip'
import { dayOf, shiftDays } from '../frame/dates'
import { asOfText, changeText, clockText, dayTick, monthMarks, percentText, shortDay } from '../text'
import { Card } from './Card'
import { nameOf } from './ChartCard'
import { wayTo, type Ways } from './open'
import { colorsOf, hourGrid, modelRows, movesOf, promptPrices, rowId, shippedOf, streamOf, type Compared, type Moves, type SplitBy, type Stop } from './story'

// ————— what changed —————

export function Changes({ block, compared, than, dims, ways }: { block: OverviewBlock; compared: Compared; than: string; dims: SplitBy[]; ways: Ways }) {
  const lists = dims.map(by => ({ by, moves: movesOf(block, by, compared) })).filter(({ moves }) => moves.rows.length > 0)
  if (!lists.length) return null
  const all = lists.flatMap(({ moves }) => [...moves.rows, ...(moves.others ? [moves.others] : [])])
  const up = Math.max(0, ...all.map(move => move.by)), down = Math.max(0, ...all.map(move => -move.by))
  const zero = down / (up + down) * 100
  return (
    <Card wide="three" title={changesTitle(lists[0].moves)} hint={t('next.over.moves.against', { than })} action={<button type="button" className="cb-link" onClick={() => ways.go('periods')}>{t('next.over.moves.compare')}</button>}>
      {lists.map(({ by, moves }) => (
        <div key={by} className="cb-list cb-moves" style={{ '--cols': 'minmax(0, 1.15fr) minmax(56px, 1fr) max-content' }}>
          <p className="cb-cols"><b>{t(`next.over.split.${by}`)}</b><span /><span className="cb-r">{by === lists[0].by ? t('next.over.moves.change') : ''}</span></p>
          {[...moves.rows, ...(moves.others ? [moves.others] : [])].map(move => {
            const named = 'id' in move
            const name = named ? move.name ?? t('next.over.unknown') : t('next.over.moves.others', { count: move.count })
            const way = named ? wayTo(by, block.splits[by].rows.find(row => rowId(by, row) === move.id), ways) : undefined
            const width = Math.abs(move.by) / (up + down) * 100
            const Row = way ? 'button' : 'div'
            return (
              <Row
                key={named ? move.id : '\u0000others'} className="cb-row" {...(way ? { type: 'button' as const, onClick: way.open } : {})}
                {...tipOn(() => ({ name, amount: changeText(move.by), note: [t('next.over.moves.fromTo', { before: formatMoney(move.before), now: formatMoney(move.now) }), way && t(way.filters ? 'next.over.only' : 'next.over.itsSessions')].filter(Boolean).join('. ') }))}
              >
                <span className="cb-named"><span className="cb-cut">{name}</span>{named && move.isNew && <span className="cb-tag">{t('next.over.moves.new')}</span>}</span>
                <span className="cb-ways" style={{ '--z': `${zero}%`, '--x': `${move.by > 0 ? zero : zero - width}%`, '--w': `${width}%` }}><i className={move.by < 0 ? 'down' : undefined} /></span>
                <b className="cb-r">{changeText(move.by)}</b>
              </Row>
            )
          })}
        </div>
      ))}
    </Card>
  )
}

function changesTitle(moves: Moves): string {
  const named = moves.rows.filter(move => move.name !== undefined)
  const up = named.find(move => move.by > 0), down = named.find(move => move.by < 0), big = named[0]
  if (!big) return t('next.over.moves.title')
  if (up && down && Math.min(up.by, -down.by) > 0.15 * Math.max(up.by, -down.by)) {
    return t(up.by >= -down.by ? 'next.over.moves.upWhile' : 'next.over.moves.downWhile', { up: up.name!, rise: formatMoney(up.by), down: down.name!, fall: formatMoney(-down.by) })
  }
  return t(big.by > 0 ? 'next.over.moves.up' : 'next.over.moves.down', { name: big.name!, amount: formatMoney(Math.abs(big.by)) })
}

// ————— how few sessions carry the cost —————

const MINUTE = 60_000

export function SessionDots({ block, ways }: { block: OverviewBlock; ways: Ways }) {
  const { sessions, total, firstDay } = block
  const { list, count, half } = sessions
  const first = firstDay && firstDay > total.from && firstDay <= total.to ? firstDay : total.from
  const one = first === total.to
  const start = dayOf(first).getTime(), end = dayOf(shiftDays(total.to, 1)).getTime()
  const hours = list.map(session => (session[4] * MINUTE - start) / 3_600_000)
  const from = one ? start + Math.max(0, Math.floor(Math.min(8, ...hours))) * 3_600_000 : start
  const to = one ? start + Math.min(24, Math.ceil(Math.max(20, ...hours))) * 3_600_000 : end
  const at = (time: number) => Math.min(1, Math.max(0, (time - from) / (to - from)))
  const days = Math.round((end - start) / 86_400_000)

  const names: Array<{ at: number; text: string }> = []
  if (one) for (let time = start; time <= to; time += 3 * 3_600_000) { if (time >= from) names.push({ at: at(time), text: `${(time - start) / 3_600_000}:00` }) }
  else if (days > 62) names.push(...monthMarks(first, days, 6))
  else for (let i = 0; i < days; i += days <= 8 ? Math.ceil(days / 4) : days <= 31 ? 7 : 14) {
    const day = shiftDays(first, i)
    names.push(days <= 8 ? { at: (i + 0.5) / days, text: dayTick(day) } : { at: i / days, text: shortDay(day) })
  }
  const dots = list.map((session, i) => {
    const [id, , , model, minutes, cost, prompts, estimated, folder, title] = session
    const project = sessions.projects[session[2]], begun = new Date(minutes * MINUTE)
    const name = title ?? project ?? t('next.over.sessions.untitled')
    const tool = sessions.tools[session[1]]
    const open = () => ways.sessions(sessionFilters({ provider: tool, sessionId: id }), `${tool}\u0000${sessions.folders[folder]}\u0000${id}`)
    const amount = `${estimated ? '~' : ''}${formatMoney(cost)}`
    return {
      key: `${tool}\u0000${id}\u0000${i}`, x: at(minutes * MINUTE), cost, big: i < half, label: `${name}, ${amount}`, onOpen: open,
      tip: () => ({ name, amount, note: [title && project, sessions.models[model], prompts > 0 && formatCount(prompts, 'prompt'), `${begun.toLocaleDateString(localeTag(), { day: 'numeric', month: 'short' })} ${clockText(begun)}`].filter(Boolean).join(', ') }),
    }
  })
  const top = Math.max(0, ...list.map((session: OverviewSession) => session[5]))
  const border = half > 0 && half < list.length && list[half - 1][5] > list[half][5] ? (list[half - 1][5] + list[half][5]) / 2 : null
  const numbers = (n: number) => formatCount(n, 'session')
  return (
    <Card
      wide="three" className="fill" title={half === 1 ? t('next.over.sessions.one') : t('next.over.sessions.half', { few: half.toLocaleString(localeTag()), all: numbers(count) })} hint={t('next.over.sessions.hint')}
      action={<button type="button" className="cb-link" onClick={() => ways.go('sessions')}>{t('next.over.seeAll')}</button>}
    >
      <Dots label={t('next.over.sessions.hint')} dots={dots} ticks={moneyTicks(top)} names={names} border={border} />
      <ul className="cb-legend">
        <li><i className="cb-dot round" style={{ '--c': 'var(--accent)' }} />{t('next.over.sessions.big')}</li>
        <li><i className="cb-dot round" style={{ '--c': 'var(--series-4)' }} />{t('next.over.sessions.rest', { sessions: numbers(count - half) })}</li>
        {list.length < count && <li className="cb-sub">{t('next.over.sessions.costliest', { count: list.length.toLocaleString(localeTag()) })}</li>}
      </ul>
    </Card>
  )
}

// ————— where it went, and whether it shipped —————

export function FlowCard({ block, whole, outcome, ways }: { block: OverviewBlock; whole?: OverviewBlock; outcome: YieldOnRequest | null; ways: Ways }) {
  const { flow, splits } = block
  const colors = useMemo(() => colorsOf('model', splits.model, whole?.splits.model), [splits.model, whole])
  const stream = useMemo(() => streamOf(flow, name => colors.get(name)), [flow, colors])
  const shipped = outcome?.report ? shippedOf(outcome.report) : null
  if (!stream.stops.length) return null
  const total = stream.trips.reduce((sum, trip) => sum + trip.cost, 0)
  const titles = (['model', 'project', 'work'] as const).map(by => t(`next.over.split.${by}`))
  const way = (stop: Stop) => {
    if (stop.name === null) return undefined
    const by = (['model', 'project', 'work'] as const)[stop.column]
    return wayTo(by, splits[by].rows.find(row => row.name === stop.name), ways)
  }
  const committed = shipped?.parts.find(part => part.id === 'committed')
  return (
    <Card title={committed && shipped!.known >= 0.5 ? t('next.over.flow.committed', { share: percentText(committed.share) }) : t('next.over.flow.title')} hint={t('next.over.flow.hint')}>
      <Stream
        label={t('next.over.flow.title')} stream={stream} titles={titles} nameOf={nameOf} onOpen={stop => way(stop)?.open}
        tipOf={stop => { const open = way(stop); return { name: nameOf(stop), amount: formatMoney(stop.cost), note: [t('next.over.ofCost', { share: percentText(stop.cost / total) }), open && t(open.filters ? 'next.over.only' : 'next.over.itsSessions')].filter(Boolean).join('. ') } }}
        bandTip={band => ({ name: t('next.over.flow.band', { from: nameOf(band.from), to: nameOf(band.to) }), amount: formatMoney(band.cost), note: band.from.column ? t('next.over.flow.by', { model: nameOf({ name: flow.models[band.model] ?? null }) }) : t('next.over.ofCost', { share: percentText(band.cost / total) }) })}
      />
      {flow.missing >= 0.005 && <p className="cb-hint cb-below">{t('next.over.flow.missing', { amount: formatMoney(flow.missing) })}</p>}
      {outcome && <Outcome outcome={outcome} shipped={shipped} />}
    </Card>
  )
}

const OUTCOME_COLORS = { committed: 'var(--accent)', notShipped: 'var(--series-3)', reverted: 'var(--series-2)', unclear: 'var(--series-rest)' }

function Outcome({ outcome, shipped }: { outcome: YieldOnRequest; shipped: ReturnType<typeof shippedOf> }) {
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
        {shipped.parts.map(part => <li key={part.id}><i className={part.id === 'unclear' ? 'cb-dot cb-hatch' : 'cb-dot'} style={{ '--c': OUTCOME_COLORS[part.id] }} />{t(`next.over.result.${part.id}`)}<span className="cb-sub">{formatMoney(part.cost)}, {percentText(part.share)}</span></li>)}
        <li className="cb-sub" role="status">{outcome.running ? t('next.over.result.running') : outcome.error ? t('next.over.result.failed') : asOfText(outcome.at)}</li>
        <li><button type="button" className="cb-link" onClick={outcome.running ? outcome.stop : outcome.request}>{t(outcome.running ? 'next.over.result.stop' : 'next.over.result.again')}</button></li>
      </ul>
    </div>
  )
}

// ————— what each model gives for its cost —————

const MODELS = 7

export function ModelsCard({ block, whole, unpriced, ways }: { block: OverviewBlock; whole?: OverviewBlock; unpriced: string[]; ways: Ways }) {
  const rows = modelRows(block)
  if (!rows.length) return null
  const colors = colorsOf('model', block.splits.model, whole?.splits.model)
  const prices = promptPrices(block)
  const title = prices.kind === 'none' ? t('next.over.models.title')
    : prices.kind === 'one' ? t('next.over.models.one', { model: prices.name, amount: formatMoney(prices.cost) })
      : prices.kind === 'same' ? t('next.over.models.same')
        : t('next.over.models.apart', { high: prices.high, low: prices.low, times: prices.times.toLocaleString(localeTag(), { maximumFractionDigits: 1, minimumFractionDigits: prices.times < 10 ? 1 : 0 }) })
  return (
    <Card wide="three" title={title} hint={t('next.over.models.hint')} action={rows.length > 1 && <button type="button" className="cb-link" onClick={() => ways.go('compare')}>{t('next.over.models.compare')}</button>}>
      <table className="cb-table cb-models">
        <thead><tr><th>{t('next.over.split.model')}</th><th className="r">{t('next.over.cost')}</th><th className="r">{t('next.over.models.prompt')}</th><th className="r">{t('next.over.models.firstTry')}</th></tr></thead>
        <tbody>
          {rows.slice(0, MODELS).map(row => (
            <tr key={row.name}>
              <td>
                <button type="button" className="cb-named" onClick={wayTo('model', row, ways)!.open}><i className="cb-dot" style={{ '--c': colors.get(row.name) ?? 'var(--series-rest)' }} /><b className="cb-cut">{row.name}</b></button>
                {row.work && <p className="cb-hint cb-cut">{t('next.over.models.work', { work: row.work.name, share: percentText(row.work.share) })}</p>}
              </td>
              <td className="r">{(row.estimated ?? 0) > row.cost / 2 ? '~' : ''}{formatMoney(row.cost)}</td>
              <td className="r">{row.perPrompt === null ? <span className="cb-sub">{t('next.over.models.helper')}</span> : formatMoney(row.perPrompt)}</td>
              <td className="r">{row.firstTry === null ? <span className="cb-sub">{t('next.over.models.noEdits')}</span> : percentText(row.firstTry)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {(rows.length > MODELS || unpriced.length > 0) && (
        <p className="cb-hint cb-below">
          {[rows.length > MODELS && t('next.over.models.more', { count: rows.length - MODELS, amount: formatMoney(rows.slice(MODELS).reduce((sum, row) => sum + row.cost, 0)) }), unpriced.length > 0 && t('next.over.models.unpriced', { names: unpriced.slice(0, 4).join(', ') + (unpriced.length > 4 ? ` +${unpriced.length - 4}` : '') })].filter(Boolean).join(' ')}
        </p>
      )}
    </Card>
  )
}

// ————— when —————

export function HoursCard({ block, ways }: { block: OverviewBlock; ways: Ways }) {
  const grid = useMemo(() => hourGrid(block), [block])
  if (!grid) return null
  const { best } = grid
  const title = t('next.over.hours.title', { share: percentText(best.share), from: `${best.from}:00`, to: `${best.from + 3}:00` })
  const one = block.total.from === block.total.to
  return (
    <Card wide="three" className="fill" title={title} hint={t(!block.hours.days ? 'next.over.hours.weekdays' : one ? 'next.over.hours.week' : 'next.over.hours.days')}>
      <Hours label={title} grid={grid} onOpen={ways.day} />
      {block.hours.missing >= 0.005 && <p className="cb-hint cb-below">{t('next.over.hours.missing', { amount: formatMoney(block.hours.missing) })}</p>}
    </Card>
  )
}

