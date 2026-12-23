import { useRef, useState, type FormEvent } from 'react'

import { ProviderLogo } from '../../components/ProviderLogo'
import { t } from '../../i18n'
import { providerLabel } from '../../lib/providers'
import type { PlanProvider, StatusJson } from '../../lib/types'
import { tipOn, useMarks, walkMarks } from '../charts/Tip'
import { Card } from '../overview/Card'
import { percentText, plainDay, shortDay } from '../text'
import { amountOf } from './prices'
import { budgetsOf, drawnOf, freeTools, wonOf, type Budget, type Worth } from './rules'
import { inRow, priceText, sentences, shownText, timesText, workText } from './words'

const nameOf = ({ name, also = [] }: Worth) => inRow([name, ...also])

/** How many of them did their price in work, in the same words on the Overview. */
export function worthTitle(rows: Worth[]): string {
  const { all, won } = wonOf(rows)
  if (!all.length) return t('next.plans.worth.none')
  if (all.length > 1) return won === all.length ? won === 2 ? t('next.plans.worth.both') : t('next.plans.worth.all', { count: won }) : t(won === 1 ? 'next.plans.worth.some.one' : 'next.plans.worth.some.other', { count: won, all: all.length })
  const [{ work, price }] = all, name = nameOf(all[0])
  return won ? t('next.plans.worth.times', { name, times: timesText(work!.cost, price!.amount) }) : t('next.plans.worth.part', { name, share: percentText(work!.cost / price!.amount) })
}

/** What each plan's work would have cost, next to what the plan costs. */
export function WorthCard({ rows, wide, older }: { rows: Worth[]; wide?: 'three'; /** The command line tool can't say what each tool did. */ older: boolean }) {
  const list = useRef<HTMLUListElement>(null)
  useMarks(list)
  const shown = drawnOf(rows).sort((a, b) => b.work!.cost - a.work!.cost)
  const names = (missing: Worth['missing']) => inRow(rows.filter(row => row.missing === missing).map(nameOf))
  const top = Math.max(0.01, ...shown.flatMap(row => [row.work!.cost, row.price?.amount ?? 0]))
  const days = [...new Set(shown.map(row => row.work!.since))]
  const priced = shown.some(row => row.price && !row.price.free)
  const idle = names('work'), bare = names('price'), shared = names('shared')
  return (
    <Card
      wide={wide} className="cb-plans-card" title={older && !shown.length ? t('next.plans.worth.old') : worthTitle(rows)}
      hint={older && !shown.length ? t('next.over.old.hint') : shown.length ? days.length === 1 ? t('next.plans.worth.since', { day: plainDay(days[0]) }) : t('next.plans.worth.renewed') : undefined}
    >
      {shown.length > 0 && (
        <ul ref={list} className="cb-plans-worth" onKeyDown={event => walkMarks(event)}>
          {shown.map((row, i) => {
            const { key, id, price, work } = row, name = nameOf(row)
            const at = work!.cost / top * 100, cost = price && !price.free ? price.amount / top * 100 : null
            const lines = [{ name: t('next.plans.legend.work'), amount: workText(work!), color: 'var(--accent)' }, ...(cost === null ? [] : [{ name: t('next.plans.legend.price'), amount: shownText(price!.amount), color: 'var(--series-4)' }])]
            return (
              <li key={key} className="cb-row">
                <span className="cb-mark"><ProviderLogo provider={id} /></span>
                <div><b className="cb-cut">{name}</b><small>{sentences([priceText(price), days.length > 1 && t('next.plans.worth.from', { day: shortDay(work!.since) })])}</small></div>
                <b className="cb-r">{workText(work!)}</b>
                <b className="cb-r">{cost !== null && (work!.cost / price!.amount < 0.1 ? t('next.plans.worth.little', { times: timesText(1, 10) }) : t('next.plans.worth.multiple', { times: timesText(work!.cost, price!.amount) }))}</b>
                <span
                  data-mark role="img" tabIndex={i ? -1 : 0} className={cost !== null && at < cost ? 'cb-joint down' : 'cb-joint'} aria-label={[name, ...lines.map(line => `${line.name} ${line.amount}`)].join(', ')}
                  {...tipOn(() => ({ name, lines, note: price?.from && priceText(price) }))}
                >
                  {cost !== null && <><i className="way" style={{ '--x': `${Math.min(at, cost)}%`, '--w': `${Math.abs(at - cost)}%` }} /><i className="was" style={{ '--x': `${cost}%` }} /></>}
                  <i className="is" style={{ '--x': `${at}%` }} />
                </span>
              </li>
            )
          })}
        </ul>
      )}
      {priced && <ul className="cb-legend cb-plans-key"><li><i className="cb-was" />{t('next.plans.legend.price')}</li><li><i className="cb-is" />{t('next.plans.legend.work')}</li></ul>}
      {bare && <p className="cb-hint cb-foot">{t('next.plans.worth.bare', { names: bare })}</p>}
      {idle && !(older && !shown.length) && <p className="cb-hint cb-foot">{t(older ? 'next.plans.worth.unknown' : 'next.plans.worth.idle', { names: idle })}</p>}
      {shared && <p className="cb-hint cb-foot">{t('next.plans.worth.shared', { names: shared })}</p>}
    </Card>
  )
}

const toolText = (tool: string) => tool === 'all' ? t('next.plans.budget.all') : providerLabel(tool)

function budgetTitle(budgets: Budget[]): string {
  const over = budgets.filter(({ state }) => state === 'over' || state === 'early').length, all = budgets.length
  if (!all) return t('next.plans.budget.none')
  if (all === 1) return t(over ? 'next.plans.budget.one.over' : 'next.plans.budget.one.holds')
  return over ? t(over === 1 ? 'next.plans.budget.over.one' : 'next.plans.budget.over.other', { count: over, all }) : all === 2 ? t('next.plans.budget.both') : t('next.plans.budget.holds', { count: all })
}

/** Caps somebody set for the work of a tool. */
export function BudgetsCard({ status, wide, onSet, onRemove }: { status: StatusJson; wide?: 'three'; /** Resolves to whether it was kept. */ onSet: (tool: PlanProvider, amount: number) => Promise<boolean>; onRemove: (tool: PlanProvider) => void }) {
  const [adding, setAdding] = useState(false)
  const budgets = budgetsOf(status), free = freeTools(status)
  return (
    <Card
      wide={wide} className="cb-plans-card" title={budgetTitle(budgets)} hint={t('next.plans.budget.hint')}
      action={free.length > 0 && !adding && <button type="button" className="cb-link" onClick={() => setAdding(true)}>{t('next.plans.budget.add')}</button>}
    >
      {budgets.length > 0 && (
        <ul className="cb-plans-pairs">
          {budgets.map(({ plan, state, last }) => {
            const top = Math.max(plan.budget, plan.spent, plan.projectedMonthEnd), part = (amount: number) => `${amount / top * 100}%`
            const alert = state !== 'fine', words = t(`next.plans.budget.${state}`, { amount: shownText(plan.spent - plan.budget), end: shownText(plan.projectedMonthEnd, true), day: plainDay(last) })
            return (
              <li key={plan.provider} className="cb-plans-budget">
                <p><b className="cb-cut">{toolText(plan.provider)}</b><span className="cb-sub">{t('next.plans.budget.spent', { amount: shownText(plan.spent), cap: shownText(plan.budget), share: percentText(plan.spent / plan.budget) })}</span><Remove name={toolText(plan.provider)} onRemove={() => onRemove(plan.provider)} /></p>
                <span className={state === 'over' ? 'cb-meter limit over' : state === 'early' ? 'cb-meter limit alert' : 'cb-meter limit'} aria-hidden="true"><i className="later" style={{ '--v': part(Math.max(plan.spent, plan.projectedMonthEnd)) }} /><i style={{ '--v': part(plan.spent) }} /><s style={{ '--at': part(plan.budget) }} /></span>
                <small className={alert ? 'cb-alert' : 'cb-sub'}>{words}</small>
              </li>
            )
          })}
        </ul>
      )}
      {!free.length && budgets.some(({ plan }) => plan.provider === 'all') && <p className="cb-hint cb-foot">{t('next.plans.budget.onlyAll')}</p>}
      {adding && free.length > 0 && <AddBudget tools={free} currency={status.currency} onClose={() => setAdding(false)} onSet={onSet} />}
    </Card>
  )
}

/** Asks once more, in its own place. */
export function Remove({ name, onRemove }: { name: string; onRemove: () => void }) {
  const [asked, setAsked] = useState(false)
  return <button type="button" className={asked ? 'cb-link cb-alert' : 'cb-link'} aria-label={`${t(asked ? 'settings.confirm.removePrompt' : 'settings.action.remove')} ${name}`} onBlur={() => setAsked(false)} onClick={() => { if (asked) onRemove(); setAsked(!asked) }}>{t(asked ? 'settings.confirm.removePrompt' : 'settings.action.remove')}</button>
}

function AddBudget({ tools, currency, onClose, onSet }: { tools: PlanProvider[]; currency: string; onClose: () => void; onSet: (tool: PlanProvider, amount: number) => Promise<boolean> }) {
  const [tool, setTool] = useState(tools[0]), [text, setText] = useState(''), [wrong, setWrong] = useState(false), [saving, setSaving] = useState(false)
  const save = async (event: FormEvent) => {
    event.preventDefault()
    const amount = amountOf(text)
    if (!amount) return setWrong(true)
    setSaving(true)
    if (await onSet(tool, amount)) onClose()
    else setSaving(false)
  }
  return (
    <form className="cb-ask cb-plans-add" onSubmit={save}>
      <label>{t('next.plans.budget.tool')}<select className="cb-select" autoFocus value={tool} onChange={event => setTool(event.target.value as PlanProvider)}>{tools.map(value => <option key={value} value={value}>{toolText(value)}</option>)}</select></label>
      <label>{t('next.plans.budget.cap', { currency })}<input className="cb-field" inputMode="decimal" value={text} aria-invalid={wrong} aria-describedby={wrong ? 'cb-plans-wrong' : undefined} onChange={event => { setText(event.target.value); setWrong(false) }} /></label>
      <button type="submit" className="cb-button" disabled={saving}>{t('next.plans.budget.save')}</button>
      <button type="button" className="cb-button plain" onClick={onClose}>{t('next.plans.budget.cancel')}</button>
      {wrong && <small id="cb-plans-wrong" className="cb-alert" role="alert">{t('next.plans.budget.wrong')}</small>}
      {tool === 'all' && <small className="cb-sub">{t('next.plans.budget.allOnly')}</small>}
    </form>
  )
}
