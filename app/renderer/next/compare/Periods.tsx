import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import { cliErrorDisplay, CliErrorPanel } from '../../components/CliErrorPanel'
import { polledMemoSavedAt, usePolled } from '../../hooks/usePolled'
import { localeTag, t } from '../../i18n'
import { formatCompact, formatCount, formatMoney, isEstimatedCost, moneyTicks, sessionCacheHitPercent, shortenProjectPath } from '../../lib/format'
import { branchFilters, categoryFilters, modelFilters, projectFilters, providerFilters, sessionFilters, type InvestigationFilters } from '../../lib/investigation'
import { codeburn } from '../../lib/ipc'
import { localDateKey } from '../../lib/period'
import { reportMemoKey } from '../../lib/reportMemoKey'
import type { DailyHistoryEntry, DateRange, PeriodContribution, PeriodDiffReport, PeriodDimension, PeriodSessionDiff, PeriodTotalsRow } from '../../lib/types'
import { defaultSevenRanges, periodCompareMemoKey } from '../../sections/PeriodCompare'
import { sessionRowKey } from '../../sections/Sessions'
import { tipOn } from '../charts/Tip'
import { FigureList, type Figure } from '../Figures'
import { DateMenu } from '../frame/DateMenu'
import { dayOf, rangeText, shiftDays } from '../frame/dates'
import { Popover } from '../frame/Popover'
import { Segments } from '../frame/Segments'
import { Icon } from '../icons'
import { tokenKinds } from '../kinds'
import { kindOfWork } from '../names'
import { Card, Ghost, Page } from '../overview/Card'
import { longDay, percentText, plainDay, shortDay, weekdayName } from '../text'
import { Courses, Stairs, type Stair } from './charts'
import type { CompareProps } from './Compare'
import { amountText, sessionName, sum, unbroken } from './pair'
import { againstOf, basisOf, courseOf, daysIn, holds, justBefore, keepChoice, LENSES, mainReason, monthEarlier, moversOf, placeNames, readChoice, runningTotal, stepsOf, type Basis, type Choice, type Half, type Mover, type Step, type View } from './days'
import { Stale } from '../notices/Trouble'
import { useKept } from '../place'

const whole = (n: number) => n.toLocaleString(localeTag())
const few = (n: number) => n.toLocaleString(localeTag(), { maximumFractionDigits: n < 10 ? 1 : 0 })
/** "9 Dec to 15 Dec", or the one day. */
const spanText = (range: DateRange) => range.from === range.to ? shortDay(range.from) : rangeText(range)
const sign = (by: number) => by < 0 ? '−' : '+'

const alike = (now: number, before: number) => Math.abs(now / before - 1) < 0.01

/** "+25%", or nothing where there is nothing to hold it against. */
function percentChange(now: number, before: number): string {
  if (before <= 0) return ''
  const by = now / before - 1
  if (alike(now, before)) return t(now === before ? 'next.compare.same' : 'next.compare.about')
  return by >= 9.995 ? t('next.compare.times', { count: whole(Math.round(now / before)) }) : `${sign(by)}${percentText(Math.abs(by))}`
}

export function PeriodsView({ tabs, provider, account, refreshToken, ready, daily, toolName, onInspect, covers, filtered }: Omit<CompareProps, 'view'> & { tabs: ReactNode }) {
  const [choice, setChoice] = useKept('periods', readChoice)
  const { before, now } = choice
  useEffect(() => { keepChoice(choice) }, [choice])
  const memoKey = periodCompareMemoKey(provider, { rangeA: before, rangeB: now }) + (account ?? '')
  const report = usePolled<PeriodDiffReport>(
    () => codeburn.getPeriodCompare(before, now, provider, false, account),
    [before.from, before.to, now.from, now.to, provider, account, refreshToken],
    { enabled: ready, memoKey },
  )
  const { data, error } = report
  const bar = <div className="cb-compare-bar">{tabs}<Days choice={choice} daily={daily} onChange={setChoice} /></div>

  if (!data) return (
    <Page>
      <header>{bar}</header>
      {error ? <CliErrorPanel error={error} subject={t('compare.periodCompare.subject')} /> : <><Ghost label={t('next.over.loading')} /><Ghost wide="three" label={t('next.over.loading')} /><Ghost wide="three" label={t('next.over.loading')} /></>}
    </Page>
  )
  const basis = basisOf(data, localDateKey(new Date(report.lastSuccessAt ?? polledMemoSavedAt(memoKey) ?? Date.now()))), used = data.totals.A.calls + data.totals.B.calls > 0 || data.totals.A.cost + data.totals.B.cost > 0
  const failed = error && <Stale error={error} />
  if (!used) return (
    <Page>
      <header>{bar}<p className="cb-lead">{t(filtered ? 'next.compare.neither.filtered' : 'next.compare.neither')}</p>{covers}<Notes basis={basis} firstDay={data.firstDay} />{failed}</header>
    </Page>
  )
  return (
    <Page>
      <header>{bar}<Figures report={data} basis={basis} />{covers}<Notes basis={basis} firstDay={data.firstDay} />{failed}</header>
      <Reasons report={data} basis={basis} />
      <div className="cb-halves">
        {data.daily.A.length + data.daily.B.length > 2 && <DayByDay report={data} basis={basis} />}
        <Numbers report={data} basis={basis} />
      </div>
      <Movers key={`${before.from}${before.to}${now.from}${now.to}${provider}${account ?? ''}`} report={data} basis={basis} choice={choice} onChoice={setChoice} provider={provider} account={account} refreshToken={refreshToken} toolName={toolName} onInspect={onInspect} />
      <Includes report={data} basis={basis} />
    </Page>
  )
}

// --- which days ---

function Days({ choice, daily, onChange }: { choice: Choice; daily: DailyHistoryEntry[]; onChange: (choice: Choice) => void }) {
  const { before, now } = choice, against = againstOf(before, now)
  const set = (next: Partial<Choice>) => onChange({ ...choice, last7: false, ...next })
  const beside = (range: DateRange) => against === 'month' ? monthEarlier(range) : against === 'before' ? justBefore(range) : before
  return <>
    <div className="cb-compare-pick">
      <DayButton label={t('next.compare.now')} look="cb-is" value={now} daily={daily} onSelect={range => set({ now: range, before: beside(range) })} onLast7={() => { const { rangeA, rangeB } = defaultSevenRanges(); onChange({ ...choice, last7: true, before: rangeA, now: rangeB }) }} />
      <span className="cb-sub">{t('next.compare.against')}</span>
      <DayButton label={t('next.compare.before')} look="cb-was" value={before} daily={daily} onSelect={range => set({ before: range })} />
      <button type="button" className="cb-square" aria-label={t('next.compare.swapDays')} title={t('next.compare.swapDays')} onClick={() => set({ now: before, before: now })}><Icon name="swap" /></button>
    </div>
    <Segments
      look="small" label={t('next.compare.against.which')} value={against} onChange={which => set({ before: which === 'month' ? monthEarlier(now) : justBefore(now) })}
      options={[{ value: 'before', label: t('next.compare.against.before') }, { value: 'month', label: t('next.compare.against.month') }]}
    />
  </>
}

function DayButton({ label, look, value, daily, onSelect, onLast7 }: { label: string; look: 'cb-is' | 'cb-was'; value: DateRange; daily: DailyHistoryEntry[]; onSelect: (range: DateRange) => void; /** The days this page starts with, which move on with the date. */ onLast7?: () => void }) {
  const [open, setOpen] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  return <>
    <button ref={button} type="button" className="cb-button plain" aria-haspopup="dialog" aria-expanded={open} aria-label={`${label}: ${spanText(value)}`} onClick={() => setOpen(!open)}><i className={look} aria-hidden="true" />{spanText(value)}</button>
    {open && <Popover anchor={button} label={label} onClose={() => setOpen(false)}><DateMenu value={value} daily={daily} onSelect={range => { setOpen(false); onSelect(range) }} />{onLast7 && <div className="cb-quick"><button type="button" className="cb-link" onClick={() => { setOpen(false); onLast7() }}>{t('next.compare.last7')}</button></div>}</Popover>}
  </>
}

// --- what has to be said before anything is compared ---

function Notes({ basis, firstDay }: { basis: Basis; firstDay: string | undefined }) {
  const { before, now, overlap, unsure } = basis, both = [before, now]
  const part = both.find(({ known, range }) => known > 0 && known < daysIn(range)), gone = sum(both, half => half.gone)
  const notes = [
    unsure === 'unknown' && firstDay && t('next.compare.note.unknown', { day: plainDay(firstDay), days: both.filter(({ known }) => known === 0).map(({ range }) => spanText(range)).join(', ') }),
    part && firstDay && t('next.compare.note.part', { day: plainDay(firstDay), days: spanText(part.range), count: part.known }),
    both.some(({ running }) => running) && (basis.today === localDateKey(new Date()) ? t('next.compare.note.running') : t('next.compare.note.wasRunning', { day: plainDay(basis.today) })),
    before.known !== now.known && before.known > 0 && now.known > 0 && t('next.compare.note.length', { now: formatDays(now.known), before: formatDays(before.known) }),
    overlap && t(overlap.from === overlap.to ? 'next.compare.note.sharedDay' : 'next.compare.note.shared', { days: overlap.from === overlap.to ? plainDay(overlap.from) : rangeText(overlap) }),
    unsure === 'gone' && t('next.compare.note.gone', { amount: formatMoney(gone) }),
    unsure === 'unpriced' && t('next.compare.note.unpriced'),
  ].filter(Boolean)
  return notes.length > 0 && <p className="cb-hint cb-compare-notes">{notes.join(' ')}</p>
}

const formatDays = (count: number) => t(count === 1 ? 'next.compare.day' : 'next.compare.days', { count: whole(count) })

// --- the figures ---

const guess = (row: PeriodTotalsRow) => isEstimatedCost(row.cost, row.estimatedCostUSD)

function Figures({ report, basis }: { report: PeriodDiffReport; basis: Basis }) {
  const { before, now, even, unsure } = basis, { A, B } = report.totals
  const costs = { now: amountText(B.cost, guess(B)), before: amountText(A.cost, guess(A)) }
  /** Against the other period, or only what it had where no fair difference can be named. */
  const from = (is: number, was: number, text: (n: number) => string, was2 = text(was)) => {
    const change = unsure || alike(is, was) ? '' : percentChange(is, was)
    return change ? t('next.compare.from', { change, before: was2 }) : unsure === 'unknown' ? '' : t('next.compare.other', { before: was2 })
  }
  const cost = () => {
    if (even) return from(B.cost, A.cost, formatMoney, costs.before)
    if (now.perDay === null || before.perDay === null) return now.running ? t('next.compare.soFar') : ''
    const each = (amount: number, half: PeriodTotalsRow) => amountText(amount, guess(half))
    return t('next.compare.perDay', { amount: each(now.perDay, B), change: from(now.perDay, before.perDay, formatMoney, each(before.perDay, A)) })
  }
  // How many today will have in the end, nobody knows.
  const count = (is: number, was: number) => before.known === now.known && !before.running && !now.running ? from(is, was, whole)
    : before.running || now.running || !before.known || !now.known ? (unsure === 'unknown' ? '' : t('next.compare.other', { before: whole(was) }))
      : t('next.compare.perDay', { amount: few(is / now.known), change: from(is / now.known, was / before.known, few) })
  const per = { was: report.normalized.per100Calls.a, is: report.normalized.per100Calls.b }
  const rows = report.projects.filter(row => row.key), daily = before.known !== now.known, movers = moversOf(rows, daily ? 'perDay' : 'raw', basis).filter(({ by }) => Math.abs(by) >= 0.005 && holds(basis, by))
  const names = placeNames(rows.map(row => row.key), shortenProjectPath)
  const up = movers.find(({ by }) => by > 0 === (daily ? now.cost / now.known >= before.cost / before.known : B.cost >= A.cost)) ?? movers[0]
  const figures: Figure[] = [
    { name: t('next.over.figures.cost'), value: B.cost <= 0 && B.calls > 0 && !B.savingsUSD ? t('next.sess.unpriced') : costs.now, note: cost(), ...(guess(B) ? { more: t('next.over.figures.cost.estimated', { amount: formatMoney(B.estimatedCostUSD) }) } : {}) },
    { name: t('next.over.figures.sessions'), value: whole(now.sessions), note: count(now.sessions, before.sessions) },
    { name: t('next.over.figures.calls'), value: whole(B.calls), note: count(B.calls, A.calls) },
    { name: t('next.compare.per100'), value: per.is === null ? t('next.compare.none') : amountText(per.is, guess(B)), note: per.is === null || per.was === null ? '' : from(per.is, per.was, formatMoney, amountText(per.was, guess(A))) },
    ...(up && rows.length > 1 ? [{ name: t(`next.over.figures.${up.by > 0 ? 'up' : 'down'}.project`), value: names.get(up.key)!, named: true as const, note: t(daily ? 'next.compare.fromPerDay' : 'next.compare.from', { change: moneyChange(up.by, estimated(up.row)), before: amountText(up.was ?? 0, estimated(up.row, 'A')) }) }] : []),
  ]
  return <FigureList figures={figures} />
}

const moneyChange = (by: number, guess: boolean) => Math.abs(by) < 0.005 ? formatMoney(0) : `${sign(by)}${amountText(Math.abs(by), guess)}`
/** Whether what a name cost holds estimates, in one period or in either. */
const estimated = (row: PeriodContribution, ...sides: Array<'A' | 'B'>) => (sides.length ? sides : ['A', 'B'] as const).some(side => isEstimatedCost(row[`cost${side}`], row[`estimated${side}`]))

// --- what made the difference ---

function Reasons({ report, basis }: { report: PeriodDiffReport; basis: Basis }) {
  const parts = stepsOf(basis)
  if (!parts || basis.unsure === 'unknown') return null
  const { A, B } = report.totals, some = guess(A) || guess(B), main = mainReason(parts), sure = holds(basis, parts.is - parts.was), daily = basis.before.known !== basis.now.known
  const way = (step: Step) => step.by < 0 ? 'less' as const : 'more' as const
  const text = (step: Step, amount: number) => step.reason === 'price' ? amountText(amount * 100, some) : few(amount)
  const about = (step: Step) => {
    const from = text(step, step.from), to = text(step, step.to), kind = `next.compare.step.${step.reason}${step.reason === 'sessions' && daily ? '.daily' : ''}`
    return from === to ? t(`${kind}.both`, { to }) : t(`${kind}.is`, { from, to })
  }
  let at = parts.was
  const stairs: Stair[] = [
    { key: 'was', from: 0, to: parts.was, amount: amountText(parts.was, guess(A)), name: spanText(basis.before.range), sub: daily ? t('next.compare.aDay') : '', look: 'was', tip: () => ({ name: spanText(basis.before.range), amount: amountText(parts.was, guess(A)) }) },
    ...parts.steps.map((step): Stair => {
      const from = at
      at += step.by
      const name = Math.abs(step.by) < 0.005 ? t(`next.compare.step.${step.reason}.same`) : t(`next.compare.step.${step.reason}.${way(step)}`)
      return { key: step.reason, from, to: at, amount: moneyChange(step.by, some), name, sub: about(step), look: step.by < 0 ? 'down' : 'up', tip: () => ({ name, amount: moneyChange(step.by, some), note: about(step) }) }
    }),
    { key: 'is', from: 0, to: parts.is, amount: amountText(parts.is, guess(B)), name: spanText(basis.now.range), sub: basis.now.running ? t('next.compare.soFar') : daily ? t('next.compare.aDay') : '', look: 'is', tip: () => ({ name: spanText(basis.now.range), amount: amountText(parts.is, guess(B)) }) },
  ]
  return (
    <Card title={!sure ? t('next.compare.steps') : main ? t(`next.compare.steps.${main.reason}.${way(main)}`) : t('next.compare.steps.same')} hint={t(daily ? 'next.compare.steps.hint.daily' : 'next.compare.steps.hint')}>
      <Stairs label={t('next.compare.steps')} stairs={stairs} />
    </Card>
  )
}

// --- day by day ---

const Both = ({ basis }: { basis: Basis }) => <ul className="cb-legend cb-compare-legend below"><li><i className="cb-is" />{spanText(basis.now.range)}</li><li><i className="cb-was" />{spanText(basis.before.range)}</li></ul>

const WAS = 'var(--series-4)', IS = 'var(--accent)'

function DayByDay({ report, basis }: { report: PeriodDiffReport; basis: Basis }) {
  const [look, setLook] = useKept<'total' | 'days'>('look', 'total')
  const { before, now } = basis, { A, B } = report.daily
  // How much of one day is estimated is not known, only how much of its period.
  const some = { A: guess(report.totals.A), B: guess(report.totals.B) }
  const totals = { was: runningTotal(A, report.firstDay, basis.today), is: runningTotal(B, report.firstDay, basis.today) }
  const own = (days: typeof A, running: Array<number | null>) => days.map((day, i) => running[i] === null ? null : day.cost)
  const values = look === 'total' ? totals : { was: own(A, totals.was), is: own(B, totals.is) }
  const days = Math.max(A.length, B.length), most = Math.max(0, ...values.was.map(value => value ?? 0), ...values.is.map(value => value ?? 0))
  // Weekdays only help when both began on the same one.
  const weekday = days <= 8 && dayOf(before.range.from).getDay() === dayOf(now.range.from).getDay()
  const over = (days: typeof A, running: Array<number | null>, half: Half) => half.running ? running.map((total, i) => days[i]!.date === basis.today ? null : total) : running
  const course = basis.unsure ? null : courseOf(over(A, totals.was, before), over(B, totals.is, now))
  const costliest = [...A, ...B].reduce((top, day) => day.cost > top.cost ? day : top)
  const title = look === 'days' ? (costliest.cost > 0 ? t('next.over.chart.cost.day', { day: longDay(costliest.date), amount: amountText(costliest.cost, some[A.includes(costliest) ? 'A' : 'B']) }) : t('next.compare.course.days'))
    : !course ? t('next.compare.course') : course.since === undefined ? t(`next.compare.course.${course.kind}`) : t(`next.compare.course.${course.kind}.since`, { day: longDay(B[course.since]!.date) })
  const line = (days: typeof A, amounts: Array<number | null>, i: number, color: string) => days[i] ? [{ name: longDay(days[i]!.date), amount: amounts[i] === null || amounts[i] === undefined ? t('next.over.unknown') : amountText(amounts[i]!, some[days === A ? 'A' : 'B']), color }] : []
  return (
    <Card
      className="fill" title={title} hint={t(look === 'total' ? 'next.compare.course.total.hint' : 'next.compare.course.days.hint')}
      action={<Segments look="small" label={t('next.compare.course.show')} options={[{ value: 'total', label: t('next.compare.course.total') }, { value: 'days', label: t('next.compare.course.each') }]} value={look} onChange={setLook} />}
    >
      <Courses
        label={title} ticks={moneyTicks(most)} names={Array.from({ length: days }, (_, i) => weekday ? weekdayName(shiftDays(now.range.from, i), 'short') : String(i + 1))}
        courses={[{ key: 'was', color: WAS, values: values.was }, { key: 'is', color: IS, values: values.is }]}
        tip={i => {
          const lines = [...line(B, values.is, i, IS), ...line(A, values.was, i, WAS)], name = t('next.compare.course.day', { count: i + 1 })
          return { name, lines, label: [name, ...lines.map(({ name: day, amount }) => `${day} ${amount}`)].join(', '), ...(B[i] && now.running && B[i]!.date === now.range.to ? { note: t('next.compare.soFar') } : {}) }
        }}
      />
      <Both basis={basis} />
    </Card>
  )
}

// --- the numbers ---

/** The days on two lines, each with one whole date. */
function Head({ look, range }: { look: 'cb-is' | 'cb-was'; range: DateRange }) {
  const text = spanText(range), last = shortDay(range.to), split = text.endsWith(last) ? text.length - last.length : text.length
  return <span className="cb-compare-head"><i className={look} /><span><span>{text.slice(0, split)}</span><span>{text.slice(split)}</span></span></span>
}

type Row = { key: string; name: string; was: string; is: string; change: string }

function Changes({ rows, basis }: { rows: Row[]; basis: Basis }) {
  return (
    <table className="cb-table cb-compare-numbers" aria-label={t('next.compare.numbers')}>
      <thead><tr><th scope="col">{t('next.compare.all.what')}</th><th scope="col" className="r"><Head look="cb-was" range={basis.before.range} /></th><th scope="col" className="r"><Head look="cb-is" range={basis.now.range} /></th><th scope="col" className="r">{t('next.over.moves.change')}</th></tr></thead>
      <tbody>{rows.map(row => <tr key={row.key}><td>{row.name}</td><td className="r cb-sub">{row.was}</td><td className="r"><b>{row.is}</b></td><td className="r cb-sub">{row.change}</td></tr>)}</tbody>
    </table>
  )
}

const tokensOf = (row: PeriodTotalsRow) => row.inputTokens + row.outputTokens + row.cacheReadTokens + row.cacheWriteTokens
const cachedOf = (row: PeriodTotalsRow) => { const percent = sessionCacheHitPercent(row.inputTokens, row.cacheReadTokens, row.cacheWriteTokens); return percent === null ? null : percent / 100 }

/** A total is only held against another one over as many whole days. */
function rowOf(basis: Basis, key: string, name: string, was: number, is: number, text: (n: number, half: 'A' | 'B') => string): Row {
  return { key, name, was: basis.before.known ? text(was, 'A') : t('next.over.unknown'), is: basis.now.known ? text(is, 'B') : t('next.over.unknown'), change: basis.even && !basis.unsure ? percentChange(is, was) : '' }
}

function Numbers({ report, basis }: { report: PeriodDiffReport; basis: Basis }) {
  const { A, B } = report.totals, { per100Calls } = report.normalized
  const money = (cost: number, side: 'A' | 'B') => amountText(cost, guess(report.totals[side]))
  const rate = (key: string, name: string, was: number | null, is: number | null): Row => ({
    key, name, was: !basis.before.known ? t('next.over.unknown') : was === null ? t('next.compare.none') : money(was, 'A'), is: !basis.now.known ? t('next.over.unknown') : is === null ? t('next.compare.none') : money(is, 'B'),
    change: was === null || is === null || basis.unsure ? '' : percentChange(is, was),
  })
  const cached = { was: cachedOf(A), is: cachedOf(B) }, points = cached.was === null || cached.is === null ? null : Math.round(cached.is * 100) - Math.round(cached.was * 100)
  const share = (part: number | null, half: Half, row: PeriodTotalsRow) => part !== null && half.known > 0 ? percentText(part) : t(half.known > 0 && !row.inputTokens ? 'next.compare.none' : 'next.over.unknown')
  // A period of today alone has no whole day yet.
  const days = [basis.before, basis.now].every(half => half.known === 0 || half.perDay !== null)
  const rows: Row[] = [
    rowOf(basis, 'cost', t('next.over.figures.cost'), A.cost, B.cost, money),
    ...(days ? [rate('day', t('next.compare.perDay.name'), basis.before.perDay, basis.now.perDay)] : []),
    rowOf(basis, 'sessions', t('next.over.figures.sessions'), basis.before.sessions, basis.now.sessions, whole),
    rowOf(basis, 'calls', t('next.over.figures.calls'), A.calls, B.calls, whole),
    rate('per100', t('next.compare.per100'), per100Calls.a, per100Calls.b),
    rowOf(basis, 'tokens', t('next.over.tokens'), tokensOf(A), tokensOf(B), formatCompact),
    { key: 'cached', name: t('next.over.figures.cached'), was: share(cached.was, basis.before, A), is: share(cached.is, basis.now, B), change: points === null || basis.unsure ? '' : points === 0 ? t('next.compare.about') : t(Math.abs(points) === 1 ? 'next.compare.point' : 'next.compare.points', { change: `${sign(points)}${Math.abs(points)}` }) },
  ]
  return <Card title={t('next.compare.numbers')} hint={basis.even || basis.unsure === 'unknown' ? undefined : t('next.compare.numbers.uneven')}><Changes rows={rows} basis={basis} /></Card>
}

// --- who is behind it ---

const SHOWN = 6

const rowsFor = (report: PeriodDiffReport, by: PeriodDimension): PeriodContribution[] | undefined => ({ project: report.projects, model: report.models, tool: report.tools, branch: report.branches, work: report.work })[by]

/** What its row stands for, as the session list filters it. */
function filtersFor(by: PeriodDimension, row: PeriodContribution): InvestigationFilters {
  if (by === 'project') return projectFilters(row.key)
  if (by === 'model') return modelFilters([row.key])
  if (by === 'tool') return providerFilters(row.key)
  if (by === 'work') return categoryFilters(row.key)
  return branchFilters(row.project ?? '', row.name ?? '')
}

function Movers({ report, basis, choice, onChoice, provider, account, refreshToken, toolName, onInspect }: { report: PeriodDiffReport; basis: Basis; choice: Choice; onChoice: (choice: Choice) => void; provider: string; account: string | null; refreshToken: number; toolName: (id: string) => string; onInspect: CompareProps['onInspect'] }) {
  const [picked, setPicked] = useKept<{ by: PeriodDimension; key: string } | null>('mover', null)
  const [all, setAll] = useKept('movers.all', false)
  // A tool that is the only one says nothing, and an older command line tool doesn't send every split.
  const lenses = LENSES.filter(({ by }) => (rowsFor(report, by)?.length ?? 0) > 0 && !(by === 'tool' && provider !== 'all'))
  const { by, lens } = lenses.find(entry => entry.lens === choice.lens) ?? lenses[0] ?? LENSES[0]!
  // With nothing to hold it against, it is only what each cost.
  const alone = basis.unsure === 'unknown', uneven = !alone && basis.before.known !== basis.now.known
  const view: View = uneven && choice.view === 'raw' ? 'perDay' : choice.view
  const rows = rowsFor(report, by) ?? [], movers = moversOf(rows, view, basis)
  const places = useMemo(() => placeNames([...new Set([...report.projects.map(row => row.key), ...(report.branches ?? []).flatMap(row => row.project ? [row.project] : [])])], shortenProjectPath), [report])
  const nameOf = (row: PeriodContribution) => !row.key ? t('next.over.unknown') : by === 'project' ? places.get(row.key) ?? row.key : by === 'tool' ? toolName(row.key) : by === 'work' ? kindOfWork(row.name ?? row.key) : row.name ?? row.key
  const named = movers.filter(({ key }) => key), unknown = movers.find(({ key }) => !key)
  const cut = !all && named.length > SHOWN + 1
  const shown = cut ? named.slice(0, SHOWN) : named, others = cut ? named.slice(SHOWN) : []
  const chosen = (picked?.by === by ? named.find(({ key }) => key === picked.key) : undefined) ?? named[0]
  const most = Math.max(...movers.flatMap(({ was, is }) => [was ?? 0, is ?? 0]), 1e-9), at = (amount: number | null) => `${(amount ?? 0) / most * 100}%`
  const total = sum(rows, row => row.costA + row.costB), sure = (!unknown || unknown.row.costA + unknown.row.costB < 0.1 * total)
  const lead = named[0], title = alone ? t('next.compare.movers.only') : sure && lead && Math.abs(lead.by) >= 0.005 && (view === 'per100Calls' ? !basis.unsure : holds(basis, lead.by)) ? t(`next.compare.movers.${view}.${lead.by > 0 ? 'up' : 'down'}`, { name: unbroken(nameOf(lead.row)), amount: amountText(Math.abs(lead.by), estimated(lead.row)) }) : t('next.over.moves.title')
  const together = (side: 'was' | 'is', half: Half) => view === 'per100Calls' || half.known === 0 ? null : sum(others, mover => mover[side] ?? 0)
  const rest = { was: together('was', basis.before), is: together('is', basis.now) }
  const change = ({ was, is, by: moved }: Pick<Mover, 'was' | 'is' | 'by'>, guess: boolean) => alone ? (was ?? is) === null ? '' : amountText((was ?? is)!, guess) : was === null || is === null ? '' : moneyChange(moved, guess)
  const picture = ({ was, is }: { was: number | null; is: number | null }, look?: string) => (
    <span className="pic"><span className={['cb-joint', (is ?? 0) < (was ?? 0) && 'down', look].filter(Boolean).join(' ')}>
      {was !== null && is !== null && <i className={look ? 'way cb-hatch' : 'way'} style={{ '--x': at(Math.min(was, is)), '--w': `${Math.abs(is - was) / most * 100}%` }} />}
      {was !== null && <i className="was" style={{ '--x': at(was) }} />}
      {is !== null && <i className="is" style={{ '--x': at(is) }} />}
    </span></span>
  )
  const line = (mover: Mover) => {
    const { key, row, was, is } = mover, name = nameOf(row), place = by === 'branch' && row.project ? places.get(row.project) : undefined
    const Row = key ? 'button' : 'div'
    const amounts = [[basis.before, was, 'A', WAS], [basis.now, is, 'B', IS]] as const
    return (
      <Row
        key={key} className="cb-row" {...(key ? { type: 'button' as const, 'aria-pressed': chosen?.key === key, onClick: () => setPicked({ by, key }) } : {})}
        {...tipOn(() => ({ name, amount: change(mover, estimated(row)), lines: amounts.map(([half, amount, side, color]) => ({ name: spanText(half.range), amount: amount === null ? t('next.compare.none') : amountText(amount, estimated(row, side)), color })), note: key ? t('next.compare.movers.pick') : t(`next.compare.movers.unknown.${by}`) }))}
      >
        <span className="cb-named"><span className="cb-cut">{name}</span>{place && <span className="cb-sub cb-cut">{place}</span>}{key && row.costA <= 0 && row.costB > 0 && basis.before.known > 0 && basis.before.range.from < basis.now.range.from && <span className="cb-tag">{t('next.over.moves.new')}</span>}</span>
        {picture(mover, key ? undefined : 'unknown')}
        <b className="cb-r">{change(mover, estimated(row))}</b>
      </Row>
    )
  }
  return (
    <div className="cb-halves">
      <Card
        title={title} hint={t(alone ? 'next.compare.movers.only.hint' : view === 'perDay' && (basis.before.running || basis.now.running) ? 'next.compare.movers.perDay.hint.running' : `next.compare.movers.${view}.hint`)}
        action={<Segments look="small" label={t('next.compare.movers.measure')} value={view} onChange={next => onChoice({ ...choice, view: next })} options={[{ value: 'raw', label: t('next.over.cost'), ...(uneven ? { off: t('next.compare.movers.uneven') } : {}) }, { value: 'perDay', label: t('next.compare.movers.perDay') }, { value: 'per100Calls', label: t('next.compare.movers.per100Calls') }]} />}
      >
        <div className="cb-tools"><Segments look="tabs" label={t('next.over.chart.by')} options={lenses.map(entry => ({ value: entry.lens, label: t(`next.over.split.${entry.by}`) }))} value={lens} onChange={next => { setAll(false); onChoice({ ...choice, lens: next }) }} /></div>
        <div className="cb-list fold cb-compare-movers" style={{ '--cols': 'minmax(0, 1fr) minmax(70px, 1fr) max-content', '--fold': 'minmax(0, 1fr) max-content' }}>
          <p className="cb-cols"><span>{t(`next.over.split.${by}`)}</span><span className="pic" /><span className="cb-r">{t(alone ? 'next.over.cost' : 'next.over.moves.change')}</span></p>
          {shown.map(line)}
          {others.length > 0 && (
            <button type="button" className="cb-row" onClick={() => setAll(true)} {...tipOn(() => ({ name: t('next.over.moves.others', { count: others.length }), note: t('next.compare.every', { count: whole(named.length) }) }))}>
              <span className="cb-link">{t('next.over.moves.others', { count: others.length })}</span>{picture(rest, 'unknown')}<b className="cb-r">{change({ ...rest, by: (rest.is ?? 0) - (rest.was ?? 0) }, others.some(({ row }) => estimated(row)))}</b>
            </button>
          )}
          {unknown && line(unknown)}
        </div>
        {all && named.length > SHOWN + 1 && <button type="button" className="cb-link cb-below" onClick={() => setAll(false)}>{t('next.compare.fewer')}</button>}
        <Both basis={basis} />
      </Card>
      {chosen && <Sessions key={`${by}\0${chosen.key}`} by={by} row={chosen.row} name={nameOf(chosen.row)} basis={basis} unpriced={{ A: report.coverage.unpricedModelsA.length > 0, B: report.coverage.unpricedModelsB.length > 0 }} provider={provider} account={account} refreshToken={refreshToken} toolName={toolName} onInspect={onInspect} />}
    </div>
  )
}

const LISTED = 6

function Sessions({ by, row, name, basis, unpriced, provider, account, refreshToken, toolName, onInspect }: { by: PeriodDimension; row: PeriodContribution; name: string; basis: Basis; /** Some calls of that period have no known price. */ unpriced: Record<'A' | 'B', boolean>; provider: string; account: string | null; refreshToken: number; toolName: (id: string) => string; onInspect: CompareProps['onInspect'] }) {
  const before = basis.before.range, now = basis.now.range
  const report = usePolled<PeriodSessionDiff>(
    () => codeburn.getPeriodCompareSessions(before, now, provider, by, row.key, account),
    [before.from, before.to, now.from, now.to, provider, account, by, row.key, refreshToken],
    { memoKey: reportMemoKey('periodcomparesessions-v2', 'week', provider, before, JSON.stringify([now.from, now.to, by, row.key, account])) },
  )
  const { data, error } = report
  const list = [...data?.listed ?? data?.sessions ?? []].sort((x, y) => Math.max(y.costA, y.costB) - Math.max(x.costA, x.costB))
  const counts = { was: list.filter(session => session.callsA > 0).length, is: list.filter(session => session.callsB > 0).length }
  const open = (half: Half) => onInspect(half.range, filtersFor(by, row))
  const amount = (session: typeof list[number], side: 'A' | 'B') => session[`cost${side}`] > 0 ? amountText(session[`cost${side}`], isEstimatedCost(session[`cost${side}`], session[`estimated${side}`]))
    : session[`calls${side}`] === 0 ? '' : unpriced[side] ? t('next.sess.unpriced') : formatMoney(0)
  return (
    <Card className="fill" title={t('next.compare.sessions', { name: unbroken(name) })} hint={data ? t('next.compare.sessions.hint', { now: formatCount(counts.is, 'session'), nowDays: spanText(now), before: formatCount(counts.was, 'session'), beforeDays: spanText(before) }) : undefined}>
      {error && <p className="cb-hint cb-compare-old" role="status">{cliErrorDisplay(error).message}</p>}
      {!data ? !error && <div className="cb-ghost" role="status" aria-label={t('next.over.loading')}><i /><i /><i /><i /></div> : (
        <div className="cb-list cb-compare-sessions" style={{ '--cols': 'minmax(0, 1fr) max-content max-content' }}>
          <p className="cb-cols"><span>{t('next.compare.sessions.one')}</span><Head look="cb-was" range={before} /><Head look="cb-is" range={now} /></p>
          {list.slice(0, LISTED).map(session => {
            const title = sessionName({ name: session.name ?? session.title, sessionId: session.sessionId, provider: session.provider, place: session.place ?? shortenProjectPath(session.project, 1) }, toolName)
            return (
              <button key={session.identity} type="button" className="cb-row" onClick={() => onInspect(session.callsB > 0 ? now : before, sessionFilters(session), sessionRowKey(session))}>
                <span><b className="cb-cut">{title}</b><small className="cb-cut">{[session.place ?? shortenProjectPath(session.project, 1), toolName(session.provider), session.startedAt && shortDay(localDay(session.startedAt))].filter(Boolean).join(', ')}</small></span>
                <span className="cb-r cb-sub">{amount(session, 'A')}</span><b className="cb-r">{amount(session, 'B')}</b>
              </button>
            )
          })}
        </div>
      )}
      <div className="cb-foot cb-by">
        {(row.costB > 0 || row.callsB > 0) && <button type="button" className="cb-link" onClick={() => open(basis.now)}>{t('next.compare.sessions.all', { days: spanText(now) })}</button>}
        {(row.costA > 0 || row.callsA > 0) && <button type="button" className="cb-link" onClick={() => open(basis.before)}>{t('next.compare.sessions.all', { days: spanText(before) })}</button>}
      </div>
    </Card>
  )
}

const localDay = (iso: string) => { const when = new Date(iso); return `${when.getFullYear()}-${String(when.getMonth() + 1).padStart(2, '0')}-${String(when.getDate()).padStart(2, '0')}` }

// --- what is in these numbers ---

function Includes({ report, basis }: { report: PeriodDiffReport; basis: Basis }) {
  const { A, B } = report.totals, { before, now } = basis
  const rows = [
    ...tokenKinds().map(({ kind, name }) => rowOf(basis, kind, name, A[`${kind}Tokens`], B[`${kind}Tokens`], formatCompact)),
    ...(A.estimatedCostUSD + B.estimatedCostUSD > 0 ? [rowOf(basis, 'estimated', t('next.compare.includes.estimated'), A.estimatedCostUSD, B.estimatedCostUSD, cost => amountText(cost, true))] : []),
    ...(A.savingsUSD + B.savingsUSD > 0 ? [rowOf(basis, 'saved', t('next.compare.includes.saved'), A.savingsUSD, B.savingsUSD, cost => amountText(cost))] : []),
  ]
  const { unpricedModelsA, unpricedModelsB } = report.coverage
  const unpriced = [...new Set([...unpricedModelsA, ...unpricedModelsB].map(({ model }) => model))].map(model => ({ model, was: unpricedModelsA.find(entry => entry.model === model)?.calls ?? 0, is: unpricedModelsB.find(entry => entry.model === model)?.calls ?? 0 }))
  const priced = (half: Half) => half.priced === null ? t('next.over.unknown') : percentText(half.priced)
  const days = (side: 'A' | 'B') => (report.history?.days[side] ?? []).filter(day => day.aggregateOnly >= 0.005)
  const gone = [...days('A'), ...days('B')].filter((day, i, all) => all.findIndex(other => other.date === day.date) === i)
  const facts: Array<[string, ReactNode]> = [
    [t('next.compare.includes.priced'), now.known && before.known ? t('next.compare.includes.each', { now: priced(now), before: priced(before) }) : priced(now.known ? now : before)],
    ...unpriced.map(({ model, was, is }): [string, ReactNode] => [t('next.sess.unpriced'), t('next.compare.includes.unpriced', { model, now: formatCount(is, 'call'), before: formatCount(was, 'call') })]),
    ...(gone.length ? [[t('next.compare.includes.gone'), t('next.compare.includes.gone.is', { amount: formatMoney(sum(gone, day => day.aggregateOnly)), days: `${gone.slice(0, 6).map(day => shortDay(day.date)).join(', ')}${gone.length > 6 ? ` ${t('next.over.moves.others', { count: gone.length - 6 })}` : ''}` })] as [string, ReactNode]] : []),
    ...(basis.unsure === 'unknown' ? [] : [[t('next.over.moves.change'), t('next.compare.includes.change', { now: spanText(now.range), before: spanText(before.range) })] as [string, ReactNode]]),
  ]
  const title = unpriced.length ? t(unpriced.length === 1 ? 'next.compare.includes.title.one' : 'next.compare.includes.title.some', { count: unpriced.length }) : gone.length ? t('next.compare.includes.title.gone') : now.priced === 1 && before.priced === 1 ? t('next.compare.includes.title.all') : t('next.compare.includes.title')
  return (
    <Card title={title} hint={t('next.compare.includes.hint')}>
      <div className="cb-compare-alike">
        <div><Changes rows={rows} basis={basis} /></div>
        <dl className="cb-terms">{facts.map(([name, text], i) => <div key={i}><dt>{name}</dt><dd>{text}</dd></div>)}</dl>
      </div>
    </Card>
  )
}
