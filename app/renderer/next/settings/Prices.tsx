import { useEffect, useRef, useState, type FormEvent } from 'react'

import { usePolled } from '../../hooks/usePolled'
import { t } from '../../i18n'
import { formatCompact } from '../../lib/format'
import { codeburn } from '../../lib/ipc'
import type { ActionResult, AliasRow, MenubarPayload, Period, PriceOverrideList, PriceOverrideRow, PriceRates } from '../../lib/types'
import { Card } from '../overview/Card'
import { Ask, Failure, Reading, Row, Told, Unread, useChange } from './parts'

const FIRST = 25

/** Which form a model without a price is put into. */
type Picked = { form: 'alias' | 'price'; model: string }

export function PricesPart({ period, refreshToken, onConfigMutated, land }: { period: Period; refreshToken: number; onConfigMutated?: () => void; land: boolean }) {
  const [nonce, setNonce] = useState(0)
  const [picked, setPicked] = useState<Picked | null>(null)
  const overview = usePolled<MenubarPayload>(() => codeburn.getOverview(period, 'all'), [period, refreshToken, nonce])
  const unpriced = overview.data?.current.unpricedModels ?? []
  const saved = () => { setNonce(value => value + 1); onConfigMutated?.() }

  return (
    <>
      {unpriced.length > 0 && (
        <Card title={unpriced.length === 1 ? t('next.settings.unpriced.one', { model: unpriced[0]!.model }) : t('next.settings.unpriced.other', { count: unpriced.length })} hint={t('next.settings.unpriced.hint')}>
          {unpriced.slice(0, FIRST).map(({ model, tokens }) => (
            <Row key={model} name={<span className="cb-cut">{model}</span>} hint={t('next.settings.unpriced.tokens', { tokens: formatCompact(tokens), period: t(`next.period.${period}`) })}>
              <button type="button" className="cb-link" onClick={() => setPicked({ form: 'alias', model })}>{t('next.settings.unpriced.alias')}</button>
              <button type="button" className="cb-link" onClick={() => setPicked({ form: 'price', model })}>{t('next.settings.unpriced.price')}</button>
            </Row>
          ))}
        </Card>
      )}
      <Aliases refreshToken={refreshToken} picked={picked?.form === 'alias' ? picked : null} onSaved={saved} />
      <Prices refreshToken={refreshToken} picked={picked?.form === 'price' ? picked : null} onSaved={saved} land={land} />
    </>
  )
}

function Aliases({ refreshToken, picked, onSaved }: { refreshToken: number; picked: Picked | null; onSaved: () => void }) {
  const [nonce, setNonce] = useState(0)
  const aliases = usePolled<AliasRow[]>(() => codeburn.getAliases(), [refreshToken, nonce])
  const change = useChange()
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [all, setAll] = useState(false)
  const target = useRef<HTMLInputElement>(null)
  const rows = aliases.data ?? []
  const shown = all ? rows : rows.slice(0, FIRST)

  useEffect(() => { if (picked) { setFrom(picked.model); target.current?.focus() } }, [picked])

  const save = async (write: () => Promise<ActionResult>) => {
    if (!await change.run(t('settings.aliases.actionFailed'), write)) return false
    setNonce(value => value + 1)
    onSaved()
    return true
  }
  const add = async (event: FormEvent) => {
    event.preventDefault()
    if (from.trim() && to.trim() && await save(() => codeburn.addAlias(from.trim(), to.trim()))) { setFrom(''); setTo('') }
  }

  return (
    <Card title={t('next.settings.alias.title')} hint={t('next.settings.alias.hint')}>
      <form className="cb-settings-form" onSubmit={event => void add(event)}>
        <label>{t('next.settings.alias.from')}<input className="cb-field" spellCheck={false} value={from} onChange={event => setFrom(event.target.value)} /></label>
        <label>{t('next.settings.alias.to')}<input ref={target} className="cb-field" spellCheck={false} value={to} onChange={event => setTo(event.target.value)} /></label>
        <button type="submit" className="cb-button" disabled={change.busy || !from.trim() || !to.trim()}>{t('next.settings.add')}</button>
      </form>
      <Failure failed={change.failed} />
      {aliases.error && !aliases.data ? <Unread error={aliases.error} onRetry={aliases.refresh} /> : !aliases.data ? <Reading /> : rows.length === 0 && <p className="cb-hint">{t('next.settings.alias.none')}</p>}
      {shown.map(alias => (
        <Row key={alias.from} name={<span className="cb-cut">{alias.from}</span>} hint={<span className="cb-cut">{t('next.settings.alias.as', { model: alias.to })}</span>}>
          <button type="button" className="cb-link" aria-label={t('next.filter.remove', { name: alias.from })} disabled={change.busy} onClick={() => void save(() => codeburn.removeAlias(alias.from))}>{t('next.settings.remove')}</button>
        </Row>
      ))}
      {rows.length > shown.length && <button type="button" className="cb-link cb-settings-foot" onClick={() => setAll(true)}>{t('next.settings.names.rest', { count: rows.length.toLocaleString() })}</button>}
      <p className="cb-hint cb-settings-foot"><Told text={t('next.settings.alias.local')} /></p>
    </Card>
  )
}

const RATES = ['input', 'output', 'cacheRead', 'cacheCreation'] as const
type Rate = typeof RATES[number]
const BLANK: Record<Rate, string> = { input: '', output: '', cacheRead: '', cacheCreation: '' }

/** Nothing typed is no rate. A rate is a number above zero. */
function readRate(typed: string): number | undefined | 'wrong' {
  const text = typed.trim()
  if (text === '') return undefined
  const value = Number(text)
  return Number.isFinite(value) && value > 0 ? value : 'wrong'
}

function Prices({ refreshToken, picked, onSaved, land }: { refreshToken: number; picked: Picked | null; onSaved: () => void; land: boolean }) {
  const [nonce, setNonce] = useState(0)
  const prices = usePolled<PriceOverrideList>(() => codeburn.getPriceOverrides(), [refreshToken, nonce])
  const change = useChange()
  const [model, setModel] = useState('')
  const [typed, setTyped] = useState(BLANK)
  const [asked, setAsked] = useState<string | null>(null)
  const card = useRef<HTMLDivElement>(null)
  const first = useRef<HTMLInputElement>(null)
  const rows = prices.data?.overrides ?? []
  // Said once Save is pressed: "0" is on the way to "0.27".
  const [checked, setChecked] = useState(false)
  const wrong = checked ? RATES.filter(rate => readRate(typed[rate]) === 'wrong') : []

  useEffect(() => { if (picked) { setModel(picked.model); first.current?.focus() } }, [picked])
  useEffect(() => { if (land) card.current?.scrollIntoView?.({ block: 'start' }) }, [land])

  const save = async (write: () => Promise<ActionResult>) => {
    if (!await change.run(t('settings.pricing.actionFailed'), write)) return false
    setNonce(value => value + 1)
    onSaved()
    return true
  }
  const add = async (event: FormEvent) => {
    event.preventDefault()
    setChecked(true)
    const rates: PriceRates = {}
    for (const rate of RATES) {
      const value = readRate(typed[rate])
      if (value === 'wrong') return
      if (value !== undefined) rates[rate] = value
    }
    if (!model.trim() || rates.input === undefined || rates.output === undefined) return
    if (await save(() => codeburn.setPriceOverride(model.trim(), rates))) { setModel(''); setTyped(BLANK); setChecked(false) }
  }

  return (
    <div ref={card} className="cb-settings-land">
      <Card title={t('next.settings.price.title')} hint={t('next.settings.price.hint')}>
        <form className="cb-settings-form prices" onSubmit={event => void add(event)}>
          <label className="wide">{t('next.settings.price.model')}<input className="cb-field" spellCheck={false} value={model} onChange={event => setModel(event.target.value)} /></label>
          {RATES.map((rate, i) => (
            <label key={rate}>{t(`next.settings.price.${rate}`)}<input ref={i === 0 ? first : undefined} className="cb-field" inputMode="decimal" aria-invalid={wrong.includes(rate)} value={typed[rate]} onChange={event => { setTyped({ ...typed, [rate]: event.target.value }); setChecked(false) }} /></label>
          ))}
          <button type="submit" className="cb-button" disabled={change.busy || !model.trim() || !typed.input.trim() || !typed.output.trim()}>{t('next.settings.save')}</button>
        </form>
        {wrong.length > 0 && <p className="cb-hint cb-alert" role="alert">{t('next.settings.price.wrong')}</p>}
        <p className="cb-hint">{t('next.settings.price.cache')}</p>
        <Failure failed={change.failed} />
        {prices.error && !prices.data ? <Unread error={prices.error} onRetry={prices.refresh} /> : !prices.data ? <Reading /> : rows.length === 0 && <p className="cb-hint">{t('next.settings.price.none')}</p>}
        {rows.map(row => (
          <div key={row.model} className="cb-settings-item">
            <Row name={<span className="cb-cut">{row.model}</span>} hint={rateText(row)}>
              {asked !== row.model && <button type="button" className="cb-link" aria-label={t('next.filter.remove', { name: row.model })} disabled={change.busy} onClick={() => setAsked(row.model)}>{t('next.settings.remove')}</button>}
            </Row>
            {asked === row.model && <Ask text={t('next.settings.price.ask', { model: row.model })} yes={t('next.settings.remove')} busy={change.busy} onNo={() => setAsked(null)} onYes={() => { setAsked(null); void save(() => codeburn.removePriceOverride(row.model)) }} />}
          </div>
        ))}
      </Card>
    </div>
  )
}

function rateText({ inputPerM, outputPerM, cacheReadPerM, cacheCreationPerM }: PriceOverrideRow) {
  const rates: Array<[Rate, number | undefined]> = [['input', inputPerM], ['output', outputPerM], ['cacheRead', cacheReadPerM], ['cacheCreation', cacheCreationPerM]]
  return <span className="cb-settings-rates">{rates.map(([rate, value]) => typeof value === 'number' && <span key={rate}>{t(`next.settings.price.${rate}.is`, { value: `$${value}` })}</span>)}</span>
}
