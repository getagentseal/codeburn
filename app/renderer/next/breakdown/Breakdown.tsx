import { useEffect, useState } from 'react'

import { CliErrorPanel } from '../../components/CliErrorPanel'
import { usePolled, type Polled } from '../../hooks/usePolled'
import { t } from '../../i18n'
import { estimatedPortion, formatCompact, formatMoney, isEstimatedCost } from '../../lib/format'
import { codeburn } from '../../lib/ipc'
import { reportMemoKey } from '../../lib/reportMemoKey'
import type { CliError, DateRange, MenubarPayload, Period } from '../../lib/types'
import { FigureList, type Figure } from '../Figures'
import { Segments } from '../frame/Segments'
import { Card, Ghost, Page } from '../overview/Card'
import type { Ways } from '../overview/open'
import { thanText } from '../overview/Overview'
import { comparedOf, trendOf, type Compared } from '../overview/story'
import { percentText, plainDay, whenText } from '../text'
import './breakdown.css'
import { NotesCard, TokensCard, WorkCard } from './Models'
import { Names } from './Names'
import { listOf, offered, topOf, type By } from './rows'
import { nameText, wholeText } from './words'
import { Stale } from '../notices/Trouble'
import { useKept } from '../place'

export type BreakdownProps = {
  /** The page stands where Spend and Models stood, and opens on what that one split by. */
  view: 'spend' | 'models'
  period: Period
  provider: string
  range: DateRange | null
  overview: Polled<MenubarPayload>
  configSource: string | null
  /** The page shows one project. */
  project: boolean
  ready: boolean
  refreshToken: number
  ways: Ways
}

const FIRST = { spend: 'project', models: 'model' } as const

export function BreakdownPage({ view, period, provider, range, overview, configSource, project, ready, refreshToken, ways }: BreakdownProps) {
  const [shown, setShown] = useKept<{ view: typeof view; by: By }>('split', { view, by: FIRST[view] })
  if (shown.view !== view) setShown({ view, by: FIRST[view] })

  const key = reportMemoKey('breakdown', period, provider, range, configSource ?? '')
  const own = usePolled<MenubarPayload>(
    () => codeburn.getBreakdown(period, provider, range ?? undefined, configSource ?? undefined),
    [period, provider, range?.from, range?.to, configSource, refreshToken],
    // A timeout is no permission to start more work.
    { enabled: ready && overview.error?.kind !== 'timeout', memoKey: key },
  )
  const full = own.data?.overview?.breakdown ? own.data : null
  // The next try clears the error while it runs, and nothing is known to be better yet.
  const [failed, setFailed] = useState<{ key: string; error: CliError } | null>(null)
  useEffect(() => { if (own.error) setFailed({ key, error: own.error }) }, [own.error])
  const error = failed?.key === key && !full ? failed.error : null
  // Everything on the page is from one moment: the frame's own numbers stand in only until the full answer is here.
  const data = full ?? overview.data

  if (!data) return overview.error ? <CliErrorPanel error={overview.error} subject={t('common.subject.usage')} /> : <Page><header><div className="cb-ghost"><i /><i /></div></header><Ghosts /></Page>

  const block = data.overview
  const stale = full ? own.error ?? overview.error : overview.error
  const status = stale && <Stale error={stale} />
  if (!block) return <Page>{status && <header>{status}</header>}{error ? <Card title={t('next.over.old.title')} hint={t('next.over.old.hint')} /> : <Ghosts />}</Page>

  const { total, firstDay } = block
  if (total.calls === 0 && total.cost <= 0) {
    const filtered = project || provider !== 'all' || !!configSource
    const why = data.hydration?.complete === false ? 'loading' : !firstDay ? 'nothing.ever' : range && range.to < firstDay ? 'nothing.before' : filtered ? 'nothing.filtered' : 'nothing.period'
    return <Page><header><p className="cb-lead">{t(`next.over.${why}`, firstDay ? { day: plainDay(firstDay) } : undefined)}</p>{status}</header>{why === 'loading' && <Ghosts />}</Page>
  }

  const coming = !full && !error
  const splits = offered(data, { project, tool: provider !== 'all', account: !!configSource, coming })
  const by = splits.includes(shown.by) ? shown.by : splits[0]
  const compared = comparedOf(block, period, range), when = whenText(period, range, firstDay), than = compared ? thanText(compared.than) : ''
  const listing = by && listOf(by, data, compared)
  const down = block.breakdown
  const known = down?.models.reduce((sum, row) => sum + row.cost, 0) ?? 0, lost = known < total.cost * 0.995 ? total.cost - known : 0
  return (
    <Page>
      <header><Figures data={data} compared={compared} than={than} when={when} project={project} />{status}</header>
      {by && (
        <div className="cb-by cb-breakdown-by">
          <span aria-hidden="true">{t('next.over.chart.by')}</span>
          <Segments look="tabs" label={t('next.over.chart.by')} value={by} onChange={next => setShown({ view, by: next })} options={splits.map(value => ({ value, label: t(`next.breakdown.split.${value}`) }))} />
        </div>
      )}
      {listing ? <Names key={by} listing={listing} data={data} block={block} compared={compared} than={than} when={when} ways={ways} coming={coming} missing={error && t(/unknown option/.test(error.message) ? 'next.breakdown.old' : 'next.breakdown.failed', { reason: error.message })} /> : by && <Ghost label={t('next.over.loading')} />}
      {down ? <>
        <TokensCard models={down.models} lost={lost} ways={ways} />
        <div className="cb-halves"><WorkCard work={down.work} lost={lost} ways={ways} /><NotesCard data={data} ways={ways} /></div>
      </> : coming ? <Ghost label={t('next.over.loading')} /> : <NotesCard data={data} ways={ways} />}
    </Page>
  )
}

const Ghosts = () => <><Ghost label={t('next.over.loading')} /><Ghost label={t('next.over.loading')} /></>

/** What was used, and what most of it went to. */
function Figures({ data, compared, than, when, project }: { data: MenubarPayload; compared: Compared | null; than: string; when: string; project: boolean }) {
  const block = data.overview!, { cost, tokens } = block.total, { current } = data
  const estimated = estimatedPortion(current), guess = isEstimatedCost(cost, estimated)
  const trend = compared && trendOf(compared.now.cost, compared.before.cost)
  const by = trend && (trend.kind === 'times' ? wholeText(Math.round(trend.by)) : percentText(trend.by))
  const halves = compared?.than.kind === 'halves' ? 'halves.' : ''
  const figures: Figure[] = [
    cost > 0 ? {
      name: t('next.over.figures.cost'), value: `${guess ? '~' : ''}${formatMoney(cost)}`, ...(guess ? { more: t('next.over.figures.cost.estimated', { amount: formatMoney(estimated) }) } : {}),
      note: trend ? t(`next.over.figures.cost.${halves}${trend.kind}`, { by: by!, than, before: formatMoney(compared.before.cost) }) : when,
    } : { name: t('next.over.tokens'), value: formatCompact(tokens), note: current.unpricedModels?.length ? t('next.over.figures.cost.unknown') : when },
    ...(['project', 'model', 'work', 'branch'] as const).flatMap((by): Figure[] => {
      const top = by === 'project' && project ? null : topOf(block, by)
      return top ? [{ name: t(`next.breakdown.top.${by}`), value: nameText(by, top.name), named: true, note: top.project ? t('next.breakdown.top.of', { project: top.project, share: percentText(top.share) }) : t('next.over.ofCost', { share: percentText(top.share) }) }] : []
    }),
  ]
  return <FigureList figures={figures} />
}
