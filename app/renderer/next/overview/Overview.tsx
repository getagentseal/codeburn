import {useRemote} from '../sync/native'
import {useMerged} from '../sync/reports'
import { useEffect, useState, type ReactNode } from 'react'

import { CliErrorPanel } from '../../components/CliErrorPanel'
import { useOptimizeSnapshot } from '../../hooks/useOptimizeSnapshot'
import type { Polled } from '../../hooks/usePolled'
import { sessionCountHelp, sessionCountIsExact } from '../../lib/session-count-label'
import { localeTag, t } from '../../i18n'
import { formatCompact, formatCount, formatMoney, isEstimatedCost, sessionCacheHitPercent } from '../../lib/format'
import type { OverviewHeadlineSnapshot } from '../../lib/overviewSnapshot'
import type { CombinedUsage, DateRange, MenubarPayload, OverviewBlock, Period, Scope } from '../../lib/types'
import type { TipLine } from '../charts/Tip'
import { useCheck, type Check } from '../check'
import { CheckButton } from '../Checked'
import { tokenKinds } from '../kinds'
import { ahead, asOfText, helpersText, monthName, nothingText, pastText, percentText, useCostText, whenText } from '../text'
import { ChartCard } from './ChartCard'
import { FigureList, type Figure } from '../Figures'
import { Card, Ghost, GhostLines, Page } from './Card'
import { CardBoard } from './CardBoard'
import { Changes, changesOf, FlowCard, HoursCard, ModelsCard, SessionDots } from './cards'
import { keepLayout, readLayout, type CardId, type Layout } from './layout'
import type { Ways } from './open'
import { ComputersCard, MonthCard, PlansCard, SavingsCard, usePlanLooks } from './side'
import { comparedOf, estimatedOf, modelRows, shippedOf, trendOf, type Compared, type SplitBy, type Than } from './story'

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
  /** The cards are being moved, not read. */
  arranging: boolean
  onArranging: (on: boolean) => void
}

export function OverviewPage({ period, provider, range, overview, whole, headline, scope, configSource, project, ready, refreshToken, ways, arranging, onArranging }: OverviewProps) {
  const { error } = overview
  const data = useMerged(overview.data,period,range)
  // A timeout is no permission to start more work. It holds until other numbers arrive: the next try clears the
  // error while the old ones are still here.
  const [timedOut, setTimedOut] = useState<{ data: MenubarPayload | null } | null>(null)
  useEffect(() => { if (error?.kind === 'timeout') setTimedOut({ data }) }, [data, error?.kind])
  const enabled = ready && error?.kind !== 'timeout' && !(timedOut && timedOut.data === data)
  const usedTools = new Set(Object.keys(data?.current.providers ?? {}))
  const [layout, setLayout] = useState(readLayout), [kept, setKept] = useState(true)
  const onLayout = (next: Layout) => { setLayout(next); setKept(keepLayout(next)) }
  const wanted = (id: CardId) => !layout.hidden.includes(id)
  const plans = usePlanLooks(usedTools, refreshToken, wanted('plans'))
  const outcome = useCheck(period, provider, range)
  const savings = useOptimizeSnapshot({ period, provider, range, configSource, scope }, { enabled: enabled && wanted('savings'), refreshToken })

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
        <header>{headline ? <FigureList lead figures={[{ name: t('next.over.figures.cost'), value: formatMoney(headline.cost), note: asOfText(headline.capturedAt) }]} /> : <GhostLines count={2} />}</header>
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

  const cards: Array<{ id: CardId; card: ReactNode }> = []
  const put = (id: CardId, card: ReactNode) => { if (card) cards.push({ id, card }) }
  put('computers', combined && <ComputersCard usage={combined} />)
  put('chart', !nothing && (block ? <ChartCard key={provider} block={block} joint={combined?.chart} whole={whole} daily={data.history.daily} read={data.generated} ways={ways} /> : !error && <Card title={t('next.over.old.title')} hint={t('next.over.old.hint')} />))
  put('plans', plans === null ? <Ghost label={t('next.over.plans.loading')} /> : plans.length > 0 && <PlansCard plans={plans} ways={ways} />)
  if (!nothing || !filtered) {
    put('savings', <SavingsCard snapshot={savings} localSavings={data.current.localModelSavings?.totalUSD ?? 0} refreshToken={refreshToken} enabled={enabled} ways={ways} />)
    put('month', <MonthCard daily={combined?.chart?.daily ?? data.history.daily} read={data.generated} firstDay={combined?.chart?.firstDay ?? known ?? data.history.daily[0]?.date ?? null} period={period} refreshToken={refreshToken} enabled={enabled} whole={!filtered && !combined} plans={wanted('plans') && Array.isArray(plans) ? plans : null} />)
  }
  if (block && !nothing && block.total.cost > 0) {
    put('changes', compared && changesOf(block, compared, dims.slice(0, 2)).length > 0 && <Changes block={block} compared={compared} than={thanText(compared.than)} dims={dims.slice(0, 2)} ways={ways} />)
    put('sessions', block.sessions.list.length >= 4 && block.sessions.cost > 0 && <SessionDots block={block} ways={ways} />)
    put('flow', block.flow.cells.some(cell => cell[3] > 0) && <FlowCard block={block} whole={whole} outcome={combined || configSource ? null : outcome} ways={ways} />)
    put('models', modelRows(block).length > 0 && <ModelsCard block={block} whole={whole} unpriced={(data.current.unpricedModels ?? []).map(model => model.model)} ways={ways} />)
    put('hours', block.hours.cells.some(cell => cell[2] > 0) && <HoursCard block={block} ways={ways} />)
  }

  return (
    <Page guess={isEstimatedCost(cost, estimatedOf(data, combined))}>
      <header>
        {nothing
          ? <p className="cb-lead">{nothingText(data, range, filtered)}</p>
          : <Figures data={data} block={block} compared={compared} cost={cost} when={whenText(period, range, known)} combined={combined} check={combined || configSource ? null : outcome} asks={!wanted('flow')} />}
      </header>
      {coming || reading
        ? <>{combined && <ComputersCard usage={combined} />}<Ghosts /></>
        : <CardBoard cards={cards} layout={layout} kept={kept} onLayout={onLayout} arranging={arranging} onArranging={onArranging} />}
    </Page>
  )
}

function Ghosts() {
  const label = t('next.over.loading')
  return <><Ghost wide="four" label={label} /><Ghost wide="two" label={label} /><Ghost label={label} /></>
}

export function thanText(than: Than): string {
  if (than.kind === 'yesterday') return t('next.over.than.yesterday', { time: than.time })
  if (than.kind === 'daysBefore') return t('next.over.than.daysBefore', { days: than.days })
  if (than.kind === 'month' || than.kind === 'wholeMonth') return t(`next.over.than.${than.kind}`, { month: monthName(than.month) })
  return t(`next.over.than.${than.kind}`)
}

export function Figures({ data, block, compared, cost, when, combined: computers, check, asks, few }: {
  data: MenubarPayload
  block: OverviewBlock | undefined
  compared: Compared | null
  cost: number
  when: string
  /** Totals of several computers: nothing beside them is known. */
  combined: CombinedUsage | undefined
  check: Check | null
  /** Nothing else on the page offers to look for the commits. */
  asks?: boolean
  /** Only what was used and what came of it. */
  few?: true
}) {
  const { current } = data, money = useCostText()
  const reports=useRemote()
  const covers=(key:'sessions'|'results')=>!!reports.length&&!!computers?.perDevice.some(d=>!d.local)&&computers.perDevice.every(d=>d.local||reports.some(p=>p.id===d.id&&p.categories.includes(key)))
  const combined = computers?.combined
  const total = block?.total ?? {
    sessions: current.sessions, calls: current.calls, cost: current.cost, inputTokens: current.inputTokens, outputTokens: current.outputTokens, cacheReadTokens: current.cacheReadTokens, cacheWriteTokens: current.cacheWriteTokens,
    tokens: current.inputTokens + current.outputTokens + current.cacheReadTokens + current.cacheWriteTokens, editTurns: 0, oneShotTurns: 0,
  }
  // The cost names what this is held against. Its halves say nothing about the whole.
  const halves = compared?.than.kind === 'halves'
  const before = combined || halves ? undefined : compared?.before
  const whole = (n: number) => n.toLocaleString(localeTag())
  const from = (now: number, then: number | undefined, text: (n: number) => string) => {
    if (!then) return ''
    const by = now / then - 1
    if (Math.abs(by) < 0.01) return t(text(now) === text(then) ? 'next.over.figures.same' : 'next.over.figures.about')
    return t('next.over.figures.from', { change: `${by < 0 ? '−' : '+'}${percentText(Math.abs(by))}`, before: text(then) })
  }
  const points = (now: number | null, then: number | null) => {
    if (now === null || then === null) return ''
    const by = Math.round(now * 100) - Math.round(then * 100)
    return by ? t(Math.abs(by) === 1 ? 'next.over.figures.point' : 'next.over.figures.points', { change: `${by < 0 ? '−' : '+'}${Math.abs(by)}`, before: percentText(then) }) : t('next.over.figures.same', { before: percentText(then) })
  }
  type Side = Pick<typeof total, 'inputTokens' | 'cacheReadTokens' | 'cacheWriteTokens' | 'editTurns' | 'oneShotTurns'>
  const cached = (side: Side | undefined) => { const percent = side ? sessionCacheHitPercent(side.inputTokens, side.cacheReadTokens, side.cacheWriteTokens) : null; return percent === null ? null : percent / 100 }
  const clean = (side: Side | undefined) => side && side.editTurns > 0 ? side.oneShotTurns / side.editTurns : null
  // An older command line tool counts the sessions of helpers as well, and says so in the tip.
  const listed = block?.total.listedSessions, sessions = combined && !covers("sessions") ? 0 : listed ?? total.sessions ?? current.sessions
  const calls = combined?.calls ?? total.calls
  const tokens = combined?.totalTokens ?? total.tokens
  const own = combined ? { inputTokens: combined.inputTokens, cacheReadTokens: combined.cacheReadTokens, cacheWriteTokens: combined.cacheCreateTokens, outputTokens: combined.outputTokens, editTurns: total.editTurns, oneShotTurns: total.oneShotTurns } : total
  const partial = !combined && !block?.total.everySession && !sessionCountIsExact(current.sessionCountBasis)
  const each = (n: number, text: (n: number) => string) => sessions > 0 ? t(partial ? 'next.over.figures.eachAtMost' : 'next.over.figures.each', { amount: text(n / sessions) }) : ''
  const rework = combined ? 0 : current.retryTax?.totalUSD ?? 0
  const cache = cached(own), edits = clean(own) ?? (block || combined ? null : current.oneShotRate)
  // A tool that keeps no record of its cache reads as not recorded, not as zero.
  const kinds: TipLine[] = tokenKinds().filter(({ kind }) => cache !== null || kind === 'input' || kind === 'output').map(({ kind, name, color }) => ({ name, amount: formatCompact(own[`${kind}Tokens`]), color }))
  const matched = check?.report && shippedOf(check.report)
  // Without one session tied to a repository, no commit is not the same as none.
  const shipped = matched && (matched.commits > 0 || matched.known > 0) ? matched : null, old = shipped && check!.old ? pastText(check!.at!, Date.now()) : null
  const helpers = combined ? 0 : block?.sessions.helpers ?? 0
  const more = [listed === undefined && helpers > 0 && t('next.over.figures.helpers', { sessions: formatCount(helpers, 'session') }), partial && sessionCountHelp()].filter(Boolean).join(' ')
  const perSession = (!partial && before?.everySession && from(sessions, listed === undefined ? before.sessions : before.listedSessions, whole)) || (total.cost > 0 ? each(total.cost, money) : '')
  const sessionsText = sessions || !partial
    ? { value: `${partial ? '≥ ' : ''}${whole(sessions)}`, note: listed !== undefined && helpers > 0 ? <>{perSession}{perSession && <br />}{helpersText(helpers)}</> : perSession }
    : { value: t('next.over.unknown'), words: true as const, note: '' }
  const cachedText = cache === null ? t(own.inputTokens > 0 ? 'next.over.unknown' : 'next.over.figures.none') : percentText(cache)
  /** Without a cost, or without anything to say beside it, the use itself is what there is to see. */
  const rest = !few && (!!combined || cost <= 0)
  const costFigure = (): Figure[] => {
    const name = t('next.over.figures.cost')
    if (cost <= 0 && tokens > 0) {
      // Models on this computer cost nothing, which is not the same as an unknown price.
      const unpriced = !combined && !!current.unpricedModels?.length && !current.localModelSavings?.calls
      return unpriced ? [{ name, value: t('next.sess.unpriced'), note: t('next.over.figures.cost.unknown') }] : []
    }
    const estimated = estimatedOf(data, computers), guess = isEstimatedCost(cost, estimated)
    const value = money(cost, guess)
    if (computers) return [{ name, value, note: t(computers.perDevice.some(device => device.error) ? 'next.over.figures.cost.answered' : 'next.over.figures.cost.combined') }]

    const trend = compared && trendOf(compared.now.cost, compared.before.cost)
    const by = trend && (trend.kind === 'times' ? Math.round(trend.by).toLocaleString(localeTag()) : percentText(trend.by))
    return [{
      name, value, note: trend ? t(`next.over.figures.cost.${halves ? 'halves.' : ''}${trend.kind}`, { by: by!, than: thanText(compared.than), before: money(compared.before.cost, guess) }) : when,
      ...(few || rest ? {} : { lines: [{ name: t('next.over.figures.calls'), amount: whole(calls) }, { name: t('next.over.tokens'), amount: formatCompact(tokens) }, { name: t('next.over.figures.cached'), amount: cachedText }] }),
      ...(guess ? { more: t('next.over.figures.cost.estimated', { amount: formatMoney(estimated) }) } : {}),
    }]
  }
  const topFigure = (): Figure[] => {
    const top = !combined && cost > 0 && block && ahead(block.splits.model.rows.filter(row => row.name !== null && row.cost > 0), row => formatMoney(row.cost))
    const share = top ? top.cost / block!.total.cost : 1
    return top && share < 0.995 ? [{ name: t('next.over.figures.top'), value: top.name!, named: true, note: t('next.over.ofCost', { share: percentText(share) }) }] : []
  }
  const commitsFigure = (): Figure[] => {
    const name = t('next.over.figures.commits'), offered = !!asks && !few && cost > 0
    const state = check?.running ? t('next.over.result.looking') : check?.error ? t('next.over.result.failed') : ''
    const ask = check && offered && <CheckButton check={check} />
    if (shipped) {
      const said = shipped.perCommit === null ? old ? asOfText(check!.at) : '' : t(old ? 'next.over.figures.perCommit.old' : 'next.over.figures.perCommit', { amount: money(shipped.perCommit), when: old ?? '' })
      return [{ name, value: whole(shipped.commits), note: ask && (old || state) ? <>{said}{state && <><br />{state}</>}<br />{ask}</> : said }]
    }
    if (!ask) return []
    return [{ name, value: t(check.report ? 'next.over.result.unclear' : 'next.sess.result.unchecked'), words: true, note: <>{state || (check.report && t('next.over.result.none'))} {ask}</> }]
  }
  const figures: Figure[] = [
    ...costFigure(),
    // The same session can be on two computers, so nobody knows how many there are.
    ...(combined && !covers("sessions") ? [] : [{ name: t('next.over.figures.sessions'), ...sessionsText, ...(more ? { more } : {}) }]),
    ...topFigure(),
    ...(rest ? [{ name: t('next.over.figures.calls'), value: whole(calls), note: from(calls, before?.calls, whole) || each(calls, n => whole(Math.round(n))) }] : []),
    ...(rest || few ? [{ name: t('next.over.tokens'), value: formatCompact(tokens), note: from(tokens, before?.tokens, formatCompact) || each(tokens, formatCompact), lines: kinds }] : []),
    ...(rest ? [{ name: t('next.over.figures.cached'), value: cachedText, ...(cache === null ? { words: true as const } : {}), note: points(cache, cached(before)) }] : []),
    ...((combined && !covers("results")) || few ? [] : [{ name: t('next.over.figures.clean'), value: edits === null ? t('next.over.figures.none') : percentText(edits), ...(edits === null ? { words: true as const } : {}), note: rework >= 0.005 ? t('next.over.figures.rework', { amount: money(rework) }) : points(edits, clean(before)) }]),
    ...commitsFigure(),
  ]
  return <FigureList figures={figures} lead={!few && cost > 0} />
}
