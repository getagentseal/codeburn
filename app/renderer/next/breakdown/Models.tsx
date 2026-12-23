import { useRef, useState } from 'react'

import { t } from '../../i18n'
import { formatCompact, formatCount, formatMoney, isEstimatedCost } from '../../lib/format'
import { categoryFilters, modelFilters, unionFilters } from '../../lib/investigation'
import type { BreakdownBlock, MenubarPayload } from '../../lib/types'
import { tipOn, useMarks, walkMarks, type TipLine } from '../charts/Tip'
import { Card } from '../overview/Card'
import type { Ways } from '../overview/open'
import { costText, percentText, useCostText } from '../text'
import { gridOf, KINDS, kindsOf, tokenRows, type TokenRow } from './rows'
import { unitText, wholeText } from './words'

// --- what the tokens of each model cost ---

const ROWS = 10
const COLORS: Record<typeof KINDS[number], string> = { input: 'var(--series-1)', output: 'var(--series-2)', cacheRead: 'var(--series-3)', cacheWrite: 'var(--series-4)', web: 'var(--series-5)' }
const kindName = (kind: typeof KINDS[number]) => t({ input: 'next.over.figures.newInput', output: 'next.over.figures.output', cacheRead: 'next.over.figures.cacheRead', cacheWrite: 'next.over.figures.cacheWrite', web: 'next.sess.kind.webSearch' }[kind])
const guess = (row: { cost: number; estimated: number }) => isEstimatedCost(row.cost, row.estimated) ? '~' : ''

/** These tables are made from the session files alone. */
const withLost = (hint: string | undefined, lost: number, money: ReturnType<typeof useCostText>) => lost >= 0.005 ? <>{hint}{hint && <br />}{t('next.breakdown.partial.here', { amount: money(lost) })}</> : hint

export function TokensCard({ models, lost, ways }: { models: BreakdownBlock['models']; lost: number; ways: Ways }) {
  const [all, setAll] = useState(false), money = useCostText()
  const rows = tokenRows(models), shown = all || rows.length === ROWS + 1 ? rows : rows.slice(0, ROWS)
  if (!rows.length) return null
  const kinds = kindsOf(rows), some = isEstimatedCost(rows.reduce((sum, row) => sum + row.cost, 0), rows.reduce((sum, row) => sum + row.estimated, 0))
  const prices = rows.some(row => row.parts)
  const count = (n: number, look: string) => <td className={`r ${look}`}>{n > 0 ? formatCompact(n) : <span className="cb-sub">{t('next.breakdown.none')}</span>}</td>
  return (
    <Card
      title={kinds ? t(`next.breakdown.tokens.${kinds.top}`, { share: percentText(kinds.sums[KINDS.indexOf(kinds.top)]! / kinds.total) }) : t('next.breakdown.tokens.title')} hint={withLost(t('next.breakdown.tokens.hint'), lost, money)}
      action={rows.length > 1 && <button type="button" className="cb-link" onClick={() => ways.go('compare')}>{t('next.over.models.compare')}</button>}
    >
      {kinds && (
        <div className="cb-breakdown-kinds">
          <Split parts={kinds.sums} missing={kinds.missing} guess={some} big />
          <ul className="cb-legend">
            {KINDS.map((kind, i) => kinds.sums[i]! >= 0.005 && <li key={kind}><i className="cb-dot" style={{ '--c': COLORS[kind] }} />{kindName(kind)}<span className="cb-sub">{costText(kinds.sums[i]!, some)}, {percentText(kinds.sums[i]! / kinds.total)}</span></li>)}
            {kinds.missing >= 0.005 && <li><i className="cb-dot cb-hatch" style={{ '--c': 'var(--series-rest)' }} />{t('next.sess.kind.unsplit')}<span className="cb-sub">{costText(kinds.missing, some)}</span></li>}
          </ul>
        </div>
      )}
      <table className="cb-table cb-breakdown-tokens">
        <thead>
          <tr>
            <th>{t('next.over.split.model')}</th><th className="r cb-breakdown-b">{t('next.over.figures.calls')}</th>
            <th className="r cb-breakdown-c">{kindName('input')}</th><th className="r cb-breakdown-c">{kindName('cacheWrite')}</th><th className="r cb-breakdown-c">{kindName('cacheRead')}</th>
            <th className="r cb-breakdown-d">{kindName('output')}</th>
            {prices && <th className="cb-breakdown-a">{t('next.breakdown.made')}</th>}<th className="r">{t('next.over.cost')}</th>
          </tr>
        </thead>
        <tbody>
          {shown.map(row => (
            <tr key={row.name}>
              <td><button type="button" className="cb-cut" onClick={() => ways.sessions(modelFilters([row.name]))}>{row.name}</button><span className="cb-hint cb-cut">{row.tools.join(', ')}</span></td>
              <td className="r cb-breakdown-b">{wholeText(row.calls)}</td>
              {count(row.input, 'cb-breakdown-c')}{count(row.cacheWrite, 'cb-breakdown-c')}{count(row.cacheRead, 'cb-breakdown-c')}
              <td className="r cb-breakdown-d">{formatCompact(row.output)}{row.thinking ? <span className="cb-hint cb-breakdown-under">{t('next.breakdown.thinking', { tokens: formatCompact(row.thinking) })}</span> : null}</td>
              {prices && <td className="cb-breakdown-a">{row.parts && row.cost > 0 && <Split parts={row.parts} guess={isEstimatedCost(row.cost, row.estimated)} />}</td>}
              <td className="r"><Paid row={row} ways={ways} /></td>
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length > shown.length && <p className="cb-further"><button type="button" className="cb-link" onClick={() => setAll(true)}>{t('next.sess.rest', { count: wholeText(rows.length - shown.length) })}</button></p>}
    </Card>
  )
}

function Paid({ row, ways }: { row: TokenRow; ways: Ways }) {
  if (row.cost > 0) return <b>{guess(row)}{formatMoney(row.cost)}</b>
  if (row.saved > 0) return <span className="cb-sub" title={t('next.sess.free.hint')}>{t('next.sess.free')}</span>
  if (!row.unpriced) return <span className="cb-sub">{formatMoney(0)}</span>
  return <button type="button" className="cb-link" title={t('next.sess.unpriced.hint')} onClick={() => ways.go('settings', 'aliases')}>{t('next.breakdown.price')}</button>
}

/** One bar of what a cost is made of. */
function Split({ parts, missing = 0, guess, big }: { parts: number[]; missing?: number; guess: boolean; big?: boolean }) {
  const total = parts.reduce((sum, part) => sum + part, missing)
  const lines = KINDS.flatMap((kind, i): TipLine[] => parts[i]! >= 0.005 ? [{ name: kindName(kind), amount: costText(parts[i]!, guess), color: COLORS[kind] }] : [])
  return (
    <span className={big ? 'cb-share big' : 'cb-share'} role="img" aria-label={[t('next.breakdown.made'), ...lines.map(line => `${line.name} ${line.amount}`)].join(', ')} {...tipOn(() => ({ name: t('next.breakdown.made'), lines }))}>
      {KINDS.map((kind, i) => parts[i]! > 0 && <i key={kind} style={{ '--v': `${parts[i]! / total * 100}%`, '--c': COLORS[kind] }} />)}
      {missing > 0 && <i className="cb-hatch" style={{ '--v': `${missing / total * 100}%`, '--c': 'var(--series-rest)' }} />}
    </span>
  )
}

// --- which model did which work ---

export function WorkCard({ work, lost, ways }: { work: BreakdownBlock['work']; lost: number; ways: Ways }) {
  const box = useRef<HTMLDivElement>(null), money = useCostText()
  useMarks(box)
  const grid = gridOf(work)
  if (!grid || grid.rows.length * grid.models.length < 2) return null
  const { models, rows, unit, top } = grid
  const max = Math.max(...rows.flatMap(row => row.cells.map(cell => cell[unit])))
  const nameOf = (name: string | null) => name ?? t('next.over.other')
  const title = top ? t('next.breakdown.work.title', { model: top.model, work: top.work, amount: unit === 'cost' ? guess(top.cell) + formatMoney(top.cell.cost) : t('next.breakdown.tokens', { tokens: formatCompact(top.cell.tokens) }) }) : t('next.breakdown.work.hint')
  return (
    <Card title={title} hint={withLost(top ? t('next.breakdown.work.hint') : undefined, lost, money)}>
      <div ref={box} className="cb-breakdown-grid" role="group" aria-label={title} style={{ '--n': models.length }} onKeyDown={event => walkMarks(event, models.length)}>
        <span />{models.map(model => <span key={model ?? '\u0000'} className="cb-sub cb-cut" title={nameOf(model)}>{nameOf(model)}</span>)}
        {rows.map((row, i) => [
          <span key={`${row.work}n`} className="cb-cut" title={nameOf(row.work)}>{nameOf(row.work)}</span>,
          ...row.cells.map((cell, j) => {
            const model = models[j]!, value = cell[unit], open = value > 0 && model !== null && row.key !== undefined ? () => ways.sessions(unionFilters(modelFilters([model]), categoryFilters(row.key!))) : undefined
            const name = `${nameOf(model)}, ${nameOf(row.work)}`, amount = value > 0 ? `${unit === 'cost' ? guess(cell) : ''}${unitText(unit, value)}` : t('next.over.dayUnused')
            return (
              <button
                key={`${row.work}${j}`} type="button" data-mark tabIndex={i || j ? -1 : 0} aria-label={`${name}, ${amount}`} aria-disabled={open ? undefined : true} onClick={open} style={{ '--w': value > 0 ? `${Math.round(8 + value / max * 42)}%` : undefined }} className={value > 0 ? undefined : 'none'}
                {...tipOn(() => ({ name, amount: value > 0 ? amount : undefined, note: value > 0 ? [`${formatCount(cell.calls, 'call')}, ${t('next.breakdown.tokens', { tokens: formatCompact(cell.tokens) })}`, open && t('next.over.itsSessions')].filter(Boolean).join('. ') : amount }))}
              >
                {value > 0 && (unit === 'cost' ? guess(cell) + formatMoney(value, true) : formatCompact(value))}
              </button>
            )
          }),
        ])}
      </div>
    </Card>
  )
}

// --- what the numbers leave out ---

const NAMES = 3

export function NotesCard({ data, ways }: { data: MenubarPayload; ways: Ways }) {
  const { current, overview } = data, models = overview?.breakdown?.models ?? []
  const total = overview?.total.cost ?? current.cost
  const unpriced = current.unpricedModels ?? [], local = (current.localModelSavings?.byModel ?? []).filter(model => model.savingsUSD >= 0.005)
  const estimated = models.reduce((sum, model) => sum + model.estimated, 0)
  const guessed = [...new Set(models.filter(model => model.estimated > 0).map(model => model.toolName))]
  const outside = (current.providerDetails ?? []).filter(tool => tool.excludedFromTotal && tool.cost > 0)
  const listed = (names: string[]) => names.length > NAMES + 1 ? `${names.slice(0, NAMES).join(', ')} +${names.length - NAMES}` : names.join(', ')
  const notes: Array<{ id: string; title: string; text: string; open?: [string, () => void] }> = [
    ...(unpriced.length ? [{
      id: 'unpriced', title: listed(unpriced.map(model => model.model)), open: [t('next.breakdown.price'), () => ways.go('settings', 'aliases')] as [string, () => void],
      text: t('next.breakdown.notes.unpriced', { calls: formatCount(unpriced.reduce((sum, model) => sum + model.calls, 0), 'call'), tokens: formatCompact(unpriced.reduce((sum, model) => sum + model.tokens, 0)) }),
    }] : []),
    ...(isEstimatedCost(total, estimated) ? [{ id: 'estimated', title: t('next.breakdown.notes.estimated', { amount: formatMoney(estimated) }), text: t('next.breakdown.notes.estimated.text', { share: percentText(estimated / total), tools: listed(guessed) }) }] : []),
    ...(local.length ? [{ id: 'local', title: t('next.breakdown.notes.local', { names: listed(local.map(model => model.name)) }), text: t('next.breakdown.notes.local.text', { amount: formatMoney(local.reduce((sum, model) => sum + model.savingsUSD, 0)) }) }] : []),
    ...(outside.length ? [{ id: 'outside', title: t('next.breakdown.notes.outside', { names: listed(outside.map(tool => tool.label)) }), text: t('next.breakdown.notes.outside.text', { amount: costText(outside.reduce((sum, tool) => sum + tool.cost, 0), outside.some(tool => isEstimatedCost(tool.cost, tool.estimatedCostUSD))) }) }] : []),
    ...(models.some(model => model.tool === 'claude') ? [{ id: 'unlogged', title: t('next.breakdown.notes.unlogged'), text: t('next.breakdown.notes.unlogged.text') }] : []),
  ]
  if (!notes.length) return null
  const title = unpriced.length ? t(`next.breakdown.notes.title.${unpriced.length === 1 ? 'one' : 'other'}`, { count: wholeText(unpriced.length) }) : t('next.breakdown.notes.title')
  return (
    <Card title={title} hint={unpriced.length ? t('next.breakdown.notes.title') : undefined}>
      {notes.map(note => (
        <div key={note.id} className="cb-setting">
          <div><b>{note.title}</b><small>{note.text}</small></div>
          {note.open && <button type="button" className="cb-link" onClick={note.open[1]}>{note.open[0]}</button>}
        </div>
      ))}
    </Card>
  )
}
