import { useRef } from 'react'

import { t } from '../../i18n'
import { formatMoney, isEstimatedCost, moneyTicks, toUsd } from '../../lib/format'
import type { ResultsJson } from '../../lib/types'
import type { Section } from '../../pages'
import { axisWidth, Columns, Grid, lettersOf, useWidth } from '../charts/Columns'
import { tipOn, useMarks, walkMarks } from '../charts/Tip'
import { Card } from '../overview/Card'
import { wonOf, type Worth } from '../plans/rules'
import { inRow, sentences, shownText } from '../plans/words'
import { addsUp, moneyText, type Pulls } from '../pulls/rules'
import { costText, monthName } from '../text'
import { monthOf, toolsOf, workOf, type Did, type Merged, type Worked } from './rules'
import { counted as pulled } from '../pulls/words'
import { counted, countTicks, whole } from './words'

export type Go = (section: Section) => void
const LETTER = 7

// --- pull requests ---

export function MergedCard({ pulls, merged: { months, undated }, go }: { pulls: Pulls | null; merged: { months: Merged[]; undated: number }; go: Go }) {
  const open = pulls && pulls.rows.length > 0 && <button type="button" className="cb-link" onClick={() => go('pullRequests')}>{t('next.over.seeAll')}</button>
  if (pulls && !addsUp(pulls)) return <Card title={t('next.over.old.title')} hint={t('next.over.old.hint')} action={open} />
  if (!months.length) return <Card title={t(undated ? 'next.results.merged.count' : 'next.results.merged.none')} hint={undated ? counted('merged.undated', undated) : t('next.results.merged.known')} action={open} />
  const priced = months.filter(month => month.cost !== null), last = priced.at(-1), before = priced.at(-2), this_ = months.at(-1)!
  const text = (month: Merged) => moneyText(month.cost!, month.guess), priceless = months.reduce((sum, month) => sum + month.priceless, 0)
  return (
    <Card
      className="fill" action={open}
      title={last ? t('next.results.merged.title', { amount: text(last), month: monthName(last.month) }) : t('next.results.merged.count')}
      hint={last ? sentences([t('next.results.merged.average'), before && t('next.results.merged.before', { amount: text(before), month: monthName(before.month) }), !this_.count && t('next.results.merged.yet', { month: monthName(this_.month) })]) : t('next.results.merged.unpriced')}
    >
      {months.length > 1 && (last ? <Course months={months} label={t('next.results.merged.count')} /> : <Counts months={months} label={t('next.results.merged.count')} />)}
      <p className={months.length > 1 ? 'cb-hint cb-foot' : 'cb-hint'}>
        {sentences([
          months.length > 1 ? last && t('next.results.merged.under') : t('next.results.merged.first', { merged: pulled('count.merged', this_.count), month: monthName(this_.month) }),
          t('next.results.merged.known'), last && priceless > 0 && counted('merged.priceless', priceless), undated > 0 && counted('merged.undated', undated),
        ])}
      </p>
    </Card>
  )
}

/** Without a price there is still how many. */
function Counts({ months, label }: { months: Merged[]; label: string }) {
  const columns = months.map((month, i) => {
    const name = monthName(month.month), amount = whole(month.count), said = pulled('count.merged', month.count)
    return { key: month.month, values: [month.count], sum: month.count, amount, tick: monthName(month.month, 'short'), now: i === months.length - 1, label: `${name}, ${said}`, tip: () => ({ name, amount: said }) }
  })
  return <Columns label={label} columns={columns} colors={[{ color: 'var(--accent)' }]} ticks={countTicks(Math.max(...months.map(month => month.count)))} average={null} from="end" />
}

/** The average of each month, with how many were merged under its name. A month without one is a gap. */
function Course({ months, label }: { months: Merged[]; label: string }) {
  const row = useRef<HTMLDivElement>(null)
  useMarks(row)
  const ticks = moneyTicks(Math.max(0.01, ...months.map(month => month.cost ?? 0))), top = ticks.at(-1)!.at || 1
  const room = useWidth(row) / months.length, fits = (texts: string[], spare: number) => room > 0 ? Math.max(...texts.map(lettersOf)) * LETTER + spare <= room : false
  const names = months.map(month => monthName(month.month, 'short')), amounts = months.map(month => month.cost === null ? '' : moneyText(month.cost, month.guess))
  const step = room > 0 ? Math.max(1, Math.ceil((Math.max(...names.map(lettersOf), ...months.map(month => whole(month.count).length)) * LETTER + 6) / room)) : 1
  // Where the line rises on, a number above its dot would stand in the line.
  const under = months.map(({ cost }, i) => {
    const near = [months[i - 1]?.cost, months[i + 1]?.cost].filter(next => next != null)
    return cost !== null && cost / top > 0.12 && near.reduce((sum, next) => sum + next - cost, 0) > 0
  })
  const x = (i: number) => (i + 0.5) / months.length * 100, y = (cost: number) => 100 - cost / top * 100
  const line = months.map(({ cost }, i) => cost === null ? '' : `${months[i - 1]?.cost == null ? 'M' : 'L'}${x(i)} ${y(cost)}`).join('')
  return (
    <div className="cb-chart cb-results-course" style={{ '--axis': `${axisWidth(ticks)}px` }}>
      <Grid ticks={ticks} />
      <div className="cb-plane"><svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><path className="line" d={line} style={{ '--c': 'var(--accent)' }} /></svg></div>
      <div ref={row} className="cb-columns" role="group" aria-label={label} onKeyDown={event => walkMarks(event)}>
        {months.map((month, i) => {
          const said = month.cost === null ? month.count ? t('next.sess.unpriced') : '' : amounts[i]!, count = pulled('count.merged', month.count)
          return (
            <span
              key={month.month} data-mark role="img" tabIndex={i ? -1 : 0} className="cb-column" aria-current={month.month === months.at(-1)!.month ? 'date' : undefined}
              aria-label={[monthName(month.month), said, count].filter(Boolean).join(', ')} style={{ '--t': (month.cost ?? 0) / top }}
              {...tipOn(() => ({ name: monthName(month.month), amount: said || undefined, note: sentences([count, month.cost !== null && month.priceless > 0 && counted('merged.priceless', month.priceless)]) }))}
            >
              {month.cost !== null && <s />}
              {month.cost !== null && fits(amounts, 4) && <em aria-hidden="true" className={under[i] ? 'under' : undefined}>{amounts[i]}</em>}
              <span>{(months.length - 1 - i) % step ? '' : <>{names[i]}<small>{whole(month.count)}</small></>}</span>
            </span>
          )
        })}
      </div>
    </div>
  )
}

// --- plans ---

const NAMES = 3

/** `why` says what stands in the way when nothing can be compared. */
export function PlansCard({ months, did, worth, why, filtered, now, go }: { months: ResultsJson['months']; did: Did | null; worth: Worth[]; why: string; filtered: boolean; now: number; go: Go }) {
  const work = months ? workOf(months, did && toolsOf(did, worth), now, did) : []
  const open = <button type="button" className="cb-link" onClick={() => go('plans')}>{t('next.results.plans.open')}</button>
  const month = monthName(monthOf(now)), latest = work.at(-1)
  if (!did && !latest) return <Card title={t(months ? 'next.results.plans.nothing' : 'next.over.old.title')} hint={months ? why : t('next.over.old.hint')} action={open} />
  const names = (missing: Worth['missing']) => { const all = worth.filter(row => row.missing === missing).map(row => row.name); return all.length ? inRow(all) : undefined }
  const bare = names('price'), idle = names('work'), shared = names('shared')
  const who = did && did.rows.length === 1 ? [did.rows[0]!.name, ...did.rows[0]!.also ?? []] : []
  const title = did
    ? t(`next.results.plans.${did.says}.${who.length ? 'one' : did.rows.length < did.of ? 'some' : 'all'}`, { name: inRow(who), count: whole(did.rows.length), all: whole(did.of), amount: costText(toUsd(Math.abs(did.work - did.price)), did.guess) })
    : latest!.cost > 0 ? t('next.results.plans.work', { amount: workedText(latest!), month }) : t('next.results.plans.months')
  const hint = did ? t(did.renewed ? 'next.results.plans.renewed' : 'next.results.plans.sofar', { work: costText(toUsd(did.work), did.guess), price: shownText(did.price), month }) : why
  const { won } = wonOf(did?.rows ?? [])
  const foot = sentences([
    !!did && did.rows.length > 1 && won > 0 && won < did.rows.length && t(won === 1 ? 'next.plans.worth.some.one' : 'next.plans.worth.some.other', { count: won, all: did.rows.length }),
    !!did && work.length > 1 && t('next.results.plans.past'),
    !!did && work.length > 1 && did.rows.length <= NAMES && t('next.results.plans.tools', { names: inRow(did.rows.flatMap(row => [row.name, ...row.also ?? []])) }),
    bare && t('next.results.plans.bare', { names: bare }), idle && t('next.plans.worth.idle', { names: idle }), shared && t('next.plans.worth.shared', { names: shared }),
    filtered && t('next.results.plans.filtered'),
  ])
  return (
    <Card className="fill" title={title} hint={hint} action={open}>
      {work.length > 1 ? <Work work={work} price={did && !did.renewed ? toUsd(did.price) : null} /> : did && <Pair did={did} />}
      {foot && <p className="cb-hint cb-foot">{foot}</p>}
    </Card>
  )
}

const workedText = ({ cost, estimated }: Worked) => costText(cost, isEstimatedCost(cost, estimated))

/** The price stands on this month alone: nobody here knows what was paid before. */
function Work({ work, price }: { work: Worked[]; price: number | null }) {
  const ticks = moneyTicks(Math.max(price ?? 0, ...work.map(({ cost }) => cost))), top = ticks.at(-1)!.at || 1
  const over = price !== null && price > work.at(-1)!.cost && (price - work.at(-1)!.cost) / top < 0.12
  const columns = work.map((month, i) => {
    const now = i === work.length - 1, name = monthName(month.month), amount = workedText(month), paid = now && price !== null ? formatMoney(price) : null
    return {
      key: month.month, values: [month.cost], sum: month.cost, amount: now && over ? '' : amount, tick: monthName(month.month, 'short'), now,
      label: [name, amount, paid && `${t('next.plans.legend.price')} ${paid}`].filter(Boolean).join(', '),
      tip: () => ({ name, amount, ...(paid ? { lines: [{ name: t('next.plans.legend.price'), amount: paid, color: 'var(--series-4)' }] } : {}) }),
    }
  })
  return (
    <>
      <div className="cb-results-work" style={{ '--n': work.length, '--axis': `${axisWidth(ticks)}px`, '--at': (price ?? 0) / top }}>
        <Columns label={t('next.results.plans.months')} columns={columns} colors={[{ color: 'var(--accent)' }]} ticks={ticks} average={null} from="end" />
        {price !== null && <i aria-hidden="true" />}
      </div>
      <ul className="cb-legend"><li><i className="cb-dot" style={{ '--c': 'var(--accent)' }} />{t('next.plans.legend.work')}</li>{price !== null && <li><i className="cb-stroke" style={{ '--c': 'var(--series-4)' }} />{t('next.plans.legend.price')}</li>}</ul>
    </>
  )
}

/** Without earlier months: the work beside the price. */
function Pair({ did }: { did: Did }) {
  const top = Math.max(did.work, did.price)
  const rows = [{ name: t('next.plans.legend.work'), amount: did.work, text: costText(toUsd(did.work), did.guess), color: 'var(--accent)' }, { name: t('next.plans.legend.price'), amount: did.price, text: shownText(did.price), color: 'var(--series-4)' }]
  return (
    <dl className="cb-results-pair">
      {rows.map(row => <div key={row.name}><dt>{row.name}</dt><dd>{row.text}</dd><dd aria-hidden="true"><i style={{ '--v': `${row.amount / top * 100}%`, '--c': row.color }} /></dd></div>)}
    </dl>
  )
}
