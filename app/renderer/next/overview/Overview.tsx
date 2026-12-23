import { useEffect, useState, type ReactNode } from 'react'

import { CliErrorPanel } from '../../components/CliErrorPanel'
import { useOptimizeSnapshot } from '../../hooks/useOptimizeSnapshot'
import type { Polled } from '../../hooks/usePolled'
import { sessionCountHelp, sessionCountIsExact } from '../../lib/session-count-label'
import { useYieldOnRequest } from '../../hooks/useYieldOnRequest'
import { localeTag, t } from '../../i18n'
import { estimatedPortion, formatCompact, formatCount, formatMoney, isEstimatedCost } from '../../lib/format'
import { localDateKey } from '../../lib/period'
import type { OverviewHeadlineSnapshot } from '../../lib/overviewSnapshot'
import type { CombinedUsage, DateRange, MenubarPayload, OverviewBlock, Period, Scope } from '../../lib/types'
import { TipLayer, tipOn, type TipLine } from '../charts/Tip'
import { rangeText } from '../frame/dates'
import { asOfText, longDay, monthName, percentText, plainDay, Words } from '../text'
import { ChartCard } from './ChartCard'
import { Card, Ghost } from './Card'
import { Changes, FlowCard, HoursCard, ModelsCard, SessionDots } from './cards'
import type { Ways } from './open'
import { ComputersCard, MonthCard, PlansCard, SavingsCard, usePlanLooks } from './side'
import { comparedOf, movesOf, reasonOf, shippedOf, trendOf, type Compared, type SplitBy, type Than } from './story'

const FREE: readonly SplitBy[] = ['project', 'model', 'tool', 'work']

export type OverviewProps = {
  period: Period
  provider: string
  range: DateRange | null
  overview: Polled<MenubarPayload>
  /** The same days of every tool, when a tool is chosen and they are known. */
  whole?: OverviewBlock
  headline: OverviewHeadlineSnapshot | null
  scope: Scope
  configSource: string | null
  /** The page shows one project. */
  project: boolean
  ready: boolean
  refreshToken: number
  ways: Ways
}

export function OverviewPage({ period, provider, range, overview, whole, headline, scope, configSource, project, ready, refreshToken, ways }: OverviewProps) {
  const { data, error } = overview
  // A timeout is no permission to start more work. It holds until other numbers arrive: the next try clears the
  // error while the old ones are still here.
  const [timedOut, setTimedOut] = useState<{ data: MenubarPayload | null } | null>(null)
  useEffect(() => { if (error?.kind === 'timeout') setTimedOut({ data }) }, [data, error?.kind])
  const enabled = ready && error?.kind !== 'timeout' && !(timedOut && timedOut.data === data)
  const usedTools = new Set(Object.keys(data?.current.providers ?? {}))
  const plans = usePlanLooks(usedTools, refreshToken)
  const outcome = useYieldOnRequest(period, provider, range)
  const savings = useOptimizeSnapshot({ period, provider, range, configSource, scope }, { enabled, refreshToken })

  // Numbers kept from an earlier run, or read for the old design, can lack the block. It is asked for once.
  const [asked, setAsked] = useState<Record<string, MenubarPayload>>({})
  const key = overview.dataKey ?? '', idle = !overview.loading && !overview.switching
  const ask = !!data && !data.overview && idle && !error && !asked[key]
  useEffect(() => {
    if (!ask) return
    setAsked(before => ({ ...before, [key]: data! }))
    overview.refresh()
  }, [ask])

  if (!data) {
    if (error) return <CliErrorPanel error={error} subject={t('common.subject.usage')} />
    return (
      <Page>
        <header>{headline ? <div><p className="cb-lead"><Words id="next.over.lead.total" parts={{ amount: <b>{formatMoney(headline.cost)}</b>, when: whenText(period, range, null) }} /></p><p>{asOfText(headline.capturedAt)}</p></div> : <div className="cb-ghost"><i /><i /></div>}</header>
        <Ghosts />
      </Page>
    )
  }

  const combined = scope === 'combined' ? data.combined : undefined
  const block = data.overview
  const coming = !block && !error && (!idle || ask || asked[key] === data)
  const compared = block ? comparedOf(block, period, range) : null
  const cost = combined?.combined.cost ?? block?.total.cost ?? data.current.cost
  const dims = FREE.filter(by => !(by === 'project' && project) && !(by === 'tool' && provider !== 'all'))
  const filtered = project || provider !== 'all' || !!configSource
  const nothing = block && block.total.calls === 0 && block.total.cost <= 0 && !combined
  const known = block?.firstDay ?? null
  const reading = nothing && data.hydration?.complete === false

  const plansTile = plans === null ? <Ghost wide="two" label={t('next.over.plans.loading')} /> : plans.length > 0 && <PlansCard plans={plans} ways={ways} />
  const beside = plansTile ? 'four' as const : undefined

  return (
    <Page>
      <header>
        <div>
          {nothing
            ? <p className="cb-lead">{t(reading ? 'next.over.loading' : !known ? 'next.over.nothing.ever' : range && range.to < known ? 'next.over.nothing.before' : filtered ? 'next.over.nothing.filtered' : 'next.over.nothing.period', known ? { day: plainDay(known) } : undefined)}</p>
            : <Lead data={data} block={block} compared={compared} cost={cost} when={whenText(period, range, known)} dims={dims} combined={combined} />}
          {error && <p className="cb-hint" role="status">{t('shell.stale.refreshFailed')} · {error.message}</p>}
        </div>
        {!nothing && <Figures data={data} block={block} compared={compared} combined={combined?.combined} report={combined || configSource ? null : outcome.report} />}
      </header>
      {combined && <ComputersCard usage={combined} />}
      {coming || reading ? <Ghosts /> : <>
        {!nothing && (block ? <ChartCard key={provider} block={block} whole={whole} daily={data.history.daily} wide={beside} ways={ways} /> : !error && <Card wide={beside} title={t('next.over.old.title')} hint={t('next.over.old.hint')} />)}
        {plansTile}
        {(!nothing || !filtered) && <>
          <SavingsCard snapshot={savings} wide="four" localSavings={data.current.localModelSavings?.totalUSD ?? 0} refreshToken={refreshToken} enabled={enabled} ways={ways} />
          <MonthCard daily={data.history.daily} firstDay={known ?? data.history.daily[0]?.date ?? null} period={period} refreshToken={refreshToken} enabled={enabled} whole={!filtered && !combined} />
        </>}
        {block && !nothing && block.total.cost > 0 && <>
          <Halves>
            {compared && <Changes block={block} compared={compared} than={thanText(compared.than)} dims={dims.slice(0, 2)} ways={ways} />}
            {block.sessions.list.length >= 4 && block.sessions.cost > 0 && <SessionDots block={block} ways={ways} />}
          </Halves>
          <FlowCard block={block} whole={whole} outcome={combined || configSource ? null : outcome} ways={ways} />
          <Halves>
            <ModelsCard block={block} whole={whole} unpriced={(data.current.unpricedModels ?? []).map(model => model.model)} ways={ways} />
            <HoursCard block={block} ways={ways} />
          </Halves>
        </>}
      </>}
    </Page>
  )
}

function Page({ children }: { children: ReactNode }) {
  return <div className="cb cb-content"><div className="cb-board">{children}</div><TipLayer /></div>
}

/** Two cards side by side. One alone takes the whole line. */
function Halves({ children }: { children: ReactNode }) {
  return <div className="cb-halves">{children}</div>
}

function Ghosts() {
  const label = t('next.over.loading')
  return <><Ghost wide="four" label={label} /><Ghost wide="two" label={label} /><Ghost label={label} /></>
}

function whenText(period: Period, range: DateRange | null, firstDay: string | null): string {
  if (range) return range.from === range.to ? t('next.over.when.day', { day: longDay(range.from) }) : t('next.over.when.range', { days: rangeText(range) })
  if (period === 'month') return t('next.over.when.month', { month: monthName(localDateKey(new Date())) })
  if (period === 'lifetime' && firstDay) return t('next.over.when.since', { day: plainDay(firstDay) })
  return t(`next.over.when.${period}`)
}

function thanText(than: Than): string {
  if (than.kind === 'yesterday') return t('next.over.than.yesterday', { time: than.time })
  if (than.kind === 'daysBefore') return t('next.over.than.daysBefore', { days: than.days })
  if (than.kind === 'month' || than.kind === 'wholeMonth') return t(`next.over.than.${than.kind}`, { month: monthName(than.month) })
  return t(`next.over.than.${than.kind}`)
}

function Lead({ data, block, compared, cost, when, dims, combined }: {
  data: MenubarPayload
  block: OverviewBlock | undefined
  compared: Compared | null
  cost: number
  when: string
  dims: SplitBy[]
  /** Totals of several computers: nothing beside them is known. */
  combined: CombinedUsage | undefined
}) {
  const estimated = estimatedPortion(data.current)
  const guess = isEstimatedCost(cost, estimated)
  const tokens = combined?.combined.totalTokens ?? block?.total.tokens ?? 0
  if (cost <= 0 && tokens > 0) {
    // Models on this computer cost nothing, which is not the same as an unknown price.
    const unpriced = !combined && !!data.current.unpricedModels?.length && !data.current.localModelSavings?.calls
    return <p className="cb-lead">{t(unpriced ? 'next.over.lead.unpriced' : 'next.over.lead.tokens', { tokens: formatCompact(tokens), when })}</p>
  }
  const amount = <b>{guess ? '~' : ''}{formatMoney(cost)}</b>
  if (combined) return <p className="cb-lead"><Words id={combined.perDevice.some(device => device.error) ? 'next.over.lead.answered' : 'next.over.lead.combined'} parts={{ amount, when }} /></p>

  const trend = compared && trendOf(compared.now.cost, compared.before.cost)
  const halves = compared?.than.kind === 'halves'
  const by = trend && (trend.kind === 'times' ? Math.round(trend.by).toLocaleString(localeTag()) : percentText(trend.by))
  const parts = { amount, when, by: <b>{by}</b>, than: compared && thanText(compared.than), before: compared && formatMoney(compared.before.cost) }
  const reason = compared && trend && trend.kind !== 'same' && dims[0] ? reasonOf(movesOf(block!, dims[0], compared), trend.kind !== 'less') : null
  const top = block?.splits.model.rows.find(row => row.name !== null && row.cost > 0)
  const share = top ? top.cost / block!.total.cost : 1
  const second = [
    reason && <Words key="reason" id={`next.over.lead.${reason.most ? 'most' : 'first'}.${trend!.kind === 'less' ? 'fell' : 'rose'}`} parts={{ name: <b>{reason.name}</b> }} />,
    top && share < 0.995 && <Words key="top" id="next.over.lead.top" parts={{ name: <b>{top.name}</b>, share: percentText(share) }} />,
    guess && <Words key="guess" id="next.over.lead.estimated" parts={{ amount: formatMoney(estimated) }} />,
  ].filter(Boolean)
  return (
    <>
      <p className="cb-lead">
        <Words id={!trend || halves ? 'next.over.lead.total' : `next.over.lead.${trend.kind}`} parts={parts} />
        {trend && halves && <> <Words id={`next.over.lead.halves.${trend.kind}`} parts={parts} /></>}
      </p>
      {second.length > 0 && <p>{second.map((sentence, i) => <span key={i}>{i ? ' ' : ''}{sentence}</span>)}</p>}
    </>
  )
}

function Figures({ data, block, compared, combined, report }: {
  data: MenubarPayload
  block: OverviewBlock | undefined
  compared: Compared | null
  combined: NonNullable<MenubarPayload['combined']>['combined'] | undefined
  report: ReturnType<typeof useYieldOnRequest>['report']
}) {
  const { current } = data
  const total = block?.total ?? {
    sessions: current.sessions, calls: current.calls, cost: current.cost, inputTokens: current.inputTokens, outputTokens: current.outputTokens, cacheReadTokens: current.cacheReadTokens, cacheWriteTokens: current.cacheWriteTokens,
    tokens: current.inputTokens + current.outputTokens + current.cacheReadTokens + current.cacheWriteTokens, editTurns: 0, oneShotTurns: 0,
  }
  // The lead names what this is held against. Its halves say nothing about the whole.
  const before = combined || compared?.than.kind === 'halves' ? undefined : compared?.before
  const whole = (n: number) => n.toLocaleString(localeTag())
  const from = (now: number, then: number | undefined, text: (n: number) => string) => {
    if (!then) return ''
    const by = now / then - 1
    if (Math.abs(by) < 0.005) return t(text(now) === text(then) ? 'next.over.figures.same' : 'next.over.figures.about')
    return t('next.over.figures.from', { change: `${by < 0 ? '−' : '+'}${percentText(Math.abs(by))}`, before: text(then) })
  }
  const points = (now: number | null, then: number | null) => {
    if (now === null || then === null) return ''
    const by = Math.round(now * 100) - Math.round(then * 100)
    return by ? t(Math.abs(by) === 1 ? 'next.over.figures.point' : 'next.over.figures.points', { change: `${by < 0 ? '−' : '+'}${Math.abs(by)}`, before: percentText(then) }) : t('next.over.figures.same', { before: percentText(then) })
  }
  type Side = Pick<typeof total, 'inputTokens' | 'cacheReadTokens' | 'cacheWriteTokens' | 'editTurns' | 'oneShotTurns'>
  const cached = (side: Side | undefined) => { const all = side ? side.inputTokens + side.cacheReadTokens + side.cacheWriteTokens : 0; return all > 0 ? side!.cacheReadTokens / all : null }
  const clean = (side: Side | undefined) => side && side.editTurns > 0 ? side.oneShotTurns / side.editTurns : null
  const sessions = combined ? 0 : total.sessions ?? current.sessions
  const calls = combined?.calls ?? total.calls
  const tokens = combined?.totalTokens ?? total.tokens
  const own = combined ? { inputTokens: combined.inputTokens, cacheReadTokens: combined.cacheReadTokens, cacheWriteTokens: combined.cacheCreateTokens, outputTokens: combined.outputTokens, editTurns: 0, oneShotTurns: 0 } : total
  const partial = !combined && !sessionCountIsExact(current.sessionCountBasis)
  const each = (n: number, text: (n: number) => string) => sessions > 0 ? t(partial ? 'next.over.figures.eachAtMost' : 'next.over.figures.each', { amount: text(n / sessions) }) : ''
  const rework = combined ? 0 : current.retryTax?.totalUSD ?? 0
  const cache = cached(own), edits = clean(own) ?? (block || combined ? null : current.oneShotRate)
  const kinds: TipLine[] = [
    { name: t('next.over.figures.newInput'), amount: formatCompact(own.inputTokens), color: 'var(--series-1)' },
    { name: t('next.over.figures.output'), amount: formatCompact(own.outputTokens), color: 'var(--series-2)' },
    { name: t('next.over.figures.cacheRead'), amount: formatCompact(own.cacheReadTokens), color: 'var(--series-3)' },
    { name: t('next.over.figures.cacheWrite'), amount: formatCompact(own.cacheWriteTokens), color: 'var(--series-4)' },
  ]
  const shipped = report && shippedOf(report)
  const helpers = combined ? 0 : block?.sessions.helpers ?? 0
  const more = [helpers > 0 && t('next.over.figures.helpers', { sessions: formatCount(helpers, 'session') }), partial && sessionCountHelp()].filter(Boolean).join(' ')
  const figures: Array<{ name: string; value: string; note: string; lines?: TipLine[]; more?: string }> = [
    // The same session can be on two computers, so nobody knows how many there are.
    ...(combined ? [] : [{ name: t('next.over.figures.sessions'), value: `${partial ? '≥ ' : ''}${whole(sessions)}`, note: (!partial && from(sessions, before?.sessions, whole)) || (total.cost > 0 ? each(total.cost, formatMoney) : ''), ...(more ? { more } : {}) }]),
    { name: t('next.over.figures.calls'), value: whole(calls), note: from(calls, before?.calls, whole) || each(calls, n => whole(Math.round(n))) },
    { name: t('next.over.tokens'), value: formatCompact(tokens), note: from(tokens, before?.tokens, formatCompact) || each(tokens, formatCompact), lines: kinds },
    { name: t('next.over.figures.cached'), value: cache === null ? t('next.over.figures.none') : percentText(cache), note: points(cache, cached(before)) },
    ...(combined ? [] : [{ name: t('next.over.figures.clean'), value: edits === null ? t('next.over.figures.none') : percentText(edits), note: rework >= 0.005 ? t('next.over.figures.rework', { amount: formatMoney(rework) }) : points(edits, clean(before)) }]),
    ...(shipped ? [{ name: t('next.over.figures.commits'), value: whole(shipped.commits), note: shipped.perCommit === null ? '' : t('next.over.figures.perCommit', { amount: formatMoney(shipped.perCommit) }) }] : []),
  ]
  return (
    <dl className="cb-figures" style={{ '--n': figures.length }}>
      {figures.map(figure => (
        <div key={figure.name}>
          <dt>{figure.name}</dt>
          <dd {...(figure.lines || figure.more ? { tabIndex: 0, 'aria-description': [...(figure.lines ?? []).map(line => `${line.name} ${line.amount}`), figure.more].filter(Boolean).join(', '), ...tipOn(() => ({ name: figure.name, amount: figure.value, lines: figure.lines, note: figure.more })) } : {})}>{figure.value}</dd>
          <dd>{figure.note}</dd>
        </div>
      ))}
    </dl>
  )
}

