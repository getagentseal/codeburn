import { createContext, useContext, useLayoutEffect, useRef, type ReactNode } from 'react'

import { cliErrorDisplay } from '../../components/CliErrorPanel'
import { t } from '../../i18n'
import { displayVersion, isMacPlatform } from '../../lib/platform'
import type { CliError } from '../../lib/types'
import { codeburn } from '../../lib/ipc'
import { Bar } from '../frame/Bar'
import { Card } from '../overview/Card'
import { Copy } from '../Copy'
import './notices.css'

/** Reads everything again. A page outside the app has nothing to offer here. */
export const RetryContext = createContext<(() => void) | null>(null)

/** Reads what failed once more, or everything. Goes away while it reads, and leaves the focus to the bar. */
export function Again({ look = 'cb-button plain', disabled, onAgain }: { look?: 'cb-button plain' | 'cb-link'; disabled?: boolean; onAgain?: () => void }) {
  const all = useContext(RetryContext), retry = onAgain ?? all, button = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    const own = button.current
    return () => { if (own && document.activeElement === own) [...document.querySelectorAll<HTMLElement>('.cb-bar button')].at(-1)?.focus() }
  }, [])
  return retry && <button ref={button} type="button" className={look} disabled={disabled} onClick={retry}>{t('next.plans.again')}</button>
}

export type TroubleKind = 'soon' | 'missing' | 'access' | 'engine' | 'blocked' | 'unread'

const INSTALL = 'npm i -g codeburn'

/** Stands where a page would be that has nothing to show: what happened, and what to do. */
export function Trouble({ kind, reason }: { kind: TroubleKind; reason: string }) {
  const title = kind === 'blocked' ? 'engine' : kind
  const what = {
    soon: 'next.notice.soon.do',
    missing: 'next.notice.missing.do',
    access: isMacPlatform() ? 'next.notice.access.mac' : 'next.notice.access.other',
    engine: 'next.notice.engine.do',
    blocked: 'next.notice.engine.blocked',
    unread: 'next.notice.unread.do',
  }[kind]
  return (
    <Alone title={t(`next.notice.${title}`)} act={<Again />}>
      <p>{t(what).split('`').map((part, i) => i % 2 ? <code key={i}>{part}</code> : part)}</p>
      {kind === 'missing' && <div className="cb-code"><pre>{INSTALL}</pre><Copy label={t('next.sess.copy.short')} text={() => INSTALL} look="button" /></div>}
      {kind === 'unread' && <Reason text={reason} />}
    </Alone>
  )
}

/** Above the numbers of a page that are from before, because the last read failed. */
export function Stale({ error, className = '' }: { error: CliError; className?: string }) {
  return (
    <p className={`cb-hint ${className}`.trim()} role="status">
      {t('next.notice.last.unknown')} {t('next.notice.reason', { reason: cliErrorDisplay(error).message })}
      {' '}<Again look="cb-link" />
    </p>
  )
}

/** A page that stopped working. The bar above it stays, so there is a way on. */
export function Crash({ page, error, stack }: { page: string; error: Error; stack: string | null }) {
  const reason = error.message || String(error)
  const report = [String(error), stack?.trim(), `CodeBurn ${displayVersion()}, ${codeburn.platform}`].filter(Boolean).join('\n')
  return (
    <>
      <Bar title={page} />
      <div className="body">
        <Alone title={t('next.notice.crash')} act={<button type="button" className="cb-button" onClick={() => window.location.reload()}>{t('next.notice.crash.reload')}</button>}>
          <p>{t('next.notice.crash.do')}</p>
          <Reason text={reason} />
          <details className="cb-more">
            <summary>{t('next.notice.crash.report')}</summary>
            <div className="cb-code"><pre>{report}</pre><Copy label={t('next.sess.copy.short')} text={() => report} look="button" /></div>
          </details>
        </Alone>
      </div>
    </>
  )
}

function Reason({ text }: { text: string }) {
  return <p className="cb-hint">{t('next.notice.reason', { reason: text })}</p>
}

function Alone({ title, act, children }: { title: string; act: ReactNode; children: ReactNode }) {
  return (
    <div className="cb cb-content cb-notice-trouble">
      <Card title={title} action={act}>
        <div className="says">{children}</div>
      </Card>
    </div>
  )
}
