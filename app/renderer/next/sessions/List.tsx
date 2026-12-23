import type { ReactNode } from 'react'

import { ProviderLogo } from '../../components/ProviderLogo'
import { localeTag, t } from '../../i18n'
import { formatCompact, formatCount, formatMoney, isEstimatedCost } from '../../lib/format'
import type { IncludedRow } from '../../lib/investigation'
import { localDateKey } from '../../lib/period'
import type { CliError, DateRange, Period, SessionRow } from '../../lib/types'
import { sessionRowKey } from '../../sections/Sessions'
import type { Check } from '../check'
import { shiftDays } from '../frame/dates'
import { Segments } from '../frame/Segments'
import { Icon, type IconName } from '../icons'
import { Card } from '../overview/Card'
import { asOfText, clockText, costText, longDay, percentText, plainDay, shortDay, weekdayName, whenText } from '../text'
import { single } from './why'
import { allTokens, type Column, COLUMNS, dayKey, firstRows, type Group, GROUPS, groupRows, nameOf, type Outcome, outcomeOf, OUTCOMES, ownPrompts, projectOf, type Results, type RowGroup, type Sort, type ToolName } from './rows'
import { Stale } from '../notices/Trouble'

const STEP = 120
const MODELS = 2
const ICONS: Record<Outcome, IconName> = { committed: 'done', notShipped: 'closed', reverted: 'reverted', unclear: 'unknown' }
const LOOKS: Record<Outcome, string> = { committed: ' ok', notShipped: '', reverted: ' undone', unclear: '' }

export function OutcomeMark({ outcome }: { outcome: Outcome }) {
  return <span className={`cb-came${LOOKS[outcome]}`}><Icon name={ICONS[outcome]} /><span>{t(`next.over.result.${outcome}`)}</span></span>
}

const anyEstimated = (entries: readonly IncludedRow[]) => entries.some(({ row }) => isEstimatedCost(row.cost, row.estimatedCost))

const priceless = (row: SessionRow, unpriced: readonly string[]) => !(row.cost > 0) && !(row.savingsUSD > 0) && allTokens(row) > 0 && row.models.some(model => unpriced.includes(model))

/** What several cost together. Null where none of them has a price and one is missing. */
function sumText(entries: readonly IncludedRow[], unpriced: readonly string[]): string | null {
  const cost = entries.reduce((sum, entry) => sum + entry.cost, 0)
  return cost > 0 || !entries.some(({ row }) => priceless(row, unpriced)) ? costText(cost, anyEstimated(entries)) : null
}

/** What a session cost, with "~" for a guess and words where there is no amount. */
export function costOf(row: SessionRow, cost: number, unpriced: readonly string[]): { text: string; hint?: string; words?: true } {
  if (cost > 0 || row.cost > 0) return { text: costText(cost, isEstimatedCost(row.cost, row.estimatedCost)) }
  if (row.savingsUSD > 0) return { text: t('next.sess.free'), hint: t('next.sess.free.hint'), words: true }
  if (priceless(row, unpriced)) return { text: t('next.sess.unpriced'), hint: t('next.sess.unpriced.hint'), words: true }
  return { text: formatMoney(cost) }
}

export function modelsText(models: string[]): string {
  return models.length > MODELS ? `${models.slice(0, MODELS).join(', ')} +${models.length - MODELS}` : models.join(', ')
}

function dayText(key: string, today: string): string {
  return key === today ? t('next.sess.today') : key === shiftDays(today, -1) ? t('next.sess.yesterday') : longDay(key)
}

function startText(iso: string, today: string, timeOnly: boolean): string {
  const key = dayKey(iso)
  if (key === null) return t('next.over.unknown')
  const time = clockText(new Date(iso))
  if (timeOnly) return time
  return t('next.sess.at', { day: key === today ? t('next.sess.today') : key > shiftDays(today, -7) && key < today ? weekdayName(key, 'short') : shortDay(key), time })
}

type Props = {
  /** All sessions of the list, in their order. */
  entries: IncludedRow[]
  period: Period
  range: DateRange | null
  group: Group
  onGroup: (group: Group) => void
  sort: Sort
  onSort: (column: Column) => void
  visible: number
  onVisible: (count: number) => void
  toolName: ToolName
  unpriced: readonly string[]
  error: CliError | null
  total: number | null
  covers: ReactNode
  /** Only a part of each session is counted. */
  part: { full: number; unsplit: number } | null
  query: string
  onClear?: () => void
  accounts: ReadonlyArray<readonly [string, string]>
  account: string
  onAccount: (hash: string) => void
  work: Check
  results: Results | null
  counts: ReadonlyMap<Outcome, number>
  outcome: Outcome | null
  onOutcome: (outcome: Outcome | null) => void
  onOpen: (row: SessionRow) => void
}

export function SessionList(props: Props) {
  const { entries, period, range, group, onGroup, sort, onSort, visible, onVisible, toolName, unpriced, error, total, covers, part, query, onClear, accounts, account, onAccount, work, results, counts, outcome, onOutcome, onOpen } = props
  const today = localDateKey(new Date())
  const cost = entries.reduce((sum, entry) => sum + entry.cost, 0)
  const tokens = entries.reduce((sum, { row }) => sum + allTokens(row), 0)
  const guessed = anyEstimated(entries)
  const missing = total !== null && total - cost > Math.max(1, total * 0.01) ? total - cost : 0
  const helpers = total === null ? 0 : entries.reduce((sum, { row }) => sum + (row.subagents?.length ?? 0), 0)
  const groups = groupRows(entries, group)
  const shown = firstRows(groups, visible)
  const left = entries.length - shown.reduce((sum, { entries: rows }) => sum + rows.length, 0)
  const columns = COLUMNS.filter(column => column !== 'result' || results !== null)
  const when = whenText(period, range, null)
  const filtered = !!query || part !== null || outcome !== null
  const amount = sumText(entries, unpriced), sum = { sessions: formatCount(entries.length, 'session'), amount: amount ?? '', when }
  const kind = `next.sess.title${filtered ? '.found' : ''}${amount === null ? '.unpriced' : ''}${filtered ? single(entries.length) ? '.one' : '.other' : ''}`
  const hint = entries.length === 0 ? '' : [
    part && part.full - cost > 0.005 ? t('next.sess.hint.part', { amount: costText(part.full, guessed) }) : t('next.sess.hint.tokens', { tokens: formatCompact(tokens) }),
    guessed && t('next.sess.hint.estimated'),
    part && part.unsplit > 0 && t(`next.sess.hint.unsplit.${single(part.unsplit) ? 'one' : 'other'}`, { sessions: formatCount(part.unsplit, 'session') }),
    missing > 0 && t('next.sess.hint.more', { amount: costText(missing, guessed) }),
    helpers > 0 && t('next.sess.hint.helpers', { sessions: formatCount(helpers, 'session') }),
  ].filter(Boolean).join(' ')
  const nothing = query ? t('next.sess.none.search', { query }) : t('next.sess.none.chosen')

  return (
    <Card
      title={entries.length === 0 ? nothing : t(kind, sum)} hint={hint}
      action={entries.length > 0 && <Segments look="small" label={t('next.sess.group')} options={GROUPS.map(value => ({ value, label: t(`next.sess.group.${value}`) }))} value={group} onChange={onGroup} />}
    >
      {(covers || error) && <div className="cb-lines">{covers}{error && <Stale error={error} />}</div>}
      {entries.length === 0 && onClear && <p><button type="button" className="cb-link" onClick={onClear}>{t(query ? 'next.sess.clear.search' : 'next.sess.clear.chosen')}</button></p>}
      {(entries.length > 0 || account) && (
        <div className="cb-tools">
          {accounts.length > 1 && (
            <select className="cb-select" aria-label={t('next.sess.account')} value={account} onChange={event => onAccount(event.target.value)}>
              <option value="">{t('next.sess.account.all')}</option>
              {accounts.map(([hash, label]) => <option key={hash} value={hash}>{accounts.some(([other, name]) => other !== hash && name === label) ? `${label} (${hash.slice(0, 4)})` : label}</option>)}
            </select>
          )}
          <Shipped work={work} known={results !== null && results.size > 0} counts={counts} outcome={outcome} onOutcome={onOutcome} />
        </div>
      )}
      {entries.length > 0 && (
        <table className="cb-table" aria-label={t('next.over.figures.sessions')}>
          <thead>
            <tr>
              {columns.map(column => (
                <th key={column} className={cellClass(column)} aria-sort={sort.by === column ? sort.up ? 'ascending' : 'descending' : undefined}>
                  <button type="button" onClick={() => onSort(column)}>{t(`next.sess.col.${column}`)}</button>
                </th>
              ))}
            </tr>
          </thead>
          {shown.map(({ group: of, entries: rows }) => (
            <tbody key={of.key}>
              {group !== 'none' && <tr className="cb-over"><th colSpan={columns.length} scope="rowgroup"><span className="cb-over-line"><b className="cb-cut">{groupName(of, group, today, toolName)}</b><span className="cb-sub">{t('next.sess.group.sum', { sessions: formatCount(of.entries.length, 'session'), amount: sumText(of.entries, unpriced) ?? t('next.sess.unpriced') })}</span></span></th></tr>}
              {rows.map(entry => <Row key={sessionRowKey(entry.row)} entry={entry} today={today} group={group} results={results} unpriced={unpriced} toolName={toolName} onOpen={onOpen} />)}
            </tbody>
          ))}
        </table>
      )}
      {left > 0 && <p className="cb-further"><button type="button" className="cb-link" onClick={() => onVisible(visible + STEP)}>{left > STEP ? t('next.sess.more', { count: STEP, left: left.toLocaleString(localeTag()) }) : t('next.sess.rest', { count: left })}</button></p>}
    </Card>
  )
}

const cellClass = (column: Column) => column === 'cost' ? 'r' : column === 'turns' || column === 'cache' ? 'low mid' : column === 'tokens' || column === 'recent' ? 'low' : undefined

function groupName(group: RowGroup, by: Group, today: string, toolName: ToolName): string {
  if (by === 'tool') return toolName(group.key)
  if (by === 'project') return projectOf(group.entries[0]!.row)
  return group.key ? dayText(group.key, today) : t('next.sess.noDay')
}

function Row({ entry: { row, cost }, today, group, results, unpriced, toolName, onOpen }: { entry: IncludedRow; today: string; group: Group; results: Results | null; unpriced: readonly string[]; toolName: ToolName; onOpen: (row: SessionRow) => void }) {
  const helpers = row.subagents?.length ?? 0
  const outcome = outcomeOf(results, row)
  const paid = costOf(row, cost, unpriced)
  return (
    <tr onClick={() => onOpen(row)}>
      <td>
        <span className="cb-session">
          <span className="cb-mark"><ProviderLogo provider={row.provider} /></span>
          <span>
            <button type="button" className="cb-cut" data-session={sessionRowKey(row)}>{nameOf(row, toolName)}</button>
            <span className="cb-hint cb-cut">
              {[group !== 'project' && projectOf(row), modelsText(row.models), helpers > 0 && t(`next.sess.helpers.${helpers === 1 ? 'one' : 'other'}`, { count: helpers })].filter(Boolean).join(', ')}
              {row.retained && <span title={t('next.sess.gone.hint', { day: plainDay(row.retained.since) })}>, {t('next.sess.gone')}</span>}
            </span>
          </span>
        </span>
      </td>
      <td className="low">{startText(row.startedAt, today, group === 'day')}</td>
      <td className="low mid">{ownPrompts(row).toLocaleString(localeTag())}</td>
      <td className="low">{formatCompact(allTokens(row))}</td>
      <td className="low mid">{row.cacheHitPercent == null ? <span className="cb-sub">{t('next.over.unknown')}</span> : percentText(row.cacheHitPercent / 100)}</td>
      {results !== null && <td>{outcome ? <OutcomeMark outcome={outcome} /> : <span className="cb-sub">{t('next.sess.result.unchecked')}</span>}</td>}
      <td className="r">{paid.words ? <span className="cb-sub" title={paid.hint}>{paid.text}</span> : <b>{paid.text}</b>}{row.cost - cost > 0.005 && <span className="cb-hint cb-of">{t('next.sess.ofAll', { amount: costText(row.cost, isEstimatedCost(row.cost, row.estimatedCost)) })}</span>}</td>
    </tr>
  )
}

/** Git is asked only when somebody wants to know, because it can take minutes. */
function Shipped({ work, known, counts, outcome, onOutcome }: { work: Check; known: boolean; counts: ReadonlyMap<Outcome, number>; outcome: Outcome | null; onOutcome: (outcome: Outcome | null) => void }) {
  if (!known) {
    return (
      <>
        <p><b>{t('next.over.result.ask')}</b> <span className="cb-sub">{t(work.running ? 'next.over.result.running' : work.error ? 'next.over.result.failed' : work.report ? 'next.over.result.none' : 'next.over.result.why')}</span></p>
        <button type="button" className="cb-button plain" onClick={work.running ? work.stop : work.request}>{t(work.running ? 'next.over.result.stop' : work.error || work.report ? 'next.over.result.again' : 'next.over.result.check')}</button>
      </>
    )
  }
  const options = [{ value: 'all' as const, label: t('next.sess.result.all') }, ...OUTCOMES.filter(value => counts.has(value)).map(value => ({ value, label: `${t(`next.over.result.${value}`)} ${counts.get(value)}` }))]
  return (
    <>
      <Segments look="small" label={t('next.sess.result.filter')} options={options} value={outcome ?? 'all'} onChange={value => onOutcome(value === 'all' ? null : value)} />
      {(work.running || work.error) && <span className="cb-hint">{asOfText(work.at)}</span>}
      <span className="cb-hint" role="status">{work.running ? t('next.over.result.running') : work.error ? t('next.over.result.failed') : asOfText(work.at)}</span>
      <button type="button" className="cb-link" onClick={work.running ? work.stop : work.request}>{t(work.running ? 'next.over.result.stop' : 'next.over.result.again')}</button>
    </>
  )
}
