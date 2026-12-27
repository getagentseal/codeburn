import { useEffect, useRef, useState } from 'react'

import type { Accent } from '../lib/accent'
import type { AppSettings, ThemeChoice } from '../lib/appSettings'
import { CURRENCY_CODES, CURRENCY_NAMES } from '../lib/currency'
import { t } from '../lib/i18n'
import { TRAY_BADGE_SUPPORTED } from '../lib/platform'
import { track } from '../lib/telemetry'
import { EMPTY_UPDATE, badgeAction, badgeLabel, badgeVisible, helpText, runUpdateAction, subscribeUpdate, type UpdateState } from '../lib/update'
import { ColorPanel } from './ColorPanel'
import { ArrowDown, Glyph, MARK_PATH, WarningIcon } from './Icons'
import { Button, Menu, Overlay, SquareButton, type MenuEntry } from './parts'

export type HeaderActions = {
  onArrange: () => void
  onAccent: (accent: Accent) => void
  onTheme: (theme: ThemeChoice) => void
  onCurrency: (code: string) => void
  onTrayBadge: (isOn: boolean) => void
  onSettings: (section?: string) => void
  onQuit: () => void
}

/// The name, an update when there is one, and the ways to change the window.
export function Header({ settings, currency, version, canArrange, actions }: {
  settings: AppSettings
  currency: string
  version: string
  canArrange: boolean
  actions: HeaderActions
}) {
  const [isColoring, setColoring] = useState(false)
  const color = useRef<HTMLButtonElement>(null)
  return (
    <header className="head">
      <svg width="17" height="17" viewBox="60 40 880 920" aria-hidden="true">
        <defs>
          <linearGradient id="head-flame" gradientUnits="userSpaceOnUse" x1="300" y1="70" x2="620" y2="930">
            <stop stopColor="#ffc23d" />
            <stop offset=".5" stopColor="#ff7a1a" />
            <stop offset="1" stopColor="#e8452a" />
          </linearGradient>
        </defs>
        <path fill="url(#head-flame)" fillRule="evenodd" d={MARK_PATH} />
      </svg>
      <h1>CodeBurn</h1>
      <UpdateBadge />
      {canArrange && <SquareButton label={t('Arrange sections')} onClick={actions.onArrange}><Glyph name="arrange" /></SquareButton>}
      <SquareButton ref={color} label={t('Appearance')} className="is-tinted" isOn={isColoring} aria-expanded={isColoring} onClick={() => setColoring(!isColoring)}>
        <Glyph name="color" />
      </SquareButton>
      {isColoring && (
        <Overlay anchor={color} label={t('Appearance')} className="color-panel" onClose={() => setColoring(false)}>
          <ColorPanel accent={settings} theme={settings.theme} onAccent={actions.onAccent} onTheme={actions.onTheme} />
        </Overlay>
      )}
      <SettingsMenu {...{ settings, currency, version, canArrange, actions }} />
    </header>
  )
}

function SettingsMenu({ settings, currency, version, canArrange, actions }: Parameters<typeof Header>[0]) {
  const [page, setPage] = useState<'main' | 'currency' | null>(null)
  const button = useRef<HTMLButtonElement>(null)

  const main: MenuEntry[] = [
    ...(canArrange ? [{ label: t('Arrange sections'), act: actions.onArrange }] : []),
    { label: t('Currency'), hasMore: true, keepsOpen: true, act: () => setPage('currency') },
    ...(TRAY_BADGE_SUPPORTED
      ? [{ label: t("Show today's cost in tray"), isOn: settings.trayBadge, act: () => actions.onTrayBadge(!settings.trayBadge) }]
      : []),
    'divider',
    { label: t('Settings…'), act: () => actions.onSettings() },
    { label: t('Check for Updates'), act: () => actions.onSettings('about#check') },
    ...(version ? [{ label: t('Version %@', version), isDisabled: true, act: () => {} }] : []),
    'divider',
    { label: t('Quit CodeBurn'), act: actions.onQuit },
  ]
  const currencies: MenuEntry[] = [
    { heading: t('Currency') },
    ...CURRENCY_CODES.map(code => ({ label: `${code} · ${t(CURRENCY_NAMES[code])}`, isOn: code === currency, act: () => actions.onCurrency(code) })),
  ]
  return (
    <>
      <SquareButton ref={button} label={t('Settings')} isOn={page !== null} aria-haspopup="menu" aria-expanded={page !== null} onClick={() => setPage(page ? null : 'main')}>
        <Glyph name="settings" />
      </SquareButton>
      {page && <Menu anchor={button} label={t('Settings')} entries={page === 'main' ? main : currencies} onClose={() => setPage(null)} />}
    </>
  )
}

/// There only when there is something to say. A failed check retries the check, a signed build
/// downloads and then restarts into the update, an unsigned one opens its release page, and the
/// tooltip carries the whole story.
function UpdateBadge() {
  const [update, setUpdate] = useState<UpdateState>(EMPTY_UPDATE)
  useEffect(() => subscribeUpdate(setUpdate), [])
  if (!badgeVisible(update)) return null
  return (
    <Button
      isSmall
      className="update-badge"
      title={helpText(update)}
      disabled={update.downloading || update.cliUpdate.running}
      onClick={() => {
        const action = badgeAction(update)
        track('update_click', { action })
        runUpdateAction(action, update.status)
      }}
    >
      {update.status?.error ? <WarningIcon size={11} className="is-warning" /> : <ArrowDown size={11} strokeWidth={2} />}
      <span>{badgeLabel(update)}</span>
    </Button>
  )
}
