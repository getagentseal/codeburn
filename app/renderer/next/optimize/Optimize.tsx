import { History } from '../sync/History'
import {datesOf,useRemote} from '../sync/native'
import {say} from '../sync/labels'
import {formatMoney as syncMoney} from '../../lib/format'
import { useMemo, type ReactNode } from 'react'

import { cliErrorDisplay, CliErrorPanel } from '../../components/CliErrorPanel'
import { type Polled, usePolled } from '../../hooks/usePolled'
import { t } from '../../i18n'
import { estimatedPortion, formatMoney, isEstimatedCost, leastMoney } from '../../lib/format'
import { sessionFilters } from '../../lib/investigation'
import { codeburn } from '../../lib/ipc'
import { providerLabel } from '../../lib/providers'
import { reportMemoKey } from '../../lib/reportMemoKey'
import { formatStepDuration } from '../../lib/story'
import type { ActReportJson, DateRange, MenubarPayload, OptimizeJsonReport, Period, SessionDrillRow } from '../../lib/types'
import { sessionRowKey } from '../../sections/Sessions'
import { useCheck } from '../check'
import { type Figure, FigureList } from '../Figures'
import { Card, Ghost, GhostLines, Page } from '../overview/Card'
import type { Ways } from '../overview/open'
import { nameOf } from '../sessions/rows'
import { costText, percentText } from '../text'
import { CheaperCard, FilesCard, FixesCard, ReworkCard } from './cards'
import { findingName, Findings, guess } from './Findings'
import { Shipped } from './Shipped'
import { changedAgain, fixesOf, groupsOf, type Listed, listedIn, roughIn } from './story'
import './optimize.css'
import { Again, Stale } from '../notices/Trouble'

const ACT_SLOW_MS = 5 * 60_000

export type OptimizeProps = {
  period: Period
  provider: string
  range: DateRange | null
  overview: Polled<MenubarPayload>
  refreshToken: number
  ready: boolean
  /** The Claude account the report is limited to. */
  account: string | null
  covers: ReactNode
  /** Why there is nothing, when there is nothing. */
  nothing: string
  ways: Ways
}

/** The sessions the findings and the check name by their ids. */
export type SessionWays = { listed: Listed; nameOf: (row: SessionDrillRow) => string; open: (row: SessionDrillRow) => void; reading: boolean; unnamed: string }

export function OptimizePage({ period, provider, range, overview, refreshToken, ready, account, covers, nothing, ways }: OptimizeProps) {
  const dates=datesOf(period,range)
  const reports = useRemote()
  const trends = <History reports={reports} kind="archive" findingName={findingName} />
  const shared=reports.filter(p=>!p.local&&p.categories.includes('optimize')).flatMap(p=>p.days.filter(d=>d.date>=dates.from&&d.date<=dates.to).flatMap(d=>d.rows.filter(r=>r.kind==='optimize').map(r=><p key={p.id+d.date+r.name}>{p.name} · {d.date} · {r.name} · {syncMoney(r.savingsUSD)}</p>)))
  const remoteFindings=shared.length>0&&<Card title={say('Shared savings estimates','Économies estimées sur les autres appareils')} hint={say('Actions apply locally only','Les actions s’appliquent uniquement sur ce Mac')}>{shared}</Card>
  const { data } = overview
  const found = usePolled<OptimizeJsonReport>(
    () => codeburn.getOptimizeReport(period, provider, range ?? undefined, false, account),
    [period, provider, account, range?.from, range?.to, refreshToken],
    { enabled: ready, memoKey: reportMemoKey('optimize', period, provider, range, account ?? '') },
  )
  const report = found.data
  const check = useCheck(period, provider, range)
  const list = usePolled(
    () => range ? codeburn.getSessions(period, provider, range) : codeburn.getSessions(period, provider),
    [period, provider, range?.from, range?.to, refreshToken],
    { enabled: ready && (!!check.report || !!report?.findings.some(finding => finding.sessions?.length)), memoKey: reportMemoKey('sessions', period, provider, range) },
  )
  const act = usePolled<ActReportJson>(() => codeburn.getActReport(), [refreshToken], { enabled: ready && !!report?.appliedFixes?.length, memoKey: 'overview-act', cadence: { slowMs: ACT_SLOW_MS } })
  const tools = data?.overview?.splits.tool.rows
  const sessions = useMemo((): SessionWays => {
    const toolName = (id: string) => tools?.find(tool => tool.key === id)?.name ?? providerLabel(id)
    return { listed: listedIn(list.data), nameOf: row => nameOf(row, toolName), open: row => ways.sessions(sessionFilters(row), sessionRowKey(row)), reading: !list.data && !list.error, unnamed: t(list.data ? 'next.optimize.where.unlisted' : 'next.optimize.where.unread') }
  }, [list.data, list.error, tools, ways])

  if (!data) return overview.error ? <CliErrorPanel error={overview.error} subject={t('common.subject.usage')} /> : <Page><header><GhostLines count={2} /></header><Ghosts /></Page>

  const { current } = data
  const fixes = report?.appliedFixes && fixesOf(report.appliedFixes, act.data ?? null)
  const saved = fixes?.length ? act.data?.totals?.realizedCostUSD ?? 0 : 0
  const fixesCard = fixes && <FixesCard fixes={fixes} act={act.data ?? (act.error ? null : undefined)} />
  const files = report?.topReworkedFiles ?? current.topReworkedFiles ?? []
  const stale = overview.error ?? (report && found.error)
  if (current.calls === 0 && current.cost <= 0) {
    const reading = data.hydration?.complete === false
    return (
      <Page>
        {trends}
        {remoteFindings}
        <header><p className="cb-lead">{nothing}</p>{covers}</header>
        {!reading && !!fixes?.length && fixesCard}
      </Page>
    )
  }
  const guessed = isEstimatedCost(data.overview?.total.cost ?? current.cost, estimatedPortion(current))
  const figures = figuresOf(guessed, report, current, data.overview?.total.editTurns, saved, !!fixes && roughIn(fixes))
  return (
    <Page guess={guessed}>
      <header>
        {figures.length > 0 && <FigureList figures={figures} />}
        {covers}
        {list.error && !list.data && <p className="cb-hint" role="status">{t('next.optimize.names.failed', { reason: cliErrorDisplay(list.error).message })}</p>}
        {stale && <Stale error={stale} />}
      </header>
      {trends}
      {report ? <Findings report={report} sessions={sessions} />
        : found.error ? <Card title={t('next.optimize.finds.failed')} hint={cliErrorDisplay(found.error).message} action={<Again onAgain={found.refresh} />} />
          : <Ghost label={t('next.optimize.finds.loading')} />}
      {remoteFindings}
      <Shipped key={reportMemoKey('yield', period, provider, range)} check={check} block={data.overview} sessions={sessions} lifetime={period === 'lifetime' && !range}>
        <>
          {current.retryTax.totalUSD >= 0.005 && <ReworkCard current={current} ways={ways} />}
          {changedAgain(files).length > 0 && <FilesCard files={files} />}
        </>
        <>
          {fixesCard}
          {current.routingWaste.totalSavingsUSD >= 0.005 && <CheaperCard routing={current.routingWaste} ways={ways} />}
        </>
      </Shipped>
    </Page>
  )
}

function Ghosts() {
  const label = t('next.over.loading')
  return <><Ghost label={label} /><Ghost wide="three" label={label} /><Ghost wide="three" label={label} /></>
}

function figuresOf(guessed: boolean, report: OptimizeJsonReport | null, { cost, retryTax, workflow, unpricedModels }: MenubarPayload['current'], edits: number | undefined, saved: number, rough: boolean): Figure[] {
  const top = report && groupsOf(report.findings.filter(finding => finding.estimatedSavingsUSD > 0))[0]?.findings[0]
  const { totalUSD } = retryTax
  return [
    ...(top ? [{ name: t('next.optimize.figures.largest'), value: top.estimatedSavingsUSD < 0.005 ? `<${leastMoney()}` : guess(top.estimatedSavingsUSD), note: findingName(top.id, top.title) }] : []),
    ...(cost > 0 ? [{ name: t('next.optimize.figures.rework'), value: costText(totalUSD, guessed), note: totalUSD > 0 ? t('next.over.ofCost', { share: percentText(totalUSD / cost) }) : edits === 0 ? t('next.optimize.figures.rework.none') : unpricedModels?.length ? t('next.optimize.rework.unpriced') : '' }] : []),
    ...(workflow && workflow.correctionRate !== null ? [{ name: t('next.optimize.figures.corrected'), value: workflow.corrections ? percentText(workflow.correctionRate) : '0', note: t(workflow.corrections ? 'next.optimize.figures.corrected.of' : 'next.optimize.figures.corrected.none'), more: t('next.optimize.figures.corrected.how') }] : []),
    ...(workflow?.medianPromptToFirstEditMs ? [{ name: t('next.optimize.figures.first'), value: formatStepDuration(workflow.medianPromptToFirstEditMs), note: t('next.optimize.figures.first.note') }] : []),
    ...(saved >= 0.005 ? [{ name: t('next.optimize.figures.saved'), value: `~${formatMoney(saved)}`, note: t(rough ? 'next.optimize.figures.saved.rough' : 'next.optimize.figures.saved.note') }] : []),
  ]
}
