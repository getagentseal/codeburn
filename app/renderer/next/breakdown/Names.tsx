import { Fragment, useContext, useMemo } from 'react'

import { localeTag, t } from '../../i18n'
import { tightTicks } from '../../lib/chartAxis'
import { formatCompact, formatCount, formatMoney, isEstimatedCost, moneyTicks } from '../../lib/format'
import { projectFilters, sessionFilters } from '../../lib/investigation'
import { localDateKey } from '../../lib/period'
import type { BreakdownPartBy, MenubarPayload, OverviewBlock } from '../../lib/types'
import { sessionRowKey } from '../../sections/Sessions'
import { useBeside } from '../Beside'
import { Columns, type ColumnMark } from '../charts/Columns'
import { wayTo, type Ways } from '../overview/open'
import type { Compared } from '../overview/story'
import { More } from '../More'
import { useKept } from '../place'
import { costText, dayName, Guess, longDay, percentText, plainDay, unnamedText, useCostText } from '../text'
import { Areas, TONES } from './Areas'
import { areasOf, inOverview, isUse, leadOf, ROWS, seriesOf, sorted, toneOf, type Item, type Listing, type Sort, type SortBy, type Tone } from './rows'
import { endOf, amountOf, nameText, shiftText, unitName, unitText, usesText, wholeText } from './words'

const PARTS: readonly BreakdownPartBy[] = ['project', 'model', 'work', 'branch', 'folder']

type Props = {
  listing: Listing
  data: MenubarPayload
  block: OverviewBlock
  compared: Compared | null
  than: string
  when: string
  ways: Ways
  /** What is in each name is still being read. */
  coming: boolean
  /** Why it will not come. */
  missing: string | null
}

/** Every name of a split, and beside it what is in one of them. */
export function Names(props: Props) {
  const { listing, data, compared, than, when } = props
  const { by, unit, items } = listing
  const [chosen, setChosen] = useKept<string | undefined>(`names.${by}`, undefined)
  const [all, setAll] = useKept(`names.${by}.all`, false)
  const [sort, setSort] = useKept<Sort>(`names.${by}.sort`, { by: 'value', up: false }), guess = useContext(Guess)
  const rows = sort.by === 'value' && !sort.up ? items : sorted(items, sort), cut = rows.length > ROWS + 1
  const shown = all || !cut ? rows : rows.slice(0, ROWS)
  const alone = items.length === 1 && !listing.others
  const [box, beside] = useBeside(chosen)
  const one = items.find(item => item.id === chosen) ?? (beside || alone ? items[0] : undefined)
  const choose = (id: string) => { setChosen(id === one?.id && !beside ? undefined : id); if (rows.findIndex(item => item.id === id) >= shown.length) setAll(true) }
  const lead = leadOf(listing), head = unitName(by, unit)
  const title = lead.kind === 'plain' ? t('next.breakdown.title.plain', { what: head, by: t(`next.breakdown.by.${by}`) })
    : lead.kind === 'spread' ? t(`next.breakdown.title.spread.${unit}`, { count: wholeText(lead.all), share: percentText(lead.share) })
    : lead.kind === 'few' ? t(`next.breakdown.title.few.${unit}`, { count: lead.count, all: wholeText(lead.all), share: percentText(lead.share) })
      : lead.kind === 'most' ? t(`next.breakdown.title.most.${by}`, { name: nameText(by, lead.name), count: wholeText(lead.value) })
        : t(`next.breakdown.title.${lead.kind}.${unit}`, { name: nameText(by, lead.name, lead.project) })
  const { items: drawn, rest } = areasOf(listing)
  const tones = compared && unit === 'cost' ? (['more', 'same', 'less'] as const).filter(tone => items.some(item => item.value > 0 && toneOf(item) === tone)) : []
  const halves = compared?.than.kind === 'halves' ? '.halves' : ''
  const legend = (tone: Tone) => tone === 'same' ? t('next.breakdown.legend.same') : t(`next.breakdown.legend.${tone}${halves}`, halves ? undefined : { than })
  const hint = [t(`next.breakdown.hint.${unit}`, { what: head, when }), !alone && t(isUse(by) ? 'next.breakdown.hint.where' : 'next.breakdown.hint.open'), isUse(by) && t(`next.breakdown.hint.${by}`), listing.cut && t('next.breakdown.hint.cut', { count: items.length })].filter(Boolean).join(' ')

  return (
    <section ref={box} className={`cb-tile cb-breakdown${alone ? ' single' : beside ? ' cb-beside' : ''}`}>
      <div>
        <div className="cb-head"><div><h2>{title}</h2><p className="cb-hint">{hint}</p></div></div>
        <Areas listing={listing} data={data} chosen={one?.id} label={title} onChoose={choose} onRest={rows.length > shown.length ? () => setAll(true) : undefined} />
        {drawn.length > 0 && (
          <ul className="cb-legend">
            {tones.length ? tones.map(tone => <li key={tone}><i className="cb-dot cb-breakdown-tone" style={{ '--c': `color-mix(in oklab, var(--accent) ${TONES[tone]}, var(--tile))` }} />{legend(tone)}</li>) : <li className="cb-sub">{t('next.breakdown.legend.area')}</li>}
            {rest && <li><i className="cb-dot cb-hatch" style={{ '--c': 'var(--series-rest)' }} />{t('next.over.moves.others', { count: wholeText(rest.count) })}</li>}
          </ul>
        )}
        {!alone && <Table {...props} rows={shown} chosen={one?.id} onChoose={choose} beside={beside} sort={sort} onSort={by => setSort(old => ({ by, up: old.by === by ? !old.up : by === 'name' }))} />}
        {cut && <More count={rows.length} all={all} onAll={next => { setAll(next); if (!next && one && rows.indexOf(one) >= ROWS) setChosen(undefined) }} />}
        {listing.others && shown.length === rows.length && <p className="cb-hint cb-below">{t('next.breakdown.notSent', { count: wholeText(listing.others.count), amount: isUse(by) ? usesText(by, listing.others.value) : unitText(unit, listing.others.value, guess) })}</p>}
      </div>
      {one && (beside || alone) && <One key={one.id} {...props} item={one} head />}
    </section>
  )
}

/** The line of one name over the days, as high as its own largest day. */
function Trend({ values }: { values: number[] }) {
  const top = Math.max(...values)
  if (values.length < 3 || !(top > 0)) return null
  return <svg className="cb-breakdown-trend" viewBox={`0 0 ${values.length - 1} 1`} preserveAspectRatio="none" aria-hidden="true"><path d={values.map((value, i) => `${i ? 'L' : 'M'}${i} ${(1 - value / top).toFixed(3)}`).join('')} /></svg>
}

function Table({ rows, chosen, onChoose, beside, sort, onSort, ...props }: Props & { rows: Item[]; chosen: string | undefined; onChoose: (id: string) => void; beside: boolean; sort: Sort; onSort: (by: SortBy) => void }) {
  const { listing, data, block, compared, coming } = props, { by, unit, total, items } = listing, money = useCostText()
  const series = useMemo(() => new Map(rows.map(item => [item.id, seriesOf(block, by, item).filter(column => !column.unknown).map(column => column.sum)])), [rows, block, by])
  const some = (has: (item: Item) => boolean) => items.some(has)
  const trends = block.buckets.length > 2 && rows.some(item => series.get(item.id)!.some(value => value > 0))
  const columns: Array<{ by: SortBy; head: string; look: string }> = [
    ...(unit === 'cost' && some(item => item.tokens !== undefined) ? [{ by: 'tokens' as const, head: t('next.over.tokens'), look: 'r cb-breakdown-z' }] : []),
    ...(coming || some(item => item.detail !== undefined) ? [{ by: 'sessions' as const, head: t('next.over.figures.sessions'), look: 'r cb-breakdown-a' }] : []),
    ...(isUse(by) && some(item => item.cost !== undefined) ? [{ by: 'cost' as const, head: t(`next.breakdown.cost.${by}`), look: 'r cb-breakdown-c' }] : []),
    ...(compared && unit === 'cost' ? [{ by: 'change' as const, head: t('next.over.moves.change'), look: 'r cb-breakdown-c' }] : []),
  ]
  const sorting = (by: SortBy) => sort.by === by ? sort.up ? 'ascending' as const : 'descending' as const : undefined
  const cell = (column: SortBy, item: Item) => {
    if (column === 'change') return <span className="cb-sub">{shiftText(item)}</span>
    if (column === 'cost') return item.cost === undefined ? '' : money(item.cost)
    if (column === 'tokens') return item.tokens === undefined ? <span className="cb-sub">{t('next.over.unknown')}</span> : formatCompact(item.tokens)
    if (column === 'sessions') return item.detail && (!item.detail.sessions && partial(listing, item) ? <span className="cb-sub">{t('next.over.unknown')}</span> : `${partial(listing, item) ? '≥ ' : ''}${wholeText(item.detail.sessions)}`)
    const amount = amountOf(by, unit, item, data)
    return amount.why ? <span className="cb-sub" title={amount.why}>{amount.text}</span> : <b>{amount.text}</b>
  }
  return (
    <table className="cb-table cb-breakdown-table" aria-label={t('next.breakdown.title.plain', { what: unitName(by, unit), by: t(`next.breakdown.by.${by}`) })}>
      <thead>
        <tr>
          <th aria-sort={sorting('name')}><button type="button" onClick={() => onSort('name')}>{t(`next.breakdown.split.${by}`)}</button></th>
          {trends && <th className="cb-breakdown-b">{t('next.breakdown.trend')}</th>}
          {columns.map(({ by, head, look }) => <th key={by} className={look} aria-sort={sorting(by)}><button type="button" onClick={() => onSort(by)}>{head}</button></th>)}
          <th className="r">{t('next.breakdown.share')}</th>
          <th className="r" aria-sort={sorting('value')}><button type="button" onClick={() => onSort('value')}>{unitName(by, unit)}</button></th>
        </tr>
      </thead>
      <tbody>
        {rows.map(item => (
          <Fragment key={item.id}><tr className={item.id === chosen ? 'on' : undefined} onClick={() => onChoose(item.id)}>
            <td>
              <button type="button" className="cb-named" {...{ [beside ? 'aria-pressed' : 'aria-expanded']: item.id === chosen }}>
                <b className="cb-cut">{nameText(by, item.name, item.project)}</b>
                {by === 'branch' && item.project && <span className="cb-sub cb-cut">{item.project}</span>}
              </button>
            </td>
            {trends && <td className="cb-breakdown-b"><Trend values={series.get(item.id)!} /></td>}
            {columns.map(({ by: column, look }) => <td key={column} className={look}>{cell(column, item)}</td>)}
            <td className="r cb-sub">{item.value > 0 ? percentText(item.value / total) : ''}</td>
            <td className="r">{cell('value', item)}</td>
          </tr>{!beside && item.id === chosen && <tr className="cb-in"><td colSpan={columns.length + (trends ? 4 : 3)}><One {...props} item={item} /></td></tr>}</Fragment>
        ))}
      </tbody>
    </table>
  )
}

/** Some of its sessions are gone, so what they say is less than all of it. */
const partial = ({ unit }: Listing, item: Item) => unit !== 'uses' && !!item.detail && !!item.cost && item.detail.known < item.cost * 0.995

/** What is in one name. */
function One({ listing, data, block, compared, than, coming, missing, ways, item, head }: Props & { item: Item; /** Not needed right under its row. */ head?: boolean }) {
  const { by, unit, total } = listing, { detail, name, project } = item
  // A name without a price is told by its tokens.
  const inside = unit === 'cost' && !item.cost ? 'tokens' as const : unit
  const amount = amountOf(by, unit, item, data), guess = unit === 'cost' && isEstimatedCost(item.value, item.estimated), money = useCostText()
  const columns = useMemo(() => seriesOf(block, by, item), [block, by, item])
  const top = Math.max(0, ...columns.map(column => column.sum))
  const down = block.breakdown
  const today = localDateKey(new Date()), { bucket } = block
  const marks = columns.map((column): ColumnMark => {
    const at = column.at, text = unitText(inside, column.sum, guess && (!block.estimated || !!column.estimated))
    const day = typeof at === 'number' ? t('next.over.chart.hours', { from: `${at}:00`, to: `${at + 1}:00` }) : bucket === 'week' ? t('next.over.chart.weekOf', { day: plainDay(at) }) : longDay(at)
    const note = column.unknown ? t('next.over.dayUnknown') : column.sum <= 0 ? t('next.over.dayUnused') : undefined
    return {
      key: at, values: [column.sum], sum: column.sum, amount: text, now: at === today, unknown: column.unknown, label: `${day}, ${note ?? text}`,
      tick: typeof at === 'number' ? `${at}:00` : dayName(at, columns.length <= 8),
      tip: () => ({ name: day, ...(note ? { note } : { amount: text }) }),
    }
  })
  const change = shiftText(item), before = item.change?.before ?? 0
  const facts = [
    item.value > 0 && t(`next.breakdown.of.${unit}`, { share: percentText(item.value / total) }),
    change && (before < 0.005 ? change : t('next.over.figures.from', { change, before: compared?.than.kind === 'halves' ? than : costText(before, guess) })),
  ].filter(Boolean).join(', ')
  const counts = [
    detail && detail.sessions > 0 && `${partial(listing, item) ? '≥ ' : ''}${formatCount(detail.sessions, 'session')}`,
    detail && detail.calls > 0 && !isUse(by) && !partial(listing, item) && formatCount(detail.calls, 'call'),
    item.tokens !== undefined && item.tokens > 0 && t('next.breakdown.tokens', { tokens: formatCompact(item.tokens) }),
  ].filter(Boolean).join(', ')
  const gone = by === 'folder' && data.current.topProjects.some(({ checkouts }) => checkouts?.some(checkout => checkout.id === name && checkout.matchedByFolderName))
  const notes = [
    item.estimated !== undefined && guess && t('next.over.figures.cost.estimated', { amount: formatMoney(item.estimated) }),
    item.cost !== undefined && (by === 'skill' || by === 'helper') && t(`next.breakdown.one.${by}`, { amount: money(item.cost) }),
    isUse(by) && item.value === 0 && t('next.breakdown.noStart'),
    name === null && (by === 'branch' || by === 'account') && t(`next.breakdown.unknown.${by}`),
    gone && t('next.breakdown.gone'),
    detail && partial(listing, item) && t(detail.known > 0 ? 'next.breakdown.partial' : 'next.breakdown.lost', { amount: costText(item.cost! - detail.known, guess) }),
  ].filter(Boolean).join(' ')
  const parts = PARTS.flatMap(part => { const found = detail?.in[part]; return found && down && !(by === 'project' && part === 'folder' && found.top.length === 1) ? [{ part, top: found.top, more: found.more }] : [] })
  const toolName = (tool: string) => block.splits.tool.rows.find(row => (row.key ?? row.name) === tool)?.name ?? tool
  const way = item.row && inOverview(by) ? wayTo(by, item.row, ways) : undefined
  const account = by === 'account' && ways.account && data.claudeConfigs?.options.some(option => option.id === item.id) ? () => ways.account!(item.id) : undefined
  const only = way?.filters ? way.open : account
  const sessions = way && !way.filters ? way.open : (by === 'project' || by === 'folder') && /^([/\\]|[A-Za-z]:)/.test(item.id) ? () => ways.sessions(projectFilters(item.id)) : undefined

  return (
    <aside className="cb-one cb-breakdown-one" aria-label={nameText(by, name, project)}>
      {head && <h3 className="cb-h">{nameText(by, name, project)}</h3>}
      {head && (by === 'branch' || by === 'folder') && project && !name?.startsWith('@') && <p className="cb-hint">{project}</p>}
      <p className="cb-amount"><b title={amount.why}>{isUse(by) ? usesText(by, item.value) : amount.text}</b> <span className="cb-sub">{facts}</span></p>
      {counts && <p className="cb-hint">{counts}</p>}
      {notes && <p className="cb-hint">{notes}</p>}
      {top > 0 && columns.length > 1 && <Columns label={t('next.breakdown.over', { name: nameText(by, name, project) })} columns={marks} from={bucket === 'hour' ? 'start' : 'end'} colors={[{ color: 'var(--accent)' }]} ticks={inside === 'cost' ? moneyTicks(top) : tightTicks(top).filter(Number.isInteger).map(at => ({ at, text: formatCompact(at) }))} average={null} />}
      {parts.length > 0 && (
        <div className="cb-breakdown-parts">
          {parts.map(({ part, top: list, more }) => (
            <div key={part}>
              <h4>{t(`next.breakdown.split.${part}`)}</h4>
              {list.map(([index, value]) => { const own = down!.names[index] ?? null, text = nameText(part, own, project ?? name ?? undefined), short = part === 'folder' && own ? endOf(own) : undefined; return <p key={index} title={text}><span className="cb-cut">{short && !list.some(([other]) => other !== index && endOf(down!.names[other] ?? '') === short) ? short : text}</span><span>{percentText(value / detail!.known)}</span></p> })}
              {more && <p className="cb-sub"><span className="cb-cut">{t('next.over.moves.others', { count: wholeText(more[0]) })}</span><span>{percentText(more[1] / detail!.known)}</span></p>}
            </div>
          ))}
        </div>
      )}
      {detail && down && detail.top.length > 0 && (
        <div className="cb-list" style={{ '--cols': 'minmax(0, 1fr) max-content' }}>
          <p className="cb-cols"><span>{t(detail.sessions > detail.top.length ? `next.breakdown.sessions.${inside}` : 'next.over.figures.sessions')}</span><span className="r">{inside === 'tokens' ? t('next.over.tokens') : unitName(by, unit)}</span></p>
          {detail.top.map(([index, value]) => {
            const [id, tool, place, projectAt, modelAt, minutes, , title, account] = down.sessions[index]!
            const where = down.names[projectAt], listed = block.sessions.list.find(session => session[0] === id && block.sessions.tools[session[1]] === tool)
            return (
              <button key={index} type="button" className="cb-row" onClick={() => ways.sessions(sessionFilters({ provider: tool, sessionId: id }), sessionRowKey({ provider: tool, project: place, sessionId: id, account }))}>
                <span><b className="cb-cut">{title || (where ? unnamedText(id, toolName(tool), where) : t('next.over.sessions.untitled'))}</b><small className="cb-cut">{[by !== 'project' && title && where, by !== 'model' && down.names[modelAt], minutes > 0 && new Date(minutes * 60_000).toLocaleDateString(localeTag(), { day: 'numeric', month: 'short' })].filter(Boolean).join(', ')}</small></span>
                <b className="r">{unitText(inside, value, listed ? !!listed[7] : guess)}</b>
              </button>
            )
          })}
        </div>
      )}
      {!detail && (coming ? <div className="cb-ghost" role="status" aria-label={t('next.over.loading')}><i /><i /><i /></div> : missing && <p className="cb-hint cb-breakdown-missing" role="status">{missing}</p>)}
      {(only || sessions) && (
        <p className="cb-breakdown-ways">
          {only && <button type="button" className="cb-link" onClick={only}>{t('next.breakdown.only')}</button>}
          {sessions && <button type="button" className="cb-link" onClick={sessions}>{t('next.breakdown.see')}</button>}
        </p>
      )}
    </aside>
  )
}
