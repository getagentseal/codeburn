import { useRemote } from '../sync/native'
import { say } from '../sync/labels'
import { cliErrorDisplay } from '../../components/CliErrorPanel'
import { usePolled } from '../../hooks/usePolled'
import { t } from '../../i18n'
import { toUsd } from '../../lib/format'
import { codeburn } from '../../lib/ipc'
import { motionClass } from '../../lib/motion'
import { reportMemoKey } from '../../lib/reportMemoKey'
import type { Period, StatusJson } from '../../lib/types'
import { planSummaries } from '../../sections/Plans'
import { FigureList, type Figure } from '../Figures'
import { useLinesCheck, type LinesCheck } from '../check'
import { Bar } from '../frame/Bar'
import { Again, Stale } from '../notices/Trouble'
import { Card, Ghost, Page } from '../overview/Card'
import { usePlanLooks } from '../overview/side'
import { readPrices } from '../plans/prices'
import { worthOf } from '../plans/rules'
import { shownText } from '../plans/words'
import { addsUp, moneyText } from '../pulls/rules'
import { asOfText, costText, monthName, percentText } from '../text'
import { MergedCard, PlansCard, type Go } from './cards'
import { LinesCard } from './Lines'
import './results.css'
import { didOf, mergedOf, monthOf, type Did, type Merged } from './rules'
import { useResults } from './useResults'
import { whole } from './words'

export type ResultsProps = { period: Period; refreshToken?: number; ready?: boolean; /** Some projects are hidden everywhere. */ filtered?: boolean; onNavigate: Go }

export function ResultsPage({ period, refreshToken = 0, ready = true, filtered = false, onNavigate }: ResultsProps) {
  const { data, error, refresh } = useResults(refreshToken, ready)
  const lines = useLinesCheck()
  const combined = useRemote().some(p => !p.local && p.categories.includes('git') && p.days.some(d => d.rows.some(r => r.kind==='git' && r.analysis)))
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
  const figures = figuresOf(lines, merged.months, did, now, combined)
  const nothing = !combined && data && !data.used && !reading

  return (
    <>
      <Bar title={t('next.results.name')} sub={combined ? say('Git activity across computers', 'Activité Git sur les ordinateurs') : t(filtered ? 'next.results.covers.filtered' : 'next.results.covers')} />
      <div className={motionClass('body', 'section-fade')}>
        <Page>
          {nothing ? <header><p className="cb-lead">{t('next.over.nothing.ever')}</p></header> : <>
            {figures.length > 0 && <header className="cb-results-figures"><FigureList figures={figures} />{error && data && <Stale error={error} />}</header>}
            <LinesCard {...lines} />
            {data ? (
              <div className={merged.months.length || !plansKnown || reading ? 'cb-halves' : 'cb-results-rows'}>
                {reading && !merged.months.length ? <Ghost label={t('next.results.loading')} /> : <MergedCard pulls={pulls} merged={merged} go={onNavigate} />}
                {plansKnown ? <PlansCard months={data.months} did={did} worth={worth} why={why} filtered={filtered} now={now} go={onNavigate} /> : <Ghost label={t('next.over.plans.loading')} />}
              </div>
            ) : error ? <Card title={t('next.results.failed')} hint={cliErrorDisplay(error).message} action={<Again onAgain={refresh} />} />
              : <div className="cb-halves"><Ghost label={t('next.results.loading')} /><Ghost label={t('next.results.loading')} /></div>}
          </>}
        </Page>
      </div>
    </>
  )
}

function figuresOf({ report, at }: LinesCheck, months: Merged[], did: Did | null, now: number, combined: boolean): Figure[] {
  const figures: Figure[] = [], month = monthOf(now)
  if (report?.added) {
    const { added, present } = report
    figures.push({ name: t('next.results.figures.lines') + (combined ? ' · ' + say('This computer','Cet ordinateur') : ''), value: percentText(present / added), note: t('next.results.figures.lines.note', { left: whole(present), all: whole(added), when: asOfText(at) }) })
  }
  const last = months.findLast(one => one.cost !== null), here = months.at(-1), before = months.at(-2)
  if (last) figures.push({ name: t('next.results.figures.cost'), value: moneyText(last.cost!, last.guess), note: t('next.results.figures.cost.note', { month: monthName(last.month) }) })
  if (here) figures.push({ name: t('next.results.figures.merged'), value: whole(here.count), note: before ? t('next.results.figures.merged.before', { month: monthName(month), count: whole(before.count), before: monthName(before.month) }) : t('next.results.figures.merged.month', { month: monthName(month) }) })
  if (did) {
    figures.push({ name: t('next.results.figures.work'), value: costText(toUsd(did.work), did.guess), note: t(did.renewed ? 'next.results.figures.work.renewed' : 'next.results.figures.work.month', { month: monthName(month) }) })
    figures.push({ name: t('next.results.figures.price'), value: shownText(did.price), note: did.rows.length < did.of ? t('next.results.figures.price.some', { count: whole(did.rows.length), all: whole(did.of) }) : t(did.of === 1 ? 'next.plans.figures.pay.one' : 'next.plans.figures.pay.other', { count: whole(did.of) }) })
  }
  return figures
}
