import { localeTag, t } from '../../i18n'
import { formatMoney, moneyTicks } from '../../lib/format'
import { providerLabel } from '../../lib/providers'
import type { OverviewBlock } from '../../lib/types'
import { Columns } from '../charts/Columns'
import { Dots } from '../charts/Dots'
import { Card } from '../overview/Card'
import type { Ways } from '../overview/open'
import { localDateKey } from '../../lib/period'
import { percentText, shortDay } from '../text'
import { PARTS } from './One'
import { costText, idsOf, looseOf, moneyText, roundGroups, roundsOf, sumsOf, timeLine, timeText, titleOf, tookOf, type Pull, type Pulls, type Rest } from './rules'
import { counted, roundsText } from './words'

/** Each merged pull request: how long it was open, and what it cost. */
export function TimeCard({ pulls: { rows }, onOpen }: { pulls: Pulls; onOpen: (url: string) => void }) {
  const { took } = sumsOf(rows)
  if (!took) return null
  const seen = rows.flatMap(pull => { const ms = tookOf(pull); return ms !== null && pull.cost > 0 ? [{ pull, ms }] : [] })
  const line = timeLine(seen.map(({ ms }) => ms)), idOf = idsOf(rows), left = rows.length - took.count, unpriced = took.count - seen.length
  if (!seen.length) return null
  const parts = { count: took.inOneDay.toLocaleString(localeTag()), all: took.count.toLocaleString(localeTag()) }
  const back = (pull: Pull) => (roundsOf(pull) ?? 0) > 0
  const dots = seen.map(({ pull, ms }) => {
    const id = idOf(pull), name = `${id.repo} ${id.number}`.trim(), amount = costText(pull).text
    const note = [t('next.pulls.time.after', { took: timeText(ms) }), roundsText(pull)].filter(Boolean).join(', ')
    return { key: pull.url, x: line.at(ms), cost: pull.cost, big: back(pull), label: `${name}, ${amount}, ${note}`, onOpen: () => onOpen(pull.url), tip: () => ({ name, amount, note: [titleOf(pull), note].filter(Boolean).join('. ') }) }
  })
  const kinds = [true, false].filter(kind => seen.some(({ pull }) => back(pull) === kind))
  return (
    <Card className="fill" title={t(took.inOneDay === 0 ? 'next.pulls.time.none' : took.inOneDay === took.count ? 'next.pulls.time.all' : 'next.pulls.time.some', parts)} hint={t('next.pulls.time.hint')}>
      <Dots label={t('next.pulls.time.hint')} dots={dots} ticks={moneyTicks(Math.max(...dots.map(dot => dot.cost)))} names={line.names} border={null} />
      <ul className="cb-legend">
        {kinds.map(kind => <li key={`${kind}`}><i className="cb-dot round" style={{ '--c': kind ? 'var(--accent)' : 'var(--series-4)' }} />{t(kind ? 'next.pulls.time.back' : 'next.pulls.time.straight')}</li>)}
        {left > 0 && <li className="cb-sub">{counted('time.left', left)}</li>}
        {unpriced > 0 && <li className="cb-sub">{counted('time.unpriced', unpriced)}</li>}
      </ul>
    </Card>
  )
}

/** What going back costs: the average by rounds of work after the open. */
export function RoundsCard({ rows }: { rows: readonly Pull[] }) {
  const found = roundGroups(rows)
  if (!found) return null
  const { groups, times } = found, last = groups.at(-1)!
  const parts = PARTS.filter(([part]) => groups.some(group => group[part] > 0))
  const columns = groups.map(group => {
    const name = t(`next.pulls.back.${group.rounds}`), amount = formatMoney(group.cost), of = counted('pulls', group.count)
    return {
      key: group.rounds, values: parts.map(([part]) => group[part]), sum: group.cost, amount, tick: t('next.pulls.back.tick', { name, count: group.count.toLocaleString(localeTag()) }), label: `${name}, ${of}, ${amount}`,
      tip: () => ({ name, amount, lines: parts.map(([part, color]) => ({ name: t(`next.pulls.split.${part}`), amount: formatMoney(group[part]), color })), note: t('next.pulls.back.average', { pulls: of }) }),
    }
  })
  return (
    <Card title={times === null ? t('next.pulls.back.title') : t(`next.pulls.back.times.${last.rounds}`, { times: times.toLocaleString(localeTag(), { maximumFractionDigits: 1 }) })} hint={t('next.pulls.back.hint')}>
      <Columns label={t('next.pulls.back.title')} columns={columns} colors={parts.map(([, color]) => ({ color }))} ticks={moneyTicks(Math.max(...groups.map(group => group.cost)))} average={null} from="start" />
      <ul className="cb-legend">{parts.map(([part, color]) => <li key={part}><i className="cb-dot" style={{ '--c': color }} />{t(`next.pulls.split.${part}`)}</li>)}</ul>
    </Card>
  )
}

const LOOSE = 4

/** What is in none, so that it all adds up to the cost on the Overview. */
export function RestCard({ pulls, rest, guess, here, block, when, ways }: { pulls: Pulls; rest: Rest; /** Part of the whole cost is estimated. */ guess: boolean; /** The Overview shows several computers. */ here: boolean; block: OverviewBlock | undefined; when: string; ways: Ways }) {
  const loose = looseOf(pulls, block), sure = !sumsOf(pulls.rows).guess
  const parts = [
    { id: 'pulls', cost: rest.pulls, color: 'var(--series-1)', note: '' },
    { id: 'before', cost: rest.before, color: 'var(--series-3)', note: '' },
    // Helpers that no session claims are in none either.
    { id: loose?.count === 0 ? 'else' : 'without', cost: rest.without ?? 0, color: 'var(--series-4)', note: loose && loose.count > 0 ? counted('rest.sessions', loose.count) : '' },
    { id: rest.without === null ? 'else' : 'gone', cost: rest.gone, color: rest.without === null ? 'var(--series-4)' : 'var(--series-rest)', note: '' },
  ].filter(part => part.cost >= 0.005)
  const top = rest.without ? loose?.list.slice(0, LOOSE) ?? [] : []
  return (
    <Card className="cb-pulls-rest" title={rest.outside < 0.005 ? t('next.pulls.rest.none') : t('next.pulls.rest.title', { amount: moneyText(rest.outside, guess) })} hint={t('next.pulls.rest.hint', { when })}>
      <div className="cb-pulls-cols">
        <div>
          <span className="cb-share big" aria-hidden="true">{parts.map(part => <i key={part.id} className={part.id === 'gone' ? 'cb-hatch' : undefined} style={{ '--v': `${part.cost / rest.total * 100}%`, '--c': part.color }} />)}</span>
          <dl className="cb-sums">
            {parts.map(part => (
              <div key={part.id}>
                <dt><i className={part.id === 'gone' ? 'cb-dot cb-hatch' : 'cb-dot'} style={{ '--c': part.color }} /><span>{t(`next.pulls.rest.${part.id}`)}{part.note && <span className="cb-sub">, {part.note}</span>}</span></dt>
                <dd>{moneyText(part.cost, part.id === 'pulls' ? !sure : guess)} <span className="cb-sub">{percentText(part.cost / rest.total)}</span></dd>
              </div>
            ))}
            <div><dt>{t(here ? 'next.pulls.rest.here' : 'next.pulls.rest.all')}</dt><dd><b>{moneyText(rest.total, guess)}</b></dd></div>
          </dl>
        </div>
        {top.length > 0 && (
          <div className="cb-list" style={{ '--cols': 'minmax(0, 1fr) max-content' }}>
            <p className="cb-cols"><span>{t('next.pulls.rest.top')}</span><span className="r">{t('next.over.cost')}</span></p>
            {top.map(session => (
              <button key={session.key} type="button" className="cb-row" onClick={() => ways.sessions(session.filters, session.key)}>
                <span><b className="cb-cut" dir="auto">{session.name ?? (session.project ? t('next.sess.unnamed', { tool: providerLabel(session.tool), project: session.project }) : t('next.over.sessions.untitled'))}</b><small className="cb-cut">{[session.name && session.project, (session.name || !session.project) && providerLabel(session.tool), shortDay(localDateKey(new Date(session.at)))].filter(Boolean).join(', ')}</small></span>
                <b className="r">{moneyText(session.cost, session.estimated)}</b>
              </button>
            ))}
          </div>
        )}
      </div>
    </Card>
  )
}
