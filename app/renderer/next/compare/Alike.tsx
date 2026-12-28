import {samples} from '../sync/observations'
import {useRemote,datesOf} from '../sync/native'
import { useMemo } from 'react'

import { cliErrorDisplay } from '../../components/CliErrorPanel'
import { usePolled } from '../../hooks/usePolled'
import { localeTag, t } from '../../i18n'
import { applyVolumeBand, computeBandCohortStats, linearPercentile, type VolumeBand } from '../../lib/cohortStats'
import { activeRate, formatCompact, formatCount, shortenProjectPath } from '../../lib/format'
import { sessionFilters } from '../../lib/investigation'
import { codeburn } from '../../lib/ipc'
import { localDateKey } from '../../lib/period'
import { reportMemoKey } from '../../lib/reportMemoKey'
import type { CohortComparisonReport, CohortFacets, CohortModelReport, CohortObservation, CohortStats, ComparePrompts, DateRange, Period } from '../../lib/types'
import { sessionRowKey } from '../../sections/Sessions'
import { kindOfWork } from '../names'
import { useCut } from '../More'
import { Card, GhostLines } from '../overview/Card'
import type { Ways } from '../overview/open'
import { percentText, shortDay } from '../text'
import { Shares } from './charts'
import { amountText, cheaper, COLORS, ENOUGH_SESSIONS, sessionName, SIDES, sum, timesScale, type Pair } from './pair'
import { placeNames } from './days'
import { Stale } from '../notices/Trouble'
import { useKept } from '../place'

const SIZES = ['small', 'medium', 'large'] as const
type Size = typeof SIZES[number]
const SHOWN = 8
const POINTS = [0.25, 0.5, 0.75, 0.9]

/** The context of the edits of both models, cut into three groups with as many edits in each. Null when it has fewer than three sizes. */
export function sizesOf(observations: CohortObservation[]): Record<Size, VolumeBand> | null {
  const all = observations.filter(edit => edit.tokensReported).map(edit => edit.contextProxyTokens).sort((a, b) => a - b)
  const [low, high] = [1 / 3, 2 / 3].map(part => Math.round(linearPercentile(all, part) ?? 0)) as [number, number]
  if (!(low < high && high < (all.at(-1) ?? 0))) return null
  const band = (min: number | null, max: number | null): VolumeBand => ({ measure: 'contextProxy', min, max })
  return { small: band(null, low), medium: band(low + 1, high), large: band(high + 1, null) }
}

/** Edits of one session, for the list behind the numbers. */
export type EditSession = { key: string; sessionId: string; provider: string; project: string; edits: number; cost: number; unpriced: number; day: string }

export function sessionsBehind(edits: CohortObservation[]): EditSession[] {
  const found = new Map<string, EditSession>()
  for (const edit of edits) {
    const key = sessionRowKey(edit), row = found.get(key) ?? { key, sessionId: edit.sessionId, provider: edit.provider, project: edit.project, edits: 0, cost: 0, unpriced: 0, day: localDateKey(new Date(edit.timestamp)) }
    row.edits++
    if (edit.costKnown) row.cost += edit.costUSD
    else row.unpriced++
    found.set(key, row)
  }
  return [...found.values()].sort((a, b) => b.cost - a.cost || b.edits - a.edits)
}

type AlikeProps = {
  pair: Pair<string>
  names: Pair<string>
  period: Period
  provider: string
  account: string | null
  range: DateRange | null
  refreshToken: number
  /** Where the names of the sessions are. */
  sessions: ComparePrompts['sessions'] | undefined
  toolName: (id: string) => string
  ways: Ways
}

/** Only edits that are alike: one project, one kind of work, one size. Read when it is opened. */
export function Alike(props: AlikeProps) {
  const [open, setOpen] = useKept('alike', false)
  return (
    <Card title={t('next.compare.alike')} hint={t('next.compare.alike.hint')} action={<button type="button" className="cb-link" aria-expanded={open} onClick={() => setOpen(!open)}>{t(open ? 'next.compare.alike.hide' : 'next.compare.alike.show')}</button>}>
      {open && <Groups {...props} />}
    </Card>
  )
}

function Groups({ pair, names, period, provider, account, range, refreshToken, sessions, toolName, ways }: AlikeProps) {
  const [project, setProject] = useKept('alike.project', ''), [category, setCategory] = useKept('alike.work', ''), [size, setSize] = useKept<Size | ''>('alike.size', '')
  const reports=useRemote(),dates=datesOf(period,range)
  const shared=useMemo(()=>samples(reports,dates,pair),[reports,dates.from,dates.to,pair.a,pair.b])
  const localFacets = usePolled<CohortFacets>(
    () => codeburn.getCompareCohortModels(period, provider, range ?? undefined, false, account),
    [period, provider, account, range?.from, range?.to, refreshToken],
    { enabled: !shared, memoKey: reportMemoKey('cohortmodels-v2', period, provider, range, account ?? '') },
  )
  // A project that is gone in these days would find nothing, and nobody could see why.
  const facets=shared?{data:shared.facets,error:null}:localFacets
  const where = facets.data?.projects.some(({ id }) => id === project) ? project : ''
  const report = usePolled<CohortComparisonReport>(
    () => codeburn.getCompareCohort(period, provider, pair.a, pair.b, range ?? undefined, where ? [where] : undefined, category || undefined, false, account),
    [period, provider, account, pair.a, pair.b, range?.from, range?.to, where, category, refreshToken],
    { enabled: !shared, memoKey: reportMemoKey('cohort-v2', period, provider, range, JSON.stringify([pair.a, pair.b, where, category, account])) },
  )
  const data=shared?shared.cohort(where,category):report.data, error=shared?null:report.error??facets.error
  const sizes = useMemo(() => data && sizesOf([...data.modelA.observations, ...data.modelB.observations]), [data])
  const places = useMemo(() => placeNames((facets.data?.projects ?? []).map(({ id }) => id), shortenProjectPath), [facets.data])
  const only = sizes && size ? size : ''
  const band = (which: Size) => { const { min, max } = sizes![which]; return t(`next.compare.alike.size.${which}`, { min: formatCompact(min ?? 0), max: formatCompact(max ?? 0) }) }
  return <>
    <div className="cb-tools">
      <select className="cb-select" aria-label={t('next.over.split.project')} value={where} onChange={event => setProject(event.target.value)}>
        <option value="">{t('next.compare.alike.projects')}</option>
        {facets.data?.projects.map(({ id }) => <option key={id} value={id}>{places.get(id)}</option>)}
      </select>
      <select className="cb-select" aria-label={t('next.over.split.work')} value={category} onChange={event => setCategory(event.target.value)}>
        <option value="">{t('next.compare.alike.kinds')}</option>
        {facets.data?.categories.map(({ id, label }) => <option key={id} value={id}>{kindOfWork(label)}</option>)}
      </select>
      <select className="cb-select" aria-label={t('next.compare.alike.size')} value={only} disabled={!sizes} onChange={event => setSize(event.target.value as Size | '')}>
        <option value="">{t('next.compare.alike.size.any')}</option>
        {sizes && SIZES.map(which => <option key={which} value={which}>{band(which)}</option>)}
      </select>
    </div>
    {error && (data ? <Stale error={error} className="cb-compare-old" /> : <p className="cb-hint cb-compare-old" role="status">{cliErrorDisplay(error).message}</p>)}
    {data ? <Group data={data} band={only && sizes ? sizes[only] : null} names={names} sessions={sessions} toolName={toolName} places={places} ways={ways} />
      : !error && <GhostLines label={t('next.over.loading')} />}
  </>
}

function Group({ data, band, names, sessions, toolName, places, ways }: { data: CohortComparisonReport; band: VolumeBand | null; names: Pair<string>; sessions: ComparePrompts['sessions'] | undefined; toolName: (id: string) => string; places: Map<string, string>; ways: Ways }) {
  const side = (model: CohortModelReport) => {
    // What a helper did is part of the session that started it, as in the sessions list.
    const { kept, outsideBand, missingMeasure } = applyVolumeBand(model.observations.map(edit => ({ ...edit, ...edit.listed })), band)
    return { model, kept, outsideBand, missingMeasure, stats: { ...(band ? computeBandCohortStats(model.model, kept) : model.stats), distinctSessionCount: sessionsBehind(kept).length } }
  }
  const both = { a: side(data.modelA), b: side(data.modelB) }, list = SIDES.map(which => both[which])
  const { a, b } = both, enough = list.every(({ stats }) => stats.distinctSessionCount >= ENOUGH_SESSIONS && stats.costMedian !== null)
  const better = enough ? cheaper(a.stats.costMedian!, b.stats.costMedian!) : null
  const title = !enough ? t('next.compare.alike.thin', { a: formatCount(a.stats.distinctSessionCount, 'session'), b: formatCount(b.stats.distinctSessionCount, 'session') })
    : better === 'close' ? t('next.compare.alike.close', { a: amountText(a.stats.costMedian!), b: amountText(b.stats.costMedian!) })
      : t('next.compare.alike.better', { model: names[better!], low: amountText(both[better!].stats.costMedian!), high: amountText(both[better === 'a' ? 'b' : 'a'].stats.costMedian!) })

  const costs = { a: known(a.kept), b: known(b.kept) }
  const scale = timesScale([...costs.a, ...costs.b], activeRate())
  const money = (cost: number | null) => cost === null ? t('next.compare.none') : amountText(cost)
  const count = (n: number | null) => n === null ? t('next.compare.none') : formatCompact(n)
  const rows: Array<[key: string, of: (stats: CohortStats) => string]> = [
    ['edits', stats => stats.observationCount.toLocaleString(localeTag())],
    ['sessions', stats => stats.distinctSessionCount.toLocaleString(localeTag())],
    ['typical', stats => money(stats.costMedian)],
    ['average', stats => money(stats.costMean)],
    ['most', stats => money(stats.costP90)],
    ['clean', stats => stats.oneShotRate === null ? t('next.compare.none') : percentText(stats.oneShotRate / 100)],
    ['retries', stats => stats.retryRate === null ? t('next.compare.none') : (stats.retryRate * 100).toLocaleString(localeTag(), { maximumFractionDigits: 1 })],
    ['output', stats => count(stats.volume.outputMedian)],
    ['input', stats => count(stats.volume.inputMedian)],
    ['context', stats => count(stats.volume.contextProxyMedian)],
  ]
  const total = (of: (one: typeof a) => number) => sum(list, of)
  // The same list stands on both.
  const { multiModelTurnCount: mixed, combinedMultiModelCostUSD: mixedCost } = data.modelA.exclusions
  const notes = [
    mixed > 0 && t('next.compare.alike.out.mixed', { edits: formatCount(mixed, 'edit'), amount: amountText(mixedCost) }),
    total(({ stats }) => stats.unknownCostCount) > 0 && t('next.compare.alike.out.unpriced', { edits: formatCount(total(({ stats }) => stats.unknownCostCount), 'edit') }),
    total(({ outsideBand }) => outsideBand) > 0 && t('next.compare.alike.out.size', { edits: formatCount(total(({ outsideBand }) => outsideBand), 'edit') }),
    total(({ missingMeasure }) => missingMeasure) > 0 && t('next.compare.alike.out.tokens', { edits: formatCount(total(({ missingMeasure }) => missingMeasure), 'edit') }),
  ].filter(Boolean)
  const behind = SIDES.flatMap(which => sessionsBehind(both[which].kept).map(row => ({ ...row, side: which }))).sort((x, y) => y.cost - x.cost || y.edits - x.edits)
  const [shown, more] = useCut('alike.all', behind, SHOWN)
  const named = (row: EditSession) => {
    const found = SIDES.flatMap(which => sessions?.[which].list ?? []).find(session => session.sessionId === row.sessionId && session.provider === row.provider)
    return { name: sessionName(found ?? { sessionId: row.sessionId, provider: row.provider, place: places.get(row.project) ?? shortenProjectPath(row.project, 1) }, toolName), place: found?.place ?? places.get(row.project) ?? shortenProjectPath(row.project, 1) }
  }
  if (total(({ kept }) => kept.length) === 0) return <p className="cb-empty">{t('next.compare.alike.nothing')}</p>
  return <>
    <h3 className="cb-h cb-compare-pair">{title}</h3>
    <div className="cb-split">
      {scale && (
        <div>
          <Shares
            label={t('next.compare.alike.chart')} ticks={scale.ticks} shares={[0, 0.5, 1].map(share => ({ at: share, text: percentText(share) }))}
            spreads={SIDES.map(which => ({
              key: which, color: COLORS[which], values: costs[which].map(scale.at),
              marks: both[which].stats.distinctSessionCount < ENOUGH_SESSIONS ? [] : POINTS.map(share => {
                const cost = linearPercentile(costs[which], share) ?? 0, text = t('next.compare.alike.point', { share: percentText(share), model: names[which], amount: amountText(cost) })
                return { key: String(share), at: scale.at(cost), share, label: text, tip: () => ({ name: names[which], amount: amountText(cost), note: text }) }
              }),
            }))}
          />
          <p className="cb-hint cb-compare-under">{t('next.compare.alike.chart')}</p>
        </div>
      )}
      <div><table className="cb-table cb-compare-both" aria-label={t('next.compare.alike')}>
        <thead><tr><th scope="col">{t('next.compare.alike.one')}</th>{SIDES.map(which => <th key={which} scope="col" className="r"><i className="cb-dot round" style={{ '--c': COLORS[which] }} /> <span className="cb-cut">{names[which]}</span></th>)}</tr></thead>
        <tbody>{rows.map(([key, of]) => <tr key={key}><td>{t(`next.compare.alike.${key}`)}</td>{SIDES.map(which => <td key={which} className="r">{of(both[which].stats)}</td>)}</tr>)}</tbody>
      </table></div>
    </div>
    {notes.length > 0 && <p className="cb-hint cb-below">{notes.join(' ')}</p>}
    <details className="cb-more cb-below">
      <summary>{t('next.compare.alike.behind', { sessions: formatCount(behind.length, 'session') })}</summary>
      <div className="cb-list" style={{ '--cols': 'minmax(0, 1fr) fit-content(180px) max-content' }}>
        {shown.map(row => {
          const { name, place } = named(row)
          return (
            <button key={`${row.side}\0${row.key}`} type="button" className="cb-row" onClick={() => ways.sessions(sessionFilters(row), row.key)}>
              <span><b className="cb-cut">{name}</b><small className="cb-cut">{t('next.compare.alike.session', { place, day: shortDay(row.day), edits: formatCount(row.edits, 'edit') })}</small></span>
              <span className="cb-named"><i className="cb-dot round" style={{ '--c': COLORS[row.side] }} /><span className="cb-cut">{names[row.side]}</span></span>
              <b className="r">{row.unpriced === row.edits ? t('next.sess.unpriced') : amountText(row.cost)}</b>
            </button>
          )
        })}
      </div>
      {more}
    </details>
  </>
}

const known = (edits: CohortObservation[]) => edits.filter(edit => edit.costKnown).map(edit => edit.costUSD).sort((a, b) => a - b)
