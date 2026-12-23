import { useMemo, type ReactNode } from 'react'

import { CliErrorPanel } from '../../components/CliErrorPanel'
import { type Polled, usePolled } from '../../hooks/usePolled'
import { useYieldOnRequest } from '../../hooks/useYieldOnRequest'
import { t } from '../../i18n'
import { formatMoney } from '../../lib/format'
import { sessionFilters } from '../../lib/investigation'
import { codeburn } from '../../lib/ipc'
import { providerLabel } from '../../lib/providers'
import { reportMemoKey } from '../../lib/reportMemoKey'
import { formatStepDuration } from '../../lib/story'
import type { ActReportJson, DateRange, MenubarPayload, OptimizeJsonReport, Period, Scope, SessionDrillRow } from '../../lib/types'
import { sessionRowKey } from '../../sections/Sessions'
import { type Figure, FigureList } from '../Figures'
import { Card, Ghost, Page } from '../overview/Card'
import type { Ways } from '../overview/open'
import { nameOf } from '../sessions/rows'
import { percentText, plainDay } from '../text'
import { CheaperCard, FilesCard, FixesCard, ReworkCard } from './cards'
import { findingName, Findings, guess } from './Findings'
import { Shipped, useCheck } from './Shipped'
import { changedAgain, fixesOf, groupsOf, type Listed, listedIn, roughIn } from './story'
import './optimize.css'
import { Stale } from '../notices/Trouble'

const ACT_SLOW_MS = 5 * 60_000

export type OptimizeProps = {
  period: Period
  provider: string
  range: DateRange | null
  overview: Polled<MenubarPayload>
  refreshToken: number
  ready: boolean
  configSource: string | null
  /** The account the report itself is limited to. An older tool can't. */
  account: string | null
  covers: ReactNode
  scope: Scope
  ways: Ways
}

/** The sessions the findings and the check name by their ids. */
export type SessionWays = { listed: Listed; nameOf: (row: SessionDrillRow) => string; open: (row: SessionDrillRow) => void; reading: boolean; unnamed: string }

export function OptimizePage({ period, provider, range, overview, refreshToken, ready, configSource, account, covers, scope, ways }: OptimizeProps) {
  const { data } = overview
  const found = usePolled<OptimizeJsonReport>(
    () => codeburn.getOptimizeReport(period, provider, range ?? undefined, false, account),
    [period, provider, account, range?.from, range?.to, refreshToken],
    { enabled: ready, memoKey: reportMemoKey('optimize', period, provider, range, account ?? '') },
  )
  const report = found.data
  const outcome = useYieldOnRequest(period, provider, range)
  const check = useCheck(outcome, period, provider, range, refreshToken)
  const list = usePolled(
    () => range ? codeburn.getSessions(period, provider, range) : codeburn.getSessions(period, provider),
    [period, provider, range?.from, range?.to, refreshToken],
    { enabled: ready && (!!check || !!report?.findings.some(finding => finding.sessions?.length)), memoKey: reportMemoKey('sessions', period, provider, range) },
  )
  const act = usePolled<ActReportJson>(() => codeburn.getActReport(), [refreshToken], { enabled: ready && !!report?.appliedFixes?.length, memoKey: 'overview-act', cadence: { slowMs: ACT_SLOW_MS } })
  const tools = data?.overview?.splits.tool.rows
  const sessions = useMemo((): SessionWays => {
    const toolName = (id: string) => tools?.find(tool => tool.key === id)?.name ?? providerLabel(id)
    return { listed: listedIn(list.data), nameOf: row => nameOf(row, toolName), open: row => ways.sessions(sessionFilters(row), sessionRowKey(row)), reading: !list.data && !list.error, unnamed: t(list.data ? 'next.optimize.where.unlisted' : 'next.optimize.where.unread') }
  }, [list.data, list.error, tools, ways])

  if (!data) return overview.error ? <CliErrorPanel error={overview.error} subject={t('common.subject.usage')} /> : <Page><header><div className="cb-ghost"><i /><i /></div></header><Ghosts /></Page>

  const { current } = data, known = data.overview?.firstDay ?? null
  const fixes = report?.appliedFixes && fixesOf(report.appliedFixes, act.data ?? null)
  const saved = fixes?.length ? act.data?.totals?.realizedCostUSD ?? 0 : 0
  const fixesCard = fixes && <FixesCard fixes={fixes} act={act.data ?? (act.error ? null : undefined)} />
  const files = report?.topReworkedFiles ?? current.topReworkedFiles ?? []
  const stale = overview.error ?? (report && found.error)
  if (current.calls === 0 && current.cost <= 0) {
    const reading = data.hydration?.complete === false
    return (
      <Page>
        <header><p className="cb-lead">{t(reading ? 'next.over.loading' : !known ? 'next.over.nothing.ever' : range && range.to < known ? 'next.over.nothing.before' : provider !== 'all' || configSource ? 'next.over.nothing.filtered' : 'next.over.nothing.period', known ? { day: plainDay(known) } : undefined)}</p></header>
        {!reading && !!fixes?.length && fixesCard}
      </Page>
    )
  }
  const figures = figuresOf(report, current, data.overview?.total.editTurns, saved, !!fixes && roughIn(fixes))
  return (
    <Page>
      <header>
        {figures.length > 0 && <FigureList figures={figures} />}
        {scope === 'combined' && <p className="cb-hint">{t('next.optimize.thisComputer')}</p>}
        {covers}
        {list.error && !list.data && <p className="cb-hint" role="status">{t('next.optimize.names.failed', { reason: list.error.message })}</p>}
        {stale && <Stale error={stale} />}
      </header>
      {report ? <Findings report={report} sessions={sessions} />
        : found.error ? <Card className="cb-optimize-alone" title={t('next.optimize.finds.failed')} hint={found.error.message} action={<button type="button" className="cb-button plain" onClick={() => found.refresh()}>{t('next.optimize.again')}</button>} />
          : <Ghost label={t('next.optimize.finds.loading')} />}
      <Shipped key={reportMemoKey('yield', period, provider, range)} outcome={outcome} check={check} block={data.overview} sessions={sessions} lifetime={period === 'lifetime' && !range} />
      <div className="cb-halves">
        {current.retryTax.totalUSD >= 0.005 && <ReworkCard current={current} ways={ways} />}
        {fixesCard}
      </div>
      <div className="cb-halves">
        {changedAgain(files).length > 0 && <FilesCard files={files} />}
        {current.routingWaste.totalSavingsUSD >= 0.005 && <CheaperCard routing={current.routingWaste} ways={ways} />}
      </div>
    </Page>
  )
}

function Ghosts() {
  const label = t('next.over.loading')
  return <><Ghost label={label} /><Ghost wide="three" label={label} /><Ghost wide="three" label={label} /></>
}

function figuresOf(report: OptimizeJsonReport | null, { cost, retryTax, workflow, unpricedModels }: MenubarPayload['current'], edits: number | undefined, saved: number, rough: boolean): Figure[] {
  const top = report && groupsOf(report.findings.filter(finding => finding.estimatedSavingsUSD > 0))[0]?.findings[0]
  const { totalUSD } = retryTax
  return [
    ...(top ? [{ name: t('next.optimize.figures.largest'), value: top.estimatedSavingsUSD < 0.005 ? `<${formatMoney(0.01)}` : guess(top.estimatedSavingsUSD), note: findingName(top.id, top.title) }] : []),
    ...(cost > 0 ? [{ name: t('next.optimize.figures.rework'), value: formatMoney(totalUSD), note: totalUSD > 0 ? t('next.over.ofCost', { share: percentText(totalUSD / cost) }) : edits === 0 ? t('next.optimize.figures.rework.none') : unpricedModels?.length ? t('next.optimize.rework.unpriced') : '' }] : []),
    ...(workflow && workflow.correctionRate !== null ? [{ name: t('next.optimize.figures.corrected'), value: workflow.corrections ? percentText(workflow.correctionRate) : '0', note: t(workflow.corrections ? 'next.optimize.figures.corrected.of' : 'next.optimize.figures.corrected.none'), more: t('next.optimize.figures.corrected.how') }] : []),
    ...(workflow && workflow.medianTimeToFirstEditMs !== null ? [{ name: t('next.optimize.figures.first'), value: formatStepDuration(workflow.medianTimeToFirstEditMs), note: t('next.optimize.figures.first.note') }] : []),
    ...(saved >= 0.005 ? [{ name: t('next.optimize.figures.saved'), value: `~${formatMoney(saved)}`, note: t(rough ? 'next.optimize.figures.saved.rough' : 'next.optimize.figures.saved.note') }] : []),
  ]
}
