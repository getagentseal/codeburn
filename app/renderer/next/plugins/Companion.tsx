import { useCallback, useEffect, useRef, useState } from 'react'

import { t } from '../../i18n'
import { codeburn, normalizeCliError } from '../../lib/ipc'
import { MENUBAR_QUOTA_PROVIDERS } from '../../lib/menubarProviders'
import { isMacPlatform, isWindowsPlatform } from '../../lib/platform'
import type { CompanionActionResult, CompanionStatus, MacMenubarInstall, MacMenubarStatus } from '../../lib/types'
import { Card, Ghost } from '../overview/Card'
import { Ask, Failure, Row, Switch, type Failed } from '../settings/parts'

const POLL_MS = 4000

type App = {
  installed: boolean
  canInstall: boolean
  canRemove: boolean
  running: boolean
  version: string | null
  dock: boolean
  outdated: boolean
  /** Too old to be told anything from here. */
  locked: boolean
  /** Windows finishes the installation when it starts again. */
  restart: boolean
}
type Answer = { app: App | null; error?: string; leftover?: string }

const ofMac = (s: MacMenubarStatus): App | null => s.supported ? { ...s, canRemove: true, locked: s.outdated, restart: false } : null
const ofWindows = (s: CompanionStatus): App | null => s.supported ? {
  installed: !!s.installed, canInstall: !!s.canInstall, canRemove: !!s.canInstall, running: !!s.running, version: s.version ?? null,
  dock: s.sidebar, outdated: !!s.outdated, locked: false, restart: !!s.restartRequired,
} : null

const macAnswer = ({ ok, error, status, leftovers }: MacMenubarInstall): Answer => ({ app: ofMac(status), error: ok ? undefined : error ?? '', leftover: ok ? leftovers?.[0] : undefined })
const windowsAnswer = ({ ok, error, status }: CompanionActionResult): Answer => ({ app: ofWindows(status), error: ok ? undefined : error ?? '' })

type Host = Record<'read' | 'install' | 'open' | 'quit' | 'uninstall', () => Promise<Answer> | undefined> & {
  dock: (on: boolean) => Promise<Answer> | undefined
  /** Windows keeps its settings on the Settings page. */
  settings?: () => Promise<Answer> | undefined
}

const MAC: Host = {
  read: () => codeburn.macMenubarStatus?.().then(s => ({ app: ofMac(s) })),
  install: () => codeburn.macMenubarInstall?.().then(macAnswer),
  open: () => codeburn.macMenubarOpen?.().then(s => ({ app: ofMac(s) })),
  dock: on => codeburn.macMenubarSetDock?.(on).then(s => ({ app: ofMac(s) })),
  settings: () => codeburn.macMenubarSettings?.().then(macAnswer),
  quit: () => codeburn.macMenubarQuit?.().then(macAnswer),
  uninstall: () => codeburn.macMenubarUninstall?.().then(macAnswer),
}
const WINDOWS: Host = {
  read: () => codeburn.companionStatus?.().then(s => ({ app: ofWindows(s) })),
  install: () => codeburn.companionInstall?.().then(windowsAnswer),
  open: () => codeburn.companionOpen?.().then(s => ({ app: ofWindows(s) })),
  dock: on => codeburn.companionSetDock?.(on).then(s => ({ app: ofWindows(s) })),
  quit: () => codeburn.companionQuit?.().then(windowsAnswer),
  uninstall: () => codeburn.companionUninstall?.().then(windowsAnswer),
}

type Action = Exclude<keyof Host, 'read'>
const ERRORS: Record<Action, string> = {
  install: 'plugins.menuBar.errorInstall', open: 'next.plugins.app.unopened', dock: 'next.settings.notSaved',
  settings: 'plugins.menuBar.errorSettings', quit: 'plugins.menuBar.errorQuit', uninstall: 'plugins.menuBar.errorUninstall',
}

/** The menu bar app, a program of its own beside this one. Nothing where there is none. */
export function Companion({ onSettings }: { onSettings?: () => void }) {
  const host = isMacPlatform() ? MAC : WINDOWS
  // Undefined until it is known, null where there is none.
  const [app, setApp] = useState<App | null>()
  const [busy, setBusy] = useState<Action | null>(null)
  const [failed, setFailed] = useState<Failed | null>(null)
  const [leftover, setLeftover] = useState<string>()
  const [phase, setPhase] = useState<string | null>(null)
  const [asked, setAsked] = useState<'quit' | 'uninstall' | null>(null)
  const held = useRef('')
  const alive = useRef(true)

  // Asked every few seconds, so the page is drawn again only when something is different.
  const take = useCallback((next: App | null) => {
    const key = JSON.stringify(next)
    if (key === held.current || !alive.current) return
    held.current = key
    setApp(next)
  }, [])
  const read = useCallback(() => {
    const asked = host.read()
    if (asked) asked.then(answer => take(answer.app)).catch(() => setApp(was => was ?? null))
    else setApp(null)
  }, [host, take])

  useEffect(() => {
    alive.current = true
    read()
    const timer = setInterval(() => { if (document.visibilityState !== 'hidden') read() }, POLL_MS)
    return () => { alive.current = false; clearInterval(timer) }
  }, [read])

  if (app === undefined && (isMacPlatform() || isWindowsPlatform())) return <Ghost wide="three" label={t('next.plugins.app')} />
  if (!app) return null

  const act = async (action: Action, call: () => Promise<Answer> | undefined) => {
    if (busy) return
    setBusy(action)
    setFailed(null)
    setLeftover(undefined)
    setAsked(null)
    const quiet = action === 'install' ? codeburn.onMacMenubarProgress?.(setPhase) : undefined
    try {
      const answer = await call()
      if (!answer) setFailed({ what: t(ERRORS[action]), reason: '' })
      else {
        take(answer.app)
        setLeftover(answer.leftover)
        if (answer.error !== undefined) setFailed({ what: t(ERRORS[action]), reason: answer.error })
      }
    } catch (reason) {
      setFailed({ what: t(ERRORS[action]), reason: normalizeCliError(reason).message })
    } finally {
      quiet?.()
      setPhase(null)
      setBusy(null)
      read()
    }
  }

  const state = !app.installed ? 'none' : app.running ? 'running' : 'stopped'
  const openSettings = host.settings ? () => void act('settings', host.settings!) : onSettings
  const dockHint = app.locked ? 'plugins.menuBar.updateHint' : app.restart ? 'next.plugins.app.restart' : app.running ? 'next.plugins.dock.hint' : 'next.plugins.dock.closed'

  return (
    <Card
      wide="three"
      title={t('next.plugins.app')}
      hint={app.version && app.installed ? t(`next.plugins.app.${state}.version`, { version: app.version }) : t(`next.plugins.app.${state}`)}
    >
      {!app.installed && (
        <Row name={t('next.plugins.app.what')} hint={app.canInstall ? undefined : t('next.plugins.app.website')}>
          {app.canInstall && <button type="button" className="cb-button" disabled={busy !== null} onClick={() => void act('install', host.install)}>{t(busy === 'install' ? 'next.plugins.installing' : 'next.plugins.install')}</button>}
        </Row>
      )}
      {app.installed && app.outdated && (
        <Row name={t('next.plugins.app.old')} hint={t(app.canInstall ? 'next.plugins.app.old.hint' : 'next.plugins.app.old.website')}>
          {app.canInstall && <button type="button" className="cb-button" disabled={busy !== null} onClick={() => void act('install', host.install)}>{t(busy === 'install' ? 'next.plugins.updating' : 'next.plugins.update')}</button>}
        </Row>
      )}
      {busy === 'install' && phase && <p className="cb-hint" role="status">{phase}</p>}
      {app.installed && !app.running && (
        <Row name={t('next.plugins.app.open')} hint={t(app.restart ? 'next.plugins.app.restart' : 'next.plugins.app.what')}>
          <button type="button" className="cb-button plain" disabled={busy !== null || app.restart} onClick={() => void act('open', host.open)}>{t('next.plugins.open')}</button>
        </Row>
      )}
      {app.installed && (
        <Row name={t('settings.dock.heading')} hint={t(dockHint)}>
          <Switch label={t('settings.dock.heading')} on={app.dock} disabled={busy !== null || !app.running || app.locked || app.restart} onChange={on => void act('dock', () => host.dock(on))} />
        </Row>
      )}
      {app.running && openSettings && (
        <Row name={t('next.plugins.app.settings')} hint={t(app.locked ? 'plugins.menuBar.updateHint' : 'next.plugins.app.settings.hint')}>
          <button type="button" className="cb-link" disabled={busy !== null || app.locked} onClick={openSettings}>{t('next.plugins.show')}</button>
        </Row>
      )}
      {app.installed && (app.running || app.canRemove) && (
        <Row name={t(app.running && app.canRemove ? 'next.plugins.app.end' : app.running ? 'next.plugins.app.end.quit' : 'next.plugins.app.end.remove')} hint={app.locked ? t('plugins.menuBar.updateHint') : undefined}>
          {app.running && <button type="button" className="cb-link" disabled={busy !== null || app.locked} onClick={() => setAsked('quit')}>{t('plugins.menuBar.quit')}</button>}
          {app.canRemove && <button type="button" className="cb-link" disabled={busy !== null || app.locked} onClick={() => setAsked('uninstall')}>{t('plugins.menuBar.uninstall')}</button>}
        </Row>
      )}
      {asked && <Ask text={t(`next.plugins.app.ask.${asked}`)} yes={t(`plugins.menuBar.${asked}`)} busy={busy !== null} onNo={() => setAsked(null)} onYes={() => void act(asked, host[asked])} />}
      <Failure failed={failed} />
      {leftover && <p className="cb-hint" role="status">{t('plugins.menuBar.leftoverNote', { path: leftover })}</p>}
      <details className="cb-more">
        <summary>{t('next.plugins.app.more')}</summary>
        <ul className="cb-plugins-points">
          {['menuBar.about.spend', 'menuBar.about.panel', 'menuBar.about.refresh', 'menuBar.about.settings', 'capacityDock.about.rail', 'capacityDock.about.tileFill', 'capacityDock.about.hover', 'capacityDock.about.settings'].map(key => <li key={key}>{t(`plugins.${key}`)}</li>)}
        </ul>
        <p className="cb-hint">{t('next.plugins.app.tools', { names: MENUBAR_QUOTA_PROVIDERS.join(', ') })}</p>
      </details>
    </Card>
  )
}
