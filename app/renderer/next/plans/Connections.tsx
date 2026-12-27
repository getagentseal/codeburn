import { useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react'

import { LOGIN } from '../../components/ConnectAffordance'
import { ProviderLogo } from '../../components/ProviderLogo'
import { t } from '../../i18n'
import { codeburn } from '../../lib/ipc'
import { isIdeHost, isMacPlatform } from '../../lib/platform'
import { PROVIDER_NAMES } from '../../lib/providers'
import type { PlanProvider, ProviderName, QuotaProvider } from '../../lib/types'
import { rateLimitedNote } from '../../sections/Plans'
import { MANUAL_PLAN_PRESETS } from '../../sections/Settings'
import { Card } from '../overview/Card'
import type { PlanLook } from '../overview/plans'
import { type Failed, Failure, Remove, Row, Switch, useGoOn } from '../settings/parts'
import { pastText } from '../text'
import { amountOf } from './prices'
import { keyed, type Worth } from './rules'
import { priceText, sentences } from './words'

type State = { text: string; /** Nothing to do or to wait for. */ fine?: true; /** Something is wrong. */ alert?: true; /** What fixes it: read again, for the first time or as before, and how to sign in. */ read?: 'check' | 'again'; signIn?: true }

/** What is known of a connection, and the step that mends it. */
export function stateOf(row: QuotaProvider, plan: PlanLook | undefined, now: number): State {
  const { connection, rateLimited, footerLines } = row
  if (connection === 'keychainUnchecked') return { text: sentences([t('next.plans.state.unchecked'), isMacPlatform() && t('plans.quota.notChecked.keychainNote')]), read: 'check' }
  if (connection === 'accessDenied') return { text: footerLines[0] ?? t('next.plans.state.denied'), alert: true, read: 'again', signIn: true }
  if (connection === 'disconnected') return { text: t('next.plans.state.out'), signIn: true }
  // Only Claude's wait is ended by asking again.
  if (rateLimited) return { text: rateLimitedNote(row.provider), ...(row.provider === 'claude' ? { read: 'again' as const } : {}) }
  if (plan?.waiting) return { text: t('next.over.plans.waiting'), fine: true }
  const mend = row.connectable ? { signIn: true as const } : {}
  if (plan?.old) {
    const when = plan.readAt === undefined ? null : pastText(plan.readAt, now)
    if (connection === 'connected') return { text: when === null ? t('next.over.plans.old') : t('next.over.plans.since', { when }), read: 'again' }
    return { text: when === null ? t('next.over.plans.old') : t('next.plans.state.failedSince', { when }), alert: true, read: 'again', ...mend }
  }
  if (connection !== 'connected' && !plan?.looks.length) return connection === 'terminalFailure' ? { text: footerLines[0] ?? t('plans.quota.unavailableGeneric'), alert: true, read: 'again', ...mend } : { text: t('next.plans.state.failed'), alert: true, read: 'again' }
  if (!plan?.looks.length) return { text: t('next.plans.state.none'), fine: true }
  if (row.partial) return { text: t('next.plans.state.partial'), read: 'again' }
  return { fine: true, text: sentences([plan.readAt === undefined ? t('next.plans.state.on') : t('next.plans.state.read', { when: pastText(plan.readAt, now) }), ...footerLines]) }
}

/** Where the limits come from, what each plan costs, and what to do about one that can't be read. */
export function Connections({ plans, rest, off, worth, currency, reading, now, busy, failed, onRead, onSwitch, onPrice, onRemove, onAdd }: {
  plans: PlanLook[]
  /** Tools nobody is signed in to, or whose login was never read. */
  rest: QuotaProvider[]
  off: ProviderName[]
  worth: Worth[]
  /** Null until amounts are known. */
  currency: string | null
  reading: boolean
  now: number
  /** The added plans are being read again. */
  busy: boolean
  /** A plan that could not be added or removed. */
  failed: Failed | null
  /** Reads every login again, which the person has to ask for. */
  onRead: () => void
  onSwitch: (tool: ProviderName, on: boolean) => void
  onPrice: (row: Worth, amount: number | null) => void
  onRemove: (tool: PlanProvider) => void
  onAdd: (plan: string, tool: PlanProvider) => Promise<boolean>
}) {
  const [adding, setAdding] = useState(false)
  const ide = isIdeHost()
  const remove = (row?: Worth) => row?.added && <Remove name={row.name} busy={busy} onRemove={() => onRemove(row.added!.provider)} />
  const line = (key: string, row: QuotaProvider, plan?: PlanLook) => {
    const cost = worth.find(one => one.key === key)
    return <Line key={key} id={row.provider} name={plan?.name ?? PROVIDER_NAMES[row.provider]} state={stateOf(row, plan, now)} reading={reading} onRead={onRead} price={cost && currency && <PriceField row={cost} currency={currency} onPrice={onPrice} />} more={remove(cost)} onSwitch={ide ? undefined : on => onSwitch(row.provider, on)} />
  }
  const wrong = plans.filter(plan => !stateOf(plan.row, plan, now).fine).length, all = plans.length
  const unread = rest.filter(row => row.connection !== 'disconnected'), out = rest.filter(row => row.connection === 'disconnected')
  const others = <ul className="cb-split">{out.map(row => line(`rest|${row.provider}`, row))}{off.map(tool => <Line key={`off|${tool}`} id={tool} name={PROVIDER_NAMES[tool]} off state={{ text: t('next.plans.state.off') }} onSwitch={ide ? undefined : on => onSwitch(tool, on)} />)}</ul>
  const silent = worth.filter(row => row.silent)
  return (
    <Card
      title={!all ? t('next.plans.conn.none') : wrong ? all === 1 ? t('next.plans.conn.one.look') : t(wrong === 1 ? 'next.plans.conn.look.one' : 'next.plans.conn.look.other', { count: wrong, all }) : all === 1 ? t('next.plans.conn.one') : all === 2 ? t('next.plans.conn.both') : t('next.plans.conn.all', { count: all })}
      hint={t(all ? 'next.plans.conn.hint' : 'next.plans.conn.first')} action={!adding && <button type="button" className="cb-link" onClick={() => setAdding(true)}>{t('next.plans.conn.add')}</button>}
    >
      {adding && <AddPlan onClose={() => setAdding(false)} onAdd={onAdd} />}
      <Failure failed={failed} />
      {(all > 0 || unread.length > 0 || silent.length > 0) && (
        <ul className="cb-split">
          {keyed(plans).map(({ key, plan }) => line(key, plan.row, plan))}
          {unread.map(row => line(`rest|${row.provider}`, row))}
          {silent.map(row => <Line key={row.key} id={row.id} name={row.name} state={{ text: t('next.plans.state.added') }} price={currency && <PriceField row={row} currency={currency} onPrice={onPrice} />} more={remove(row)} />)}
        </ul>
      )}
      {plans.some(plan => plan.id === 'claude' && plan.row.connection === 'connected') && isMacPlatform() && !ide && <p className="cb-hint cb-foot">{t('next.plans.conn.memory')}</p>}
      {out.length + off.length > 0 && (all || unread.length ? <details className="cb-more cb-foot"><summary>{t(out.length + off.length === 1 ? 'next.plans.conn.more.one' : 'next.plans.conn.more.other', { count: out.length + off.length })}</summary>{others}</details> : others)}
      {ide && <p className="cb-hint cb-foot">{t('ide.settings.quotaProviders')}. <button type="button" className="cb-link" onClick={() => { void codeburn.openIdeSettings?.() }}>{t('ide.settings.open')}</button></p>}
    </Card>
  )
}

function Line({ id, name, state, off, reading, price, more, onRead, onSwitch }: { id: string; name: string; state: State; off?: true; reading?: boolean; price?: ReactNode; more?: ReactNode; onRead?: () => void; onSwitch?: (on: boolean) => void }) {
  const [open, setOpen] = useState(false)
  const login = LOGIN[id as ProviderName]
  return (
    <li className="cb-item">
      <Row
        off={off} mark={<span className="cb-mark"><ProviderLogo provider={id} /></span>} name={name}
        hint={<>
          <span className={state.alert ? 'cb-alert' : undefined}>{state.text}</span>
          {(state.read || state.signIn) && (
            <span className="cb-plans-ways">
              {state.read && onRead && <button type="button" className="cb-link" disabled={reading} onClick={onRead}>{t(reading ? 'next.over.plans.waiting' : state.read === 'check' ? 'plans.quota.notChecked.action' : 'next.plans.again')}</button>}
              {state.signIn && <button type="button" className="cb-link" aria-expanded={open} onClick={() => setOpen(!open)}>{t('next.plans.signIn')}</button>}
            </span>
          )}
        </>}
      >
        {price}{more}
        {onSwitch && <Switch on={!off} label={t('next.plans.switch', { name })} onChange={onSwitch} />}
      </Row>
      {state.signIn && open && (
        <div className="cb-plans-login cb-hint">
          {login.command
            ? <><p>{t('next.plans.signIn.terminal')}</p><div className="cb-code"><pre>{login.command}</pre></div>{login.hintKey && <p>{t(login.hintKey)}</p>}</>
            : <p>{t(login.noteKey!)}</p>}
          <button type="button" className="cb-button plain" disabled={reading} onClick={onRead}>{t('shell.action.refresh')}</button>
        </div>
      )}
    </li>
  )
}

function AddPlan({ onClose, onAdd }: { onClose: () => void; onAdd: (plan: string, tool: PlanProvider) => Promise<boolean> }) {
  const [plan, setPlan] = useState(MANUAL_PLAN_PRESETS[0]!), [saving, setSaving] = useState(false)
  const box = useGoOn<HTMLFormElement>()
  const save = async (event: FormEvent) => {
    event.preventDefault()
    setSaving(true)
    if (await onAdd(plan.id, plan.provider)) onClose()
    else setSaving(false)
  }
  return (
    <form ref={box} className="cb-form" onSubmit={save}>
      <label>{t('next.plans.add.which')}<select className="cb-select" autoFocus value={plan.id} onChange={event => setPlan(MANUAL_PLAN_PRESETS.find(({ id }) => id === event.target.value)!)}>{MANUAL_PLAN_PRESETS.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}</select></label>
      <div className="cb-acts">
        <button type="button" className="cb-button plain" onClick={onClose}>{t('next.settings.cancel')}</button>
        <button type="submit" className="cb-button" disabled={saving}>{t('next.settings.save')}</button>
      </div>
      <small className="cb-sub">{sentences([t('next.plans.add.hint'), t('next.plans.add.one')])}</small>
    </form>
  )
}

/** What a plan costs in a month, to be typed where the app can't know it. */
function PriceField({ row, currency, onPrice }: { row: Worth; currency: string; onPrice: (row: Worth, amount: number | null) => void }) {
  const [text, setText] = useState<string | null>(null), [wrong, setWrong] = useState(false)
  const button = useRef<HTMLButtonElement>(null), left = useRef(false)
  const { name, price } = row
  if (price && text === null) return <button ref={element => { button.current = element; if (left.current) { left.current = false; element?.focus() } }} type="button" className="cb-link" title={`${priceText(price)}. ${t('next.plans.price.change', { name })}`} onClick={() => setText(price.free ? '0' : price.from ? '' : String(price.amount))}>{priceText(price, true)}</button>
  const keep = () => {
    const typed = text?.trim() ?? '', amount = amountOf(typed)
    if (typed && amount === null) return setWrong(true)
    if (typed ? amount !== price?.amount || price?.from : price && !price.from) onPrice(row, amount)
    setText(null)
    setWrong(false)
  }
  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'Enter') { left.current = true; keep() }
    if (event.key === 'Escape') { left.current = true; setText(null); setWrong(false) }
  }
  return <input className="cb-field cb-plans-price" inputMode="decimal" autoFocus={text !== null} aria-label={t('next.plans.price.label', { name, currency })} title={t(wrong ? 'next.plans.price.wrong' : 'next.plans.price.label', { name, currency })} placeholder={t('next.plans.price.field', { currency })} aria-invalid={wrong} value={text ?? ''} onChange={event => { setText(event.target.value); setWrong(false) }} onBlur={keep} onKeyDown={onKey} />
}
