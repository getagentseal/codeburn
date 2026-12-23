import { cliErrorDisplay } from '../../components/CliErrorPanel'
import { usePolled } from '../../hooks/usePolled'
import { t } from '../../i18n'
import { codeburn } from '../../lib/ipc'
import { motionClass } from '../../lib/motion'
import { reportMemoKey } from '../../lib/reportMemoKey'
import type { Period, StatusJson } from '../../lib/types'
import { planSummaries } from '../../sections/Plans'
import { FigureList, type Figure } from '../Figures'
import { Bar } from '../frame/Bar'
import { Card, Ghost, Page } from '../overview/Card'
import { usePlanLooks } from '../overview/side'
import { readPrices } from '../plans/prices'
import { worthOf } from '../plans/rules'
import { shownText } from '../plans/words'
import { addsUp, moneyText } from '../pulls/rules'
import { monthName, percentText } from '../text'
import { MergedCard, PlansCard, type Go } from './cards'
import { LinesCard } from './Lines'
import './results.css'
import { didOf, mergedOf, monthOf, type Did, type Merged } from './rules'
import { useLines, useResults, type Checked } from './useResults'
import { momentOf, whole } from './words'

export type ResultsProps = { period: Period; refreshToken?: number; ready?: boolean; /** Some projects are hidden everywhere. */ filtered?: boolean; onNavigate: Go }

export function ResultsPage({ period, refreshToken = 0, ready = true, filtered = false, onNavigate }: ResultsProps) {
  const { data, error, refresh } = useResults(refreshToken, ready)
  const lines = useLines(refreshToken)
  // The same reads as on the Plans page, so that both say the same.
  const amounts = usePolled<StatusJson>(() => codeburn.getPlans(period), [period, refreshToken], { enabled: ready, memoKey: reportMemoKey('plans', period) })
  const status = amounts.data
  const looks = usePlanLooks(new Set([...Object.keys(status?.month.tools ?? {}), ...(status ? planSummaries(status) : []).map(plan => plan.provider as string)]), refreshToken)

  const now = Date.now()
  const plansKnown = looks !== null && (status !== null || amounts.error !== null)
  const worth = plansKnown ? worthOf(looks === 'failed' ? [] : looks, status, readPrices(), now) : []
  const did = didOf(worth, now)
  const why = looks === 'failed' ? t('next.results.plans.unread') : !status ? t('next.plans.money.failed') : t(!worth.length ? 'next.results.plans.without' : worth.some(row => row.missing === 'price') ? 'next.results.plans.priceless' : 'next.results.plans.idle')
  const pulls = data?.pullRequests ?? null, merged = mergedOf(pulls && addsUp(pulls) ? pulls.rows : [], now)
  const reading = data?.hydration?.complete === false
  const figures = figuresOf(lines.checked ?? null, merged.months, did, now)
  const nothing = data && !data.used && !reading

  return (
    <>
      <Bar title={t('next.results.name')} sub={t(filtered ? 'next.results.covers.filtered' : 'next.results.covers')} />
      <div className={motionClass('body', 'section-fade')}>
        <Page>
          {nothing ? <header><p className="cb-lead">{t('next.over.nothing.ever')}</p></header> : <>
            {figures.length > 0 && <header className="cb-results-figures"><FigureList figures={figures} />{error && data && <p className="cb-hint" role="status">{t('shell.stale.refreshFailed')} · {cliErrorDisplay(error).message}</p>}</header>}
            <LinesCard {...lines} />
            {data ? (
              <div className={merged.months.length || !plansKnown || reading ? 'cb-halves' : 'cb-results-rows'}>
                {reading && !merged.months.length ? <Ghost label={t('next.results.loading')} /> : <MergedCard pulls={pulls} merged={merged} go={onNavigate} />}
                {plansKnown ? <PlansCard months={data.months} did={did} worth={worth} why={why} filtered={filtered} now={now} go={onNavigate} /> : <Ghost label={t('next.over.plans.loading')} />}
              </div>
            ) : error ? <Card title={t('next.results.failed')} hint={cliErrorDisplay(error).message} action={<button type="button" className="cb-button plain" onClick={refresh}>{t('next.plans.again')}</button>} />
              : <div className="cb-halves"><Ghost label={t('next.results.loading')} /><Ghost label={t('next.results.loading')} /></div>}
          </>}
        </Page>
      </div>
    </>
  )
}

function figuresOf(checked: Checked | null, months: Merged[], did: Did | null, now: number): Figure[] {
  const figures: Figure[] = [], month = monthOf(now)
  if (checked?.report.added) {
    const { added, present } = checked.report
    figures.push({ name: t('next.results.figures.lines'), value: percentText(present / added), note: t('next.results.figures.lines.note', { left: whole(present), all: whole(added), when: momentOf(checked.at) }) })
  }
  const last = months.findLast(one => one.cost !== null), here = months.at(-1), before = months.at(-2)
  if (last) figures.push({ name: t('next.results.figures.cost'), value: moneyText(last.cost!, last.guess), note: t('next.results.figures.cost.note', { month: monthName(last.month) }) })
  if (here) figures.push({ name: t('next.results.figures.merged'), value: whole(here.count), note: before ? t('next.results.figures.merged.before', { month: monthName(month), count: whole(before.count), before: monthName(before.month) }) : t('next.plans.figures.month', { month: monthName(month) }) })
  if (did) {
    figures.push({ name: t('next.results.figures.work'), value: `${did.guess ? '~' : ''}${shownText(did.work)}`, note: t(did.renewed ? 'next.results.figures.work.renewed' : 'next.results.figures.work.month', { month: monthName(month) }) })
    figures.push({ name: t('next.results.figures.price'), value: shownText(did.price), note: did.rows.length < did.of ? t('next.results.figures.price.some', { count: whole(did.rows.length), all: whole(did.of) }) : t(did.of === 1 ? 'next.plans.figures.pay.one' : 'next.plans.figures.pay.other', { count: whole(did.of) }) })
  }
  return figures
}
