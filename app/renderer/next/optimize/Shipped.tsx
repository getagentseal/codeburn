import { useContext, useEffect, useState } from 'react'

import type { YieldOnRequest } from '../../hooks/useYieldOnRequest'
import { localeTag, t } from '../../i18n'
import { formatCount, isEstimatedCost, moneyTicks } from '../../lib/format'
import { codeburn } from '../../lib/ipc'
import { localDateKey } from '../../lib/period'
import { reportMemoKey } from '../../lib/reportMemoKey'
import type { DateRange, OverviewBlock, Period, SavedYield, SessionYieldJson, YieldJsonReport } from '../../lib/types'
import { Columns } from '../charts/Columns'
import { tipOn } from '../charts/Tip'
import { rangeText } from '../frame/dates'
import { Segments } from '../frame/Segments'
import { amountText } from '../compare/pair'
import { Card, Ghost } from '../overview/Card'
import { OUTCOME_COLORS } from '../overview/cards'
import { shippedOf } from '../overview/story'
import { dayKey, OUTCOMES, projectOf } from '../sessions/rows'
import { single } from '../sessions/why'
import { asOfText, clockText, costText, dayTick, Guess, longDay, percentText, plainDay, shortDay, useCostText } from '../text'
import type { SessionWays } from './Optimize'
import { firstOf, LOST, outcomeColumns, resultsIn, sureOf, surenessOf, type Result } from './story'

const STEP = 6
const EVIDENCE = { recorded: 'recorded', confirmed: 'confirmed', 'commit-call': 'commitCall', 'edited-files': 'editedFiles', 'time-window': 'timeWindow', family: 'family' } as const

export type Check = {
  report: YieldJsonReport
  at: number
  /** From an earlier run or an earlier day: what it says is not the answer for these days. */
  old: boolean
}

/** The answer of this run of the app, or what an earlier one kept of the same view. */
export function useCheck(outcome: YieldOnRequest, period: Period, provider: string, range: DateRange | null, refreshToken: number): Check | null {
  const [saved, setSaved] = useState<{ view: string; kept: SavedYield | null } | null>(null)
  const live = outcome.report !== null, view = reportMemoKey('yield', period, provider, range)
  useEffect(() => {
    if (live) return
    let gone = false
    void Promise.resolve(codeburn.getSavedYield?.(period, provider, range ?? undefined)).catch(() => null).then(kept => { if (!gone) setSaved({ view, kept: kept ?? null }) })
    return () => { gone = true }
  }, [live, view, refreshToken])
  if (outcome.report) {
    // A check that ran over midnight is about the days up to the one before.
    const day = localDateKey(new Date(outcome.at!)), ended = localDateKey(new Date(outcome.report.period.end))
    return { report: outcome.report, at: outcome.at!, old: day !== localDateKey(new Date()) || (ended < day && ended !== range?.to) }
  }
  return saved?.view === view && saved.kept ? { report: saved.kept.report, at: Date.parse(saved.kept.at), old: true } : null
}

export function Shipped({ outcome, check, block, sessions, lifetime }: { outcome: YieldOnRequest; check: Check | null; block: OverviewBlock | undefined; sessions: SessionWays; lifetime: boolean }) {
  const shipped = check && shippedOf(check.report), money = useCostText()
  const when = check && t('next.sess.at', { day: shortDay(localDateKey(new Date(check.at))), time: clockText(new Date(check.at)) })
  const button = <button type="button" className="cb-button plain" onClick={outcome.running ? outcome.stop : outcome.request}>{t(outcome.running ? 'next.over.result.stop' : check || outcome.error ? 'next.over.result.again' : 'next.over.result.check')}</button>
  const failed = outcome.error && t('next.optimize.ship.failed', { reason: outcome.error.message })
  if (!check || !shipped) {
    const judged = !!check?.report.details.length
    const card = <Card className="cb-optimize-alone" title={t('next.over.result.ask')} hint={<span role="status">{outcome.running ? t('next.over.result.running') : failed || t(judged ? 'next.optimize.ship.costless' : check && !check.old ? 'next.over.result.none' : 'next.over.result.why')}</span>} action={button} />
    return judged ? <div className="cb-halves">{card}<Behind check={check!} when={when!} sessions={sessions} /></div> : card
  }

  const { report, at, old } = check
  const cost = (id: string) => shipped.parts.find(part => part.id === id)?.cost ?? 0
  const lost = cost('notShipped') + cost('reverted')
  const { productive, abandoned, reverted } = report.summary, sure = surenessOf(report)
  const says = lost >= 0.005 ? 'lost' : abandoned.sessions + reverted.sessions > 0 ? 'free' : shipped.known > 0 ? 'all' : 'unknown'
  const covers = rangeText({ from: localDateKey(new Date(report.period.start)), to: localDateKey(new Date(report.period.end)) })
  const buckets = old || !block ? [] : block.buckets.filter(bucket => typeof bucket === 'string')
  const chart = sessions.reading ? null : outcomeColumns(report, buckets, sessions.listed)
  const drawn = buckets.length > 0 && (!chart || chart.columns.some(column => column.some(value => value > 0)))
  const shippedSessions = sessions.reading ? 0 : resultsIn(report, sessions.listed).filter(result => result.outcome === 'committed').length
  return (
    <div className="cb-halves">
      <Card
        title={t(`next.optimize.ship.${says}${old ? '.old' : ''}`, { amount: money(lost) })}
        hint={old ? lifetime ? t('next.optimize.ship.when', { when: when! }) : t('next.optimize.ship.covers', { when: when!, days: covers }) : drawn ? t(`next.optimize.ship.per.${block!.bucket}`) : t('next.optimize.ship.came')}
        action={button}
      >
        {drawn ? chart ? <Outcomes {...chart} buckets={buckets} weeks={block!.bucket === 'week'} /> : <div className="cb-ghost" role="status" aria-label={t('next.over.loading')}><i /><i /><i /><i /></div>
          : <span className="cb-share big" aria-hidden="true">{shipped.parts.map(part => <i key={part.id} className={part.id === 'unclear' ? 'cb-hatch' : undefined} style={{ '--v': `${part.share * 100}%`, '--c': OUTCOME_COLORS[part.id] }} />)}</span>}
        <ul className="cb-legend">
          {shipped.parts.map(part => <li key={part.id}><i className={part.id === 'unclear' ? 'cb-dot cb-hatch' : 'cb-dot'} style={{ '--c': OUTCOME_COLORS[part.id] }} />{t(`next.over.result.${part.id}`)} <span className="cb-sub">{money(part.cost)}, {percentText(part.share)}</span></li>)}
        </ul>
        <dl className="cb-terms cb-optimize-facts">
          {shipped.perCommit !== null && <div><dt>{t('next.optimize.ship.commit')}</dt><dd>{t(single(shipped.commits) ? 'next.optimize.ship.commit.one' : 'next.optimize.ship.commit.other', { amount: money(shipped.perCommit), count: shipped.commits.toLocaleString(localeTag()) })}</dd></div>}
          {shippedSessions > 0 && <div><dt>{t('next.optimize.ship.session')}</dt><dd>{t('next.optimize.ship.average', { amount: money(productive.costUSD / shippedSessions), sessions: formatCount(shippedSessions, 'session') })}</dd></div>}
          {sure.length > 0 && <div><dt>{t('next.optimize.ship.sure')}</dt><dd>{sure.map(({ id, share }) => t(`next.optimize.sure.${id}.share`, { share: percentText(share) })).join(', ')}</dd></div>}
        </dl>
        <p className="cb-hint cb-below" role="status">{outcome.running ? t('next.over.result.running') : failed || (old ? t('next.optimize.ship.since') : asOfText(at))}</p>
      </Card>
      <Behind check={check} when={when!} sessions={sessions} />
    </div>
  )
}

function Outcomes({ columns, earlier, unplaced, buckets, weeks }: { columns: number[][]; earlier: number; unplaced: number; buckets: string[]; weeks: boolean }) {
  const today = localDateKey(new Date()), sums = columns.map(column => column.reduce((sum, value) => sum + value, 0)), money = useCostText()
  return <>
    <Columns
      label={t('next.optimize.ship.came')} from="end" average={null} ticks={moneyTicks(Math.max(...sums))}
      colors={OUTCOMES.map(id => ({ color: OUTCOME_COLORS[id], hatched: id === 'unclear' }))}
      columns={buckets.map((bucket, i) => {
        const name = weeks ? t('next.over.chart.weekOf', { day: plainDay(bucket) }) : longDay(bucket)
        return {
          key: bucket, values: columns[i], sum: sums[i], amount: money(sums[i]), now: bucket === today, label: `${name}, ${money(sums[i])}`,
          tick: bucket === today ? t('next.period.today') : buckets.length <= 8 ? dayTick(bucket) : shortDay(bucket),
          tip: () => ({ name, amount: money(sums[i]), lines: OUTCOMES.map((id, j) => ({ id, value: columns[i][j] })).filter(({ value }) => value > 0).map(({ id, value }) => ({ name: t(`next.over.result.${id}`), amount: money(value), color: OUTCOME_COLORS[id], hatched: id === 'unclear' })), note: i === 0 && earlier >= 0.005 ? t('next.optimize.ship.earlier', { amount: money(earlier) }) : undefined }),
        }
      })}
    />
    {unplaced >= 0.005 && <p className="cb-hint cb-below">{t('next.optimize.ship.unplaced', { amount: money(unplaced) })}</p>}
  </>
}

/** Why a session did not ship, or why there is no telling. */
function reasonOf(detail: SessionYieldJson): string {
  if (detail.reason) return t(`next.sess.reason.${detail.reason}`)
  if (detail.category === 'ambiguous') return t('next.optimize.lost.shared')
  if (detail.state === 'no-commit') return t('next.sess.state.no-commit')
  // A helper judged by its session has no commits of its own.
  if (!detail.commitCount) return detail.state === 'unmerged' ? t('next.sess.state.unmerged') : ''
  const commits = t(single(detail.commitCount) ? 'next.sess.head.commits.one' : 'next.sess.head.commits.other', { count: detail.commitCount.toLocaleString(localeTag()) })
  return detail.state === 'unmerged' ? t('next.optimize.lost.unmerged', { commits }) : detail.category === 'reverted' ? t('next.optimize.lost.reverted', { commits }) : commits
}

function Behind({ check: { report, old }, when, sessions }: { check: Check; when: string; sessions: SessionWays }) {
  const [id, setId] = useState<'all' | typeof LOST[number]>('all'), [shown, setShown] = useState(STEP), whole = useContext(Guess)
  if (sessions.reading) return <Ghost label={t('next.over.loading')} />
  const all = resultsIn(report, sessions.listed).filter(result => result.outcome !== 'committed')
  const list = all.filter(result => id === 'all' || result.outcome === id), rows = firstOf(list, shown), count = list.length
  const guess = ({ row }: Result) => row ? isEstimatedCost(row.cost, row.estimatedCost) : whole, sum = (some: Result[]) => some.reduce((sum, result) => sum + result.cost, 0)
  return (
    <Card
      title={t(`next.optimize.lost.${id}.${!count ? 'none' : single(count) ? 'one' : 'other'}`, { count: count.toLocaleString(localeTag()) })}
      hint={count > 1 ? t(old ? 'next.optimize.lost.sum.old' : 'next.optimize.lost.sum', { amount: costText(sum(list), isEstimatedCost(sum(list), sum(list.filter(guess)))), when }) : old && t('next.optimize.lost.from', { when })}
    >
      {all.length > 0 && <div className="cb-optimize-tabs"><Segments look="small" label={t('next.sess.result.filter')} value={id} onChange={value => { setId(value); setShown(STEP) }} options={(['all', ...LOST] as const).map(value => ({ value, label: t(value === 'all' ? 'next.optimize.lost.any' : `next.over.result.${value}`) }))} /></div>}
      <div className="cb-list" style={{ '--cols': 'minmax(0, 1fr) max-content' }}>
        {rows.map(result => {
          const { key, detail, row, outcome, cost } = result, day = row && dayKey(row.startedAt), Row = row ? 'button' : 'div', reason = reasonOf(detail)
          return (
            <Row
              key={key} className="cb-row" {...(row ? { type: 'button' as const, onClick: () => sessions.open(row) } : {})}
              {...(detail.evidence ? tipOn(() => ({ name: t(`next.optimize.sure.${sureOf(detail.evidence!)}`), note: t(`spend.optimize.yield.evidence.${EVIDENCE[detail.evidence!]}`) })) : {})}
            >
              <span>
                <b className="cb-cut">{row ? sessions.nameOf(row) : sessions.unnamed}</b>
                {reason && <small>{reason}</small>}
                <small className="cb-cut">{row ? [projectOf(row), day && shortDay(day)].filter(Boolean).join(', ') : `${detail.project}/${detail.sessionId}`}</small>
              </span>
              <span className="r"><b>{amountText(cost, guess(result))}</b><small>{t(`next.over.result.${outcome}`)}</small></span>
            </Row>
          )
        })}
      </div>
      {count > rows.length && <p className="cb-hint cb-optimize-rest"><button type="button" className="cb-link" onClick={() => setShown(shown + 5 * STEP)}>{t('next.optimize.more', { count: Math.min(5 * STEP, count - rows.length).toLocaleString(localeTag()) })}</button></p>}
    </Card>
  )
}
