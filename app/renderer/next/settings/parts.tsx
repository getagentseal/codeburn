import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'

import { cliErrorDisplay, isColdHydrating } from '../../components/CliErrorPanel'
import { t } from '../../i18n'
import { normalizeCliError } from '../../lib/ipc'
import type { CliError } from '../../lib/types'
import { Again } from '../notices/Trouble'

/** One setting: its name, a line on what it does, its control. */
export function Row({ name, hint, mark, off, children }: { name: ReactNode; hint?: ReactNode; mark?: ReactNode; off?: boolean; children?: ReactNode }) {
  return (
    <div className={off ? 'cb-setting off' : 'cb-setting'}>
      <div>
        {mark}
        <div><b>{name}</b>{hint && <small>{hint}</small>}</div>
      </div>
      {children && <div className="cb-control">{children}</div>}
    </div>
  )
}

export function Switch({ on, label, disabled, onChange }: { on: boolean; label: string; disabled?: boolean; onChange: (on: boolean) => void }) {
  return <button type="button" role="switch" className="cb-switch" aria-checked={on} aria-label={label} disabled={disabled} onClick={() => onChange(!on)}><i /></button>
}

export function Select<T extends string>({ label, value, options, disabled, onChange }: {
  label: string
  value: T
  options: ReadonlyArray<{ value: T; label: string }>
  disabled?: boolean
  onChange: (value: T) => void
}) {
  return (
    <select className="cb-select" aria-label={label} value={value} disabled={disabled} onChange={event => onChange(event.target.value as T)}>
      {options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  )
}

export type Failed = { what: string; reason: string }

/** What went wrong in a sentence, and the reason as it was given. */
export function Failure({ failed }: { failed: Failed | null }) {
  if (!failed) return null
  return (
    <div className="cb-failure" role="alert">
      <p className="cb-hint cb-alert">{failed.what}</p>
      {failed.reason && <p className="cb-hint">{failed.reason}</p>}
    </div>
  )
}

const refused = (result: unknown): result is { ok: false; stderr?: string } =>
  typeof result === 'object' && result !== null && (result as { ok?: unknown }).ok === false

/** One change at a time. It has only worked when `run` answers true. */
export function useChange() {
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState<Failed | null>(null)
  const running = useRef(false)
  const run = useCallback(async (what: string, change: () => Promise<unknown>): Promise<boolean> => {
    if (running.current) return false
    running.current = true
    setBusy(true)
    setFailed(null)
    try {
      const result = await change()
      if (!refused(result)) return true
      setFailed({ what, reason: result.stderr?.trim() ?? '' })
    } catch (reason) {
      setFailed({ what, reason: normalizeCliError(reason).message })
    } finally {
      running.current = false
      setBusy(false)
    }
    return false
  }, [])
  return { busy, failed, setFailed, run }
}

/** Stands where something would be that could not be read. */
export function Unread({ error, onRetry }: { error: CliError; onRetry?: () => void }) {
  const told = cliErrorDisplay(error)
  // Its files are still being read for the first time: nothing is wrong.
  const early = isColdHydrating(error)
  return (
    <div className="cb-failure" role={early ? 'status' : 'alert'}>
      <p className={early ? 'cb-hint' : 'cb-hint cb-alert'}>{early ? told.title : t('next.settings.unread')}</p>
      <p className="cb-hint">{error.kind === 'not-found' ? told.title : told.message}</p>
      {onRetry && <Again onAgain={onRetry} />}
    </div>
  )
}

/** A sentence with a command in it, between backticks. */
export function Told({ text }: { text: string }) {
  return text.split('`').map((part, i) => i % 2 ? <code key={i}>{part}</code> : part)
}

export function Reading() {
  return <p className="cb-hint" role="status">{t('next.settings.reading')}</p>
}

/** What stands only for a while, a question or a form, hands the keyboard back to where it came from when it goes. */
export function useGoOn<T extends HTMLElement>() {
  const box = useRef<T>(null)
  useEffect(() => {
    const around = box.current!.parentElement!, card = around.closest('.cb-tile') ?? around
    return () => {
      setTimeout(() => {
        if (document.activeElement !== document.body) return
        const next = around.querySelector<HTMLElement>('.cb-head button:enabled, .cb-control button:last-child:enabled') ?? card.querySelector<HTMLElement>('button:enabled, input:enabled')
        next?.focus({ preventScroll: true })
      })
    }
  }, [])
  return box
}

/** For what is quickly set again: asks once more, in its own place. */
export function Remove({ name, busy, onRemove }: { name: string; busy?: boolean; onRemove: () => void }) {
  const [asked, setAsked] = useState(false), button = useRef<HTMLButtonElement>(null)
  const press = () => {
    if (busy) return
    setAsked(!asked)
    if (!asked) return
    // The row goes, so the keyboard goes on with the next one.
    const all = [...button.current!.closest('.cb-tile')?.querySelectorAll<HTMLElement>('button:enabled, input:enabled') ?? []], others = all.filter(one => one.matches('[data-remove]')), at = others.indexOf(button.current!)
    const next = others[at + 1] ?? others[at - 1] ?? all.find(one => one !== button.current)
    next?.focus()
    onRemove()
  }
  const word = t(asked ? 'next.settings.remove.ask' : 'next.settings.remove')
  return <button ref={button} type="button" data-remove className={asked ? 'cb-link cb-alert' : 'cb-link'} aria-disabled={busy || undefined} aria-label={`${word} ${name}`} onBlur={() => setAsked(false)} onClick={press}>{word}</button>
}

/** For what is lost: says what will happen and waits for an answer. Nothing is chosen in advance:
 *  the focus is on the button that leaves everything as it is. */
export function Ask({ text, yes, busy, onYes, onNo }: { text: string; yes: string; busy?: boolean; onYes: () => void; onNo: () => void }) {
  const box = useGoOn<HTMLDivElement>(), no = useRef<HTMLButtonElement>(null)
  useEffect(() => no.current?.focus(), [])
  return (
    <div ref={box} className="cb-confirm" role="group" aria-label={text} onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); onNo() } }}>
      <p>{text}</p>
      <div className="cb-acts">
        <button ref={no} type="button" className="cb-button plain" onClick={onNo}>{t('next.settings.cancel')}</button>
        <button type="button" className="cb-button" disabled={busy} onClick={onYes}>{yes}</button>
      </div>
    </div>
  )
}

/** A setting kept in this window's own storage. False when it could not be kept. */
export function keep(key: string, value: string): boolean {
  try {
    globalThis.localStorage.setItem(key, value)
    return globalThis.localStorage.getItem(key) === value
  } catch { return false }
}

export function kept(key: string): string | null {
  try { return globalThis.localStorage?.getItem(key) ?? null } catch { return null }
}
