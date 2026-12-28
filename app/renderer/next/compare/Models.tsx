import {hasObservations} from '../../../../src/sharing/sync-types'
import {datesOf,useRemote} from '../sync/native'
import {modelsOf,comparisonOf} from '../sync/reports'
import {say} from '../sync/labels'
import { useEffect, useMemo, useRef, type ReactNode } from 'react'

import { CliErrorPanel } from '../../components/CliErrorPanel'
import { usePolled } from '../../hooks/usePolled'
import { localeTag, t } from '../../i18n'
import { activeRate, formatCompact, formatCount, formatMoney } from '../../lib/format'
import { categoryFilters, modelFilters, sessionFilters, unionFilters } from '../../lib/investigation'
import { codeburn } from '../../lib/ipc'
import { localDateKey } from '../../lib/period'
import { reportMemoKey } from '../../lib/reportMemoKey'
import { trackEvent } from '../../lib/track'
import type { CompareJsonReport, ModelStats } from '../../lib/types'
import { sessionRowKey } from '../../sections/Sessions'
import { FigureList, type Figure } from '../Figures'
import { Segments } from '../frame/Segments'
import { Icon } from '../icons'
import { kindOfWork } from '../names'
import { Card, Ghost, Page } from '../overview/Card'
import type { Ways } from '../overview/open'
import { costText, percentText, shortDay } from '../text'
import { Alike } from './Alike'
import { Duel, Lanes, Mirror, type DuelRow } from './charts'
import type { CompareProps } from './Compare'
import { amountText, answerOf, averagePrompt, cheaper, closeText, COLORS, ENOUGH_SESSIONS, guessed, keepPair, mixOf, namesOf, pairOf, perPrompt, priceless, readPair, sharedEdits, sharedPart, sharedPrompts, sessionName, SIDES, steadier, sum, timesScale, unbroken, winsOf, type Pair, type Shared } from './pair'
import { Stale } from '../notices/Trouble'
import { useKept } from '../place'

const whole = (n: number) => n.toLocaleString(localeTag())

export function ModelsView({ tabs, period, provider, account, range, refreshToken, ready, toolName, workName, covers, nothing, filtered, ways }: Omit<CompareProps, 'view'> & { tabs: ReactNode }) {
  const models = usePolled<ModelStats[]>(
    () => codeburn.getCompareModels(period, provider, range ?? undefined, false, account),
    [period, provider, account, range?.from, range?.to, refreshToken],
    { enabled: ready, memoKey: reportMemoKey('comparemodels', period, provider, range, account ?? '') },
  )
  const [chosen, setChosen] = useKept('pair', readPair)
  const peers=useRemote()
  const list = modelsOf(models.data??[],peers,datesOf(period,range)), pair = pairOf(list, chosen)
  const measured=peers.some(p=>!p.local&&hasObservations(p.categories))
  const localPair = !!pair && [pair.a,pair.b].every(id=>models.data?.some(m=>m.model===id))
  const local = usePolled<CompareJsonReport>(
    () => codeburn.getCompare(period, provider, pair!.a, pair!.b, range ?? undefined, account),
    [period, provider, account, pair?.a, pair?.b, range?.from, range?.to, refreshToken],
    { enabled: ready && localPair, memoKey: reportMemoKey('compare-v2', period, provider, range, `${pair?.a}|${pair?.b}|${account ?? ''}`) },
  )
  const report=pair&&peers.length&&(!localPair||local.data)
    ? {...local,data:comparisonOf(localPair?local.data:null,list.find(m=>m.model===pair.a)!,list.find(m=>m.model===pair.b)!,peers,datesOf(period,range))}
    :local
  // One event for each pair that was on screen.
  const told = useRef('')
  useEffect(() => {
    if (!pair || !report.data || told.current === `${pair.a}|${pair.b}`) return
    told.current = `${pair.a}|${pair.b}`
    trackEvent('compare_view', { modelA: pair.a, modelB: pair.b })
  }, [pair?.a, pair?.b, report.data])

  const label = namesOf(list)
  const choose = (next: Pair<string>) => { keepPair(next); setChosen(next) }
  const pick = pair && (
    <div className="cb-compare-pick">
      <ModelMenu label={t('next.compare.first')} side="a" pair={pair} models={list} names={label} onChange={choose} />
      <button type="button" className="cb-square" aria-label={t('next.compare.swap')} title={t('next.compare.swap')} onClick={() => choose({ a: pair.b, b: pair.a })}><Icon name="swap" /></button>
      <ModelMenu label={t('next.compare.second')} side="b" pair={pair} models={list} names={label} onChange={choose} />
    </div>
  )
  const bar = <div className="cb-compare-bar">{tabs}{pick}</div>
  const error = models.error ?? report.error

  if (!models.data || (pair && !report.data)) return (
    <Page>
      <header>{bar}</header>
      {error ? <CliErrorPanel error={error} subject={t('compare.subject.modelComparisons')} /> : <><Ghost wide="three" label={t('next.over.loading')} /><Ghost wide="three" label={t('next.over.loading')} /><Ghost label={t('next.over.loading')} /></>}
    </Page>
  )
  if (!pair || !report.data) return (
    <Page>
      <header>{bar}<p className="cb-lead">{list.length ? t(filtered ? 'next.compare.one.filtered' : 'next.compare.one', { model: label.get(list[0]!.model)! }) : nothing}</p>{covers}</header>
    </Page>
  )
  const names = { a: label.get(pair.a)!, b: label.get(pair.b)! }
  // Sessions carry the short name, also where two versions share it. The comparison sends only ids.
  const inSessions = [...new Set(SIDES.map(side => list.find(model => model.model === pair[side])!.name ?? pair[side]))]
  return (
    <Page>
      <header>
        {bar}
        {peers.length>0&&<p className="cb-hint">{measured?say('Distributions use available measured prompts. Cohorts cover single-model edits with linked sessions.','Les distributions portent sur les prompts mesurés. Les cohortes couvrent les modifications liées à une session et à un seul modèle.'):say('Quality includes shared turns where available. Prompt distributions and matched cohorts use local logs.','La qualité inclut les échanges partagés disponibles. Les distributions par prompt et les cohortes utilisent les journaux locaux.')}</p>}
        <Figures report={report.data} names={names} workName={workName} />
        {covers}
        {error && <Stale error={error} />}
      </header>
      <div className="cb-halves">
        <Kinds report={report.data} names={names} inSessions={inSessions} workName={workName} ways={ways} />
        <Measures report={report.data} names={names} />
      </div>
      {report.data.prompts && <Behind prompts={report.data.prompts} names={names} toolName={toolName} ways={ways} />}
      {(localPair||measured) && <Alike key={`${pair.a}\0${pair.b}`} pair={pair} names={names} period={period} provider={provider} account={account} range={range} refreshToken={refreshToken} sessions={report.data.prompts?.sessions} toolName={toolName} ways={ways} />}
      <All report={report.data} names={names} />
    </Page>
  )
}

function ModelMenu({ label, side, pair, models, names, onChange }: { label: string; side: 'a' | 'b'; pair: Pair<string>; models: ModelStats[]; names: Map<string, string>; onChange: (pair: Pair<string>) => void }) {
  return (
    <span>
      <i className="cb-dot round" style={{ '--c': COLORS[side] }} />
      <select className="cb-select" aria-label={label} value={pair[side]} onChange={event => onChange({ ...pair, [side]: event.target.value })}>
        {models.map(model => <option key={model.model} value={model.model} disabled={model.model === pair[side === 'a' ? 'b' : 'a']}>{t('next.compare.option', { model: names.get(model.model)!, calls: formatCount(model.calls, 'call') })}</option>)}
      </select>
    </span>
  )
}

function Figures({ report, names, workName }: { report: CompareJsonReport; names: Pair<string>; workName: (key: string) => string }) {
  const { prompts } = report
  const edits = answerOf(sharedEdits(report.categories, workName), steadier)
  const word = (better: 'a' | 'b' | 'close' | 'mixed' | undefined) => better === 'a' || better === 'b' ? { value: names[better], named: true as const } : { value: t(better ? `next.compare.${better}` : 'next.compare.cant') }
  const figures: Figure[] = []
  if (prompts) {
    const shared = sharedPrompts(prompts), answer = answerOf(shared, cheaper), no = SIDES.find(side => priceless(prompts, side))
    const better = answer?.better
    figures.push(
      {
        name: t('next.compare.cheaper'), ...(no ? { value: t('next.sess.unpriced') } : word(better)),
        note: no ? t('next.compare.cheaper.unpriced', { model: names[no] }) : !answer ? t('next.compare.cheaper.thin', { count: ENOUGH_SESSIONS })
          : better === 'mixed' ? t('next.compare.cheaper.mixed') : better === 'close' ? closeText(answer.value)
            : t('next.compare.cheaper.by', { by: percentText(1 - Math.min(answer.value.a, answer.value.b) / Math.max(answer.value.a, answer.value.b)) }),
      },
      ...(answer ? SIDES.map(side => ({ name: t('next.compare.typical', { model: names[side] }), value: amountText(answer.value[side], guessed(prompts, side)), note: t('next.compare.typical.note') })) : []),
    )
    if (!no) figures.push({ name: t('next.compare.shared'), value: percentText(sharedPart(prompts, shared)), note: t('next.compare.shared.of', { count: shared.length, all: prompts.kinds.length }) })
  }
  figures.push({ name: t('next.compare.steadier'), ...word(edits?.better), note: edits?.better === 'close' && steadier(edits.value.a, edits.value.b) !== 'close' ? t('next.compare.cheaper.most') : edits ? t('next.compare.steadier.note', { a: percentText(edits.value.a), b: percentText(edits.value.b) }) : t('next.compare.steadier.thin') })
  return <FigureList figures={figures} />
}

const Legend = ({ names }: { names: Pair<string> }) => <ul className="cb-legend cb-compare-legend">{SIDES.map(side => <li key={side}><i className="cb-dot round" style={{ '--c': COLORS[side] }} /><span className="cb-cut">{names[side]}</span></li>)}</ul>

/** The same kind of work side by side, by what a prompt costs or by how many edits needed no rework. */
function Kinds({ report, names, inSessions, workName, ways }: { report: CompareJsonReport; names: Pair<string>; inSessions: string[]; workName: (key: string) => string; ways: Ways }) {
  const { prompts, categories } = report
  const [asked, setAsked] = useKept<'cost' | 'edits'>('asked', 'cost')
  const no = prompts && SIDES.find(which => priceless(prompts, which))
  const by = prompts && !no ? asked : 'edits'
  const rows = by === 'cost' ? sharedPrompts(prompts!) : sharedEdits(categories, workName)
  const wins = winsOf(rows), side = wins && unbroken(names[wins.side])
  const title = !rows.length ? t(`next.compare.kinds.${by}.thin`)
    : !wins ? t(rows.some(row => row.better !== 'close') ? `next.compare.kinds.${by}.each` : `next.compare.kinds.${by}.same`)
      : rows.length === 1 ? t(`next.compare.kinds.${by}.one`, { model: side! })
        : wins.wins === rows.length ? t(`next.compare.kinds.${by}.${rows.length === 2 ? 'both' : 'all'}`, { model: side!, count: rows.length }) : t(`next.compare.kinds.${by}.some`, { model: side!, count: wins.wins, all: rows.length })
  const thin = (by === 'cost' ? prompts!.kinds.map(({ category, name, a, b }) => ({ category, name: kindOfWork(name), a: a.sessions, b: b.sessions })) : categories.map(row => ({ category: row.category, name: workName(row.category), a: row.editTurnsA, b: row.editTurnsB })))
    .filter(kind => kind.a + kind.b > 0 && !rows.some(row => row.category === kind.category))
  const unpriced = by === 'cost' ? sum(prompts!.kinds, kind => kind.a.unpriced + kind.b.unpriced) : 0
  const scale = by === 'cost' ? timesScale(rows.flatMap(row => [row.value.a, row.value.b]), activeRate()) : null
  const guess = { a: !!prompts && guessed(prompts, 'a'), b: !!prompts && guessed(prompts, 'b') }
  const floor = Math.max(0, Math.min(0.8, Math.floor((Math.min(...rows.flatMap(row => [row.value.a, row.value.b])) - 0.05) * 10) / 10))
  const at = (value: number) => scale ? scale.at(value) : by === 'cost' ? 0.5 : (value - floor) / (1 - floor)
  const text = (row: Shared, which: 'a' | 'b') => by === 'cost' ? amountText(row.value[which], guess[which]) : percentText(row.value[which])
  const unit = by === 'cost' ? 'prompt' : 'edit'
  const duel: DuelRow[] = rows.map(row => {
    const kind = prompts?.kinds.find(entry => entry.category === row.category)
    return {
      key: row.category, name: row.name, sub: t(`next.compare.kinds.${by}.counts`, { a: whole(row.count.a), b: whole(row.count.b) }), at: { a: at(row.value.a), b: at(row.value.b) }, text: { a: text(row, 'a'), b: text(row, 'b') },
      ...(row.better === 'close' ? {} : { best: row.better }),
      tip: () => ({
        name: row.name, note: t('next.over.itsSessions'),
        lines: SIDES.map(which => ({
          name: by === 'cost' && kind?.[which].low != null ? t('next.compare.kinds.half', { model: names[which], low: amountText(kind[which].low!, guess[which]), high: amountText(kind[which].high!, guess[which]) }) : t('next.compare.kinds.count', { model: names[which], count: formatCount(row.count[which], unit) }),
          amount: text(row, which), color: COLORS[which],
        })),
      }),
      onOpen: () => ways.sessions(unionFilters(categoryFilters(row.category), modelFilters(inSessions))),
    }
  })
  return (
    <Card
      title={title} hint={t(rows.length ? `next.compare.kinds.${by}.hint` : `next.compare.kinds.${by}.need`)}
      action={prompts && <Segments look="small" label={t('next.compare.kinds.show')} options={[{ value: 'cost', label: t('next.compare.kinds.byCost'), ...(no ? { off: t('next.compare.cheaper.unpriced', { model: names[no] }) } : {}) }, { value: 'edits', label: t('next.compare.kinds.byEdits') }]} value={by} onChange={setAsked} />}
    >
      {!prompts && <p className="cb-hint cb-compare-old">{t('next.compare.old')}</p>}
      {rows.length > 0 && <>
        <Legend names={names} />
        <Duel label={title} rows={duel} marks={scale?.ticks ?? (by === 'edits' ? [floor, (1 + floor) / 2, 1].map(share => ({ at: at(share), text: percentText(share) })) : [])} />
      </>}
      {rows.length > 0 && thin.length > 0 && <p className="cb-hint cb-below">{t(`next.compare.kinds.${by}.few`, { kinds: thin.map(kind => kind.name).join(', ') })}</p>}
      {rows.length === 0 && thin.length > 0 && (
        <table className="cb-table cb-compare-both" aria-label={title}>
          <thead><tr><th scope="col">{t('next.over.split.work')}</th>{SIDES.map(which => <th key={which} scope="col" className="r"><i className="cb-dot round" style={{ '--c': COLORS[which] }} /> <span className="cb-cut">{names[which]}</span></th>)}</tr></thead>
          <tbody>{thin.sort((x, y) => Math.min(y.a, y.b) - Math.min(x.a, x.b) || y.a + y.b - x.a - x.b).slice(0, 6).map(kind => <tr key={kind.category}><td>{kind.name}</td>{SIDES.map(which => <td key={which} className="r">{formatCount(kind[which], by === 'cost' ? 'session' : 'edit')}</td>)}</tr>)}</tbody>
        </table>
      )}
      {unpriced > 0 && <p className="cb-hint cb-below">{t('next.compare.kinds.unpriced', { prompts: formatCount(unpriced, 'prompt') })}</p>}
      {by === 'cost' && prompts!.unplaced >= 0.005 && <p className="cb-hint cb-below">{t('next.compare.kinds.unplaced', { amount: formatMoney(prompts!.unplaced) })}</p>}
    </Card>
  )
}

/** The measures whose name alone doesn't say what they are. */
const EXPLAINED = new Set(['edit', 'clean', 'retries', 'cached'])

/** All they did, by the measures the page always had. What they did differs, so none of it is called better. */
function Measures({ report, names }: { report: CompareJsonReport; names: Pair<string> }) {
  const told = (label: string) => { const row = [...report.metrics, ...report.workingStyle].find(entry => entry.label === label); return { a: row?.valueA ?? null, b: row?.valueB ?? null } }
  const share = (n: number) => percentText(n / 100), one = (n: number) => n.toLocaleString(localeTag(), { maximumFractionDigits: 1 })
  const cost = (n: number, side: 'a' | 'b') => amountText(n, !!report.prompts && guessed(report.prompts, side))
  const each: Array<{ key: string; value: Pair<number | null>; text: (n: number, side: 'a' | 'b') => string }> = [
    ...(SIDES.some(side => noPrice(report, side)) ? [] : [{ key: 'call', value: hundred(told('Cost / call')), text: cost }, { key: 'edit', value: told('Cost / edit'), text: cost }]),
    { key: 'clean', value: told('One-shot rate'), text: share },
    { key: 'retries', value: hundred(told('Retry rate')), text: one },
    { key: 'cached', value: told('Cache hit rate'), text: share },
    { key: 'output', value: told('Output tok / call'), text: formatCompact },
    { key: 'tools', value: told('Avg tools / turn'), text: one },
  ]
  const rows: DuelRow[] = each.flatMap(({ key, value, text }) => {
    if (value.a === null || value.b === null) return []
    const texts = { a: text(value.a, 'a'), b: text(value.b, 'b') }, name = t(`next.compare.measure.${key}`)
    return [{ key, name, ...(EXPLAINED.has(key) ? { sub: t(`next.compare.measure.${key}.is`) } : {}), at: halfway(value.a, value.b), text: texts, tip: () => ({ name, lines: SIDES.map(side => ({ name: names[side], amount: texts[side], color: COLORS[side] })) }) }]
  })
  const call = rows.find(row => row.key === 'call')
  return (
    <Card title={call ? t('next.compare.measures.call', { a: unbroken(names.a), costA: call.text.a, b: unbroken(names.b), costB: call.text.b }) : t('next.compare.measures')} hint={t('next.compare.measures.hint')}>
      <Legend names={names} />
      <Duel label={t('next.compare.measures')} rows={rows} top marks={[{ at: 0, text: t('next.compare.lower') }, { at: 0.5, text: t('next.compare.equal') }, { at: 1, text: t('next.compare.higher') }]} />
    </Card>
  )
}

/** The rest of what the page always had, for who wants to look something up. */
function All({ report, names }: { report: CompareJsonReport; names: Pair<string> }) {
  const [open, setOpen] = useKept('models.open', false)
  const { modelA: a, modelB: b } = report
  const days = (model: ModelStats) => { const [from, to] = [model.firstSeen, model.lastSeen].map(at => { const when = new Date(at); return Number.isNaN(when.getTime()) ? null : shortDay(localDateKey(when)) }); return !from || !to ? t('next.over.unknown') : from === to ? from : t('next.dates.range', { from, to }) }
  const amount = (key: string, text: (model: ModelStats, side: 'a' | 'b') => string) => [key, text(a, 'a'), text(b, 'b')] as const
  const style = (key: string, label: string) => { const row = report.workingStyle.find(entry => entry.label === label); return [`next.compare.all.${key}`, ...[row?.valueA, row?.valueB].map(value => value == null ? t('next.over.unknown') : percentText(value / 100))] as unknown as readonly [string, string, string] }
  const tables = [
    [
      amount('next.over.figures.cost', (model, side) => noPrice(report, side) ? t('next.sess.unpriced') : costText(model.cost, !!report.prompts && guessed(report.prompts, side))), amount('next.over.figures.calls', model => whole(model.calls)),
      amount('next.compare.all.prompts', model => whole(model.totalTurns)), amount('next.compare.all.edits', model => whole(model.editTurns)), style('fast', 'Fast mode usage'), amount('next.compare.all.days', days),
    ],
    [
      amount('next.over.figures.newInput', model => formatCompact(model.inputTokens)), amount('next.over.figures.cacheWrite', model => formatCompact(model.cacheWriteTokens)),
      amount('next.over.figures.cacheRead', model => formatCompact(model.cacheReadTokens)), amount('next.over.figures.output', model => formatCompact(model.outputTokens)),
      style('corrected', 'Self-correction'), style('helpers', 'Delegation rate'), style('planning', 'Planning rate'),
    ],
  ]
  return (
    <Card title={t('next.compare.all')} hint={t('next.compare.all.hint')} action={<button type="button" className="cb-link" aria-expanded={open} onClick={() => setOpen(!open)}>{t(open ? 'next.compare.alike.hide' : 'next.compare.alike.show')}</button>}>
      {open && <div className="cb-split">{tables.map((rows, i) => (
        <div key={i}><table className="cb-table cb-compare-both" aria-label={t('next.compare.all')}>
          <thead><tr><th scope="col">{t('next.compare.all.what')}</th>{SIDES.map(side => <th key={side} scope="col" className="r"><i className="cb-dot round" style={{ '--c': COLORS[side] }} /> <span className="cb-cut">{names[side]}</span></th>)}</tr></thead>
          <tbody>{rows.map(([key, x, y]) => <tr key={key}><td>{t(key)}</td><td className="r">{x}</td><td className="r">{y}</td></tr>)}</tbody>
        </table></div>
      ))}</div>}
    </Card>
  )
}

/** An older command line tool doesn't tell a model without a price from a free one. */
const noPrice = ({ prompts, modelA, modelB }: CompareJsonReport, side: 'a' | 'b') => prompts ? priceless(prompts, side) : (side === 'a' ? modelA : modelB).cost <= 0

const hundred = ({ a, b }: Pair<number | null>): Pair<number | null> => ({ a: a === null ? null : a * 100, b: b === null ? null : b * 100 })

/** Left and right of the middle by how many times as much one is. Four times as much reaches both ends. */
export function halfway(a: number, b: number): Pair<number> {
  if (a === b) return { a: 0.5, b: 0.5 }
  const by = a <= 0 ? -1 : b <= 0 ? 1 : Math.max(-1, Math.min(1, Math.log(a / b) / Math.log(4)))
  return { a: 0.5 + by / 2, b: 0.5 - by / 2 }
}

/** What a prompt cost in every session, and what the two were used for. */
function Behind({ prompts, names, toolName, ways }: { prompts: NonNullable<CompareJsonReport['prompts']>; names: Pair<string>; toolName: (id: string) => string; ways: Ways }) {
  const lists = { a: prompts.sessions.a.list, b: prompts.sessions.b.list }
  const scale = useMemo(() => timesScale([...lists.a, ...lists.b].map(perPrompt), activeRate()), [prompts, activeRate()])
  const average = { a: averagePrompt(prompts, 'a'), b: averagePrompt(prompts, 'b') }
  const mix = mixOf(prompts)
  const title = average.a !== null && average.b !== null ? t('next.compare.lanes.average', { a: unbroken(names.a), costA: amountText(average.a, guessed(prompts, 'a')), b: unbroken(names.b), costB: amountText(average.b, guessed(prompts, 'b')) }) : t('next.compare.lanes')
  const missing = sum(SIDES, side => prompts.sessions[side].count - lists[side].length)
  const lanes = useMemo(() => scale && SIDES.map(side => ({
    key: side, name: names[side], color: COLORS[side], middle: average[side] === null ? null : scale.at(average[side]!),
    note: average[side] === null ? priceless(prompts, side) ? t('next.sess.unpriced') : formatCount(lists[side].length, 'session') : t('next.compare.lanes.note', { sessions: formatCount(lists[side].length, 'session'), amount: amountText(average[side]!, guessed(prompts, side)) }),
    dots: lists[side].map(session => {
      const name = sessionName(session, toolName), guess = session.estimated >= 0.01 * session.cost && session.estimated > 0, amount = amountText(perPrompt(session), guess), day = shortDay(localDateKey(new Date(session.startedAt)))
      return {
        key: sessionRowKey(session), at: scale.at(perPrompt(session)), label: t('next.compare.lanes.dot', { name, day, amount, model: names[side] }), onOpen: () => ways.sessions(sessionFilters(session), sessionRowKey(session)),
        tip: () => ({ name, amount, note: t('next.compare.lanes.tip', { day, place: session.place, prompts: formatCount(session.prompts, 'prompt'), cost: amountText(session.cost, guess) }) }),
      }
    }),
  })), [prompts, scale, names.a, names.b, toolName, ways])
  if (!lanes && !mix) return null
  return <>
    {lanes && (
      <Card wide={mix ? 'four' : undefined} title={title} hint={[t('next.compare.lanes.hint'), missing > 0 && t('next.compare.lanes.newest', { count: whole(lists.a.length + lists.b.length), all: whole(prompts.sessions.a.count + prompts.sessions.b.count) })].filter(Boolean).join(' ')}>
        <Lanes label={t('next.compare.lanes')} lanes={lanes} ticks={scale!.ticks} />
      </Card>
    )}
    {mix && (
      <Card wide={lanes ? 'two' : undefined} title={t(mix.alike ? 'next.compare.mix.same' : 'next.compare.mix.other')} hint={t(mix.alike ? 'next.compare.mix.same.hint' : 'next.compare.mix.other.hint')}>
        <Mirror
          label={t('next.compare.mix')} names={names}
          rows={mix.rows.map(({ category, name, share }) => {
            const own = name === null ? t('next.over.other') : kindOfWork(name), text = { a: percentText(share.a), b: percentText(share.b) }
            return { key: category ?? '\0', name: own, share, text, tip: () => ({ name: own, lines: SIDES.map(side => ({ name: names[side], amount: text[side], color: COLORS[side] })), note: t('next.compare.mix') }) }
          })}
        />
      </Card>
    )}
  </>
}
