import { useEffect, useRef, useState } from 'react'

import { CliErrorPanel, cliErrorDisplay } from '../../components/CliErrorPanel'
import type { Polled } from '../../hooks/usePolled'
import { localeTag, t } from '../../i18n'
import { estimatedPortion, formatCount, isEstimatedCost } from '../../lib/format'
import { codeburn, normalizeCliError } from '../../lib/ipc'
import { providerLabel } from '../../lib/providers'
import type { DateRange, MenubarPayload, Period } from '../../lib/types'
import { FigureList, type Figure } from '../Figures'
import { Card, Ghost, Page } from '../overview/Card'
import type { Ways } from '../overview/open'
import { percentText, plainDay, whenText } from '../text'
import { RestCard, RoundsCard, TimeCard } from './cards'
import { PullList } from './List'
import { addsUp, moneyText, restOf, sumsOf, timeText, type Pulls } from './rules'
import { counted } from './words'
import './pulls.css'

export type PullsProps = {
  overview: Polled<MenubarPayload>
  period: Period
  provider: string
  range: DateRange | null
  /** The chosen Claude account. */
  account: string | null
  onAccount: (id: string) => void
  ways: Ways
}

export function PullsPage({ overview, period, provider, range, account, onAccount, ways }: PullsProps) {
  const { data, error } = overview
  const [chosen, setChosen] = useState<{ url: string; from?: 'chart' } | null>(null)

  const page = useRef<HTMLDivElement>(null), cleared = useRef(false), narrowed = provider !== 'all' || !!account
  // The button that was pressed is gone with its card.
  useEffect(() => {
    if (narrowed || !cleared.current || !page.current) return
    cleared.current = false
    page.current.tabIndex = -1
    page.current.focus({ preventScroll: true })
  }, [narrowed])

  if (narrowed) {
    const all = () => { cleared.current = true; if (provider !== 'all') ways.tool?.('all'); if (account) onAccount('') }
    return (
      <Page ref={page}>
        <Card title={provider !== 'all' ? t('next.pulls.only.tool', { tool: providerLabel(provider) }) : t('next.pulls.only.account')} hint={t('next.pulls.only.why')}>
          {(provider === 'all' || ways.tool) && <button type="button" className="cb-button plain" onClick={all}>{t(provider !== 'all' ? 'next.pulls.only.allTools' : 'next.pulls.only.allAccounts')}</button>}
        </Card>
      </Page>
    )
  }
  if (!data) {
    if (error) return <CliErrorPanel error={error} subject={t('pullRequests.errorSubject')} />
    return <Page ref={page}><header><div className="cb-ghost"><i /><i /></div></header><Ghost label={t('next.pulls.loading')} /><Ghost wide="three" label={t('next.pulls.loading')} /><Ghost wide="three" label={t('next.pulls.loading')} /></Page>
  }

  const pulls = data.current.pullRequests, when = whenText(period, range, data.overview?.firstDay ?? null)
  const failed = error && <p className="cb-hint" role="status">{t('shell.stale.refreshFailed')} · {cliErrorDisplay(error).message}</p>
  if (!pulls?.rows.length) return <Page ref={page}>{failed && <header>{failed}</header>}<None data={data} period={period} range={range} when={when} /></Page>

  // While sessions are still being read, what is missing isn't gone.
  const rest = data.hydration?.complete === false ? null : restOf(pulls, data.current.cost, data.overview)
  const unpriced = (data.current.unpricedModels ?? []).map(model => model.model)
  const show = (url: string) => setChosen({ url, from: 'chart' })
  return (
    <Page ref={page}>
      <header>
        <Figures pulls={pulls} total={data.overview?.total.cost ?? data.current.cost} when={when} />
        {data.combined && <p className="cb-hint">{t('next.pulls.here')}</p>}
        {failed}
      </header>
      <PullList pulls={pulls} chosen={chosen} onChoose={url => setChosen(url === null ? null : { url })} unpriced={unpriced} ways={ways} />
      <TimeCard pulls={pulls} onOpen={show} />
      <div className="cb-halves">
        <RoundsCard rows={pulls.rows} />
        {rest && <RestCard pulls={pulls} rest={rest} here={!!data.combined} guess={isEstimatedCost(rest.total, estimatedPortion(data.current))} block={data.overview} when={when} ways={ways} />}
      </div>
    </Page>
  )
}

function Figures({ pulls, total, when }: { pulls: Pulls; total: number; when: string }) {
  const { rows } = pulls, sums = sumsOf(rows), whole = (n: number) => n.toLocaleString(localeTag())
  const states = sums.states.map(({ state, count }) => counted(`count.${state}`, count)).join(', ')
  const share = sums.cost > 0 && sums.cost <= total ? sums.cost / total : null
  const priceless = t(rows.every(row => row.savingsUSD > 0) ? 'next.sess.free' : 'next.sess.unpriced')
  const figures: Figure[] = addsUp(pulls) ? [
    { name: t('next.pulls.figures.cost'), value: sums.cost > 0 ? moneyText(sums.cost, sums.guess) : priceless, note: share === null ? when : t('next.pulls.figures.cost.share', { share: percentText(share), when }) },
    { name: t('next.pulls.figures.count'), value: whole(rows.length), note: states, more: [pulls.distinctSessions ? counted('figures.from', pulls.distinctSessions) : '', pulls.subagentSessions ? counted('figures.helpers', pulls.subagentSessions) : ''].filter(Boolean).join(' ') },
    sums.reviewed > 0
      ? { name: t('next.pulls.split.after'), value: sums.after === null ? priceless : sums.after > 0 ? moneyText(sums.after, sums.guess) : t('next.pulls.after.nothing'), note: sums.after === null ? counted('pulls', sums.reviewed) : t('next.pulls.figures.after.share', { share: percentText(sums.after / sums.cost) }) }
      : { name: t('next.pulls.split.after'), value: t('next.pulls.figures.after.unknown'), note: t('next.pulls.figures.after.none') },
    ...(sums.reviewed > 0 ? [{ name: t('next.pulls.split.review'), value: sums.review === null ? priceless : moneyText(sums.review, sums.guess), note: counted('figures.review.runs', sums.reviewRuns, { pulls: counted('pulls', sums.reviewed) }) }] : []),
    ...(sums.typical !== null ? [{ name: t('next.pulls.figures.typical'), value: moneyText(sums.typical, sums.guess), note: t('next.pulls.figures.middle', { count: whole(sums.priced) }) }] : []),
    ...(sums.took ? [{ name: t('next.pulls.figures.took'), value: timeText(sums.took.typical), note: t('next.pulls.figures.middle', { count: whole(sums.took.count) }) }] : []),
  ] : [
    { name: t('next.pulls.figures.sessions'), value: moneyText(pulls.distinctCost), note: formatCount(pulls.distinctSessions, 'session') },
    { name: t('next.pulls.figures.count'), value: whole(rows.length), note: states },
  ]
  // Six in a row leave too little room for a long amount.
  return <div className={figures.some(figure => figure.value.length > (figures.length > 4 ? 8 : 10)) ? 'cb-pulls-roomy' : undefined}><FigureList figures={figures} /></div>
}

/** Nothing used, nothing read yet, or nothing that named a pull request: three different things. */
function None({ data, period, range, when }: { data: MenubarPayload; period: Period; range: DateRange | null; when: string }) {
  const reading = data.hydration?.complete === false, known = data.overview?.firstDay ?? null
  const used = data.current.calls > 0 || data.current.cost > 0
  const ever = useEver(used && !reading && !range && period !== 'lifetime')
  if (reading) return <Ghost label={t('next.over.loading')} />
  if (!used) return <header><p className="cb-lead">{t(!known ? 'next.over.nothing.ever' : range && range.to < known ? 'next.over.nothing.before' : 'next.over.nothing.period', known ? { day: plainDay(known) } : undefined)}</p></header>
  return (
    <Card title={t('next.pulls.none', { when })} hint={t('next.pulls.none.how')}>
      {!!ever && <p>{counted('none.ever', ever, { all: t('next.period.lifetime') })}</p>}
    </Card>
  )
}

/** How many there are over all time, asked in the background. */
function useEver(enabled: boolean): number | null {
  const [count, setCount] = useState<number | null>(null)
  useEffect(() => {
    if (!enabled) return
    let gone = false
    const ask = (): Promise<void> => codeburn.getOverview('lifetime', 'all', undefined, undefined, true, undefined, true)
      .then(payload => { if (!gone) setCount(payload.current.pullRequests?.rows.length ?? 0) })
      .catch(problem => { if (!gone && normalizeCliError(problem).kind === 'superseded') return ask() })
    void ask()
    return () => { gone = true }
  }, [enabled])
  return enabled ? count : null
}
