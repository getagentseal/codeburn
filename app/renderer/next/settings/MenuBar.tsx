import { useCallback, useEffect, useRef, useState } from 'react'

import { ProviderLogo } from '../../components/ProviderLogo'
import { usePolled } from '../../hooks/usePolled'
import { t } from '../../i18n'
import { codeburn, normalizeCliError } from '../../lib/ipc'
import { PROVIDER_NAMES, QUOTA_PROVIDERS, readDisabledProviders } from '../../lib/providers'
import type { CliError, QuotaProvider, TrayPrefs } from '../../lib/types'
import { ACCENTS, DOCK_GAUGE_SHAPES, DOCK_THEMES, MENUBAR_PERIODS, METRICS, QUOTA_CADENCES, SCALE_MAX, SCALE_MIN, SCALE_STEP, STARTUP_APPS_SETTINGS_URL, TERMINALS, USAGE_CADENCES } from '../../sections/SettingsTray'
import { Outside } from '../Outside'
import { Card } from '../overview/Card'
import { percentText } from '../text'
import { Failure, Reading, Row, Select, Switch, Unread, useChange } from './parts'

type Patch = { app: Partial<TrayPrefs['app']> } | { dock: Partial<TrayPrefs['dock']> } | { launchAtLogin: boolean }
type Tray = { prefs: TrayPrefs; busy: boolean; save: (patch: Patch) => Promise<void> }

const named = (options: ReadonlyArray<{ value: string; labelKey: string }>) => options.map(({ value, labelKey }) => ({ value, label: t(labelKey) }))
const nameOf = (id: string) => PROVIDER_NAMES[id as keyof typeof PROVIDER_NAMES] ?? id

/** The settings of the menu bar app on Windows, in the files it reads itself. On a
 *  Mac that app has a window of its own for them. */
export function MenuBarPart({ refreshToken }: { refreshToken: number }) {
  const [prefs, setPrefs] = useState<TrayPrefs | null>(null)
  const [error, setError] = useState<CliError | null>(null)
  // Shows at once and goes back when it could not be saved.
  const [pending, setPending] = useState<Patch | null>(null)
  const change = useChange()

  const read = useCallback(async () => {
    setError(null)
    try {
      const next = await codeburn.trayPrefs?.()
      if (next) setPrefs(next)
      else setError({ kind: 'nonzero', message: '' })
    } catch (reason) { setError(normalizeCliError(reason)) }
  }, [])
  useEffect(() => { void read() }, [read])

  const save = async (patch: Patch) => {
    setPending(patch)
    // Each answers with everything as it is saved, which can differ from what was asked for.
    await change.run(t('next.settings.notSaved'), async () => {
      const next = 'app' in patch ? await codeburn.setTrayAppPref?.(patch.app) : 'dock' in patch ? await codeburn.setTrayDockPref?.(patch.dock) : await codeburn.setLaunchAtLogin?.(patch.launchAtLogin)
      if (!next) return { ok: false }
      setPrefs(next)
    })
    setPending(null)
  }

  if (!prefs) return <Card title={t('next.settings.at.menubar')} hint={t('next.settings.tray.hint')}>{error ? <Unread error={error} onRetry={() => void read()} /> : <Reading />}</Card>
  const shown: TrayPrefs = {
    ...prefs,
    app: { ...prefs.app, ...(pending && 'app' in pending ? pending.app : null) },
    dock: { ...prefs.dock, ...(pending && 'dock' in pending ? pending.dock : null) },
    launchAtLogin: pending && 'launchAtLogin' in pending ? pending.launchAtLogin : prefs.launchAtLogin,
  }
  const tray: Tray = { prefs: shown, busy: change.busy, save }

  return (
    <>
      {change.failed && <Card title={t('next.settings.at.menubar')}><Failure failed={change.failed} /></Card>}
      <TrayIcon {...tray} />
      <Dock {...tray} refreshToken={refreshToken} />
    </>
  )
}

function TrayIcon({ prefs: { app, launchAtLogin, launchAtLoginManaged }, busy, save }: Tray) {
  return (
    <>
      <Card className="half" title={t('next.settings.at.menubar')} hint={t('next.settings.tray.hint')}>
        <Row name={t('next.settings.tray.metric')} hint={t('next.settings.tray.metric.hint')}>
          <Select label={t('next.settings.tray.metric')} value={app.metric} options={named(METRICS)} disabled={busy} onChange={metric => void save({ app: { metric } })} />
        </Row>
        <Row name={t('next.settings.tray.period')} hint={t('next.settings.tray.period.hint')}>
          <Select label={t('next.settings.tray.period')} value={app.menubarPeriod} options={named(MENUBAR_PERIODS)} disabled={busy} onChange={menubarPeriod => void save({ app: { menubarPeriod } })} />
        </Row>
        <Row name={t('next.settings.tray.badge')} hint={t('next.settings.tray.badge.hint')}>
          <Switch label={t('next.settings.tray.badge')} on={app.trayBadge} disabled={busy} onChange={trayBadge => void save({ app: { trayBadge } })} />
        </Row>
        <Row name={t('next.settings.tray.color')} hint={t('next.settings.tray.color.hint')}>
          <i className="cb-settings-dot" aria-hidden="true" style={{ background: ACCENTS.find(({ id }) => id === app.accent)?.base }} />
          <Select label={t('next.settings.tray.color')} value={app.accent} options={ACCENTS.map(({ id, labelKey }) => ({ value: id, label: t(labelKey) }))} disabled={busy} onChange={accent => void save({ app: { accent } })} />
        </Row>
      </Card>
      <Card className="half" title={t('next.settings.tray.runs')} hint={t('next.settings.tray.runs.hint')}>
        <Row name={t('settings.tray.usageLabel')} hint={t('next.settings.tray.usage.hint')}>
          <Select label={t('settings.tray.usageLabel')} value={String(app.usageRefreshSeconds)} options={named(USAGE_CADENCES)} disabled={busy} onChange={value => void save({ app: { usageRefreshSeconds: Number(value) } })} />
        </Row>
        <Row name={t('next.settings.tray.limits')} hint={t('next.settings.tray.limits.hint')}>
          <Select label={t('next.settings.tray.limits')} value={String(app.quotaCadenceSeconds)} options={named(QUOTA_CADENCES)} disabled={busy} onChange={value => void save({ app: { quotaCadenceSeconds: Number(value) } })} />
        </Row>
        <Row name={t('settings.tray.terminalLabel')} hint={t('next.settings.tray.terminal.hint')}>
          <Select label={t('settings.tray.terminalLabel')} value={app.terminal} options={TERMINALS} disabled={busy} onChange={terminal => void save({ app: { terminal } })} />
        </Row>
        <Row name={t('next.settings.tray.login')} hint={t(launchAtLoginManaged ? 'settings.tray.launchAtLoginManagedHint' : 'next.settings.tray.login.hint')}>
          {launchAtLoginManaged
            ? <Outside url={STARTUP_APPS_SETTINGS_URL}>{t('settings.tray.openStartupApps')}</Outside>
            : <Switch label={t('next.settings.tray.login')} on={launchAtLogin} disabled={busy} onChange={on => void save({ launchAtLogin: on })} />}
        </Row>
      </Card>
    </>
  )
}

function Dock({ prefs: { dock }, busy, save, refreshToken }: Tray & { refreshToken: number }) {
  const quota = usePolled<QuotaProvider[]>(() => codeburn.getQuota(false, readDisabledProviders()), [refreshToken])
  const connected = (quota.data ?? []).filter(({ connection }) => connection === 'connected').map(({ provider }) => provider as string)
  // Also what is on the dock but no longer connected, so it can be taken off.
  const offered = QUOTA_PROVIDERS.filter(id => dock.providers.includes(id) || connected.includes(id))
  const last = (id: string) => dock.providers.includes(id) && connected.includes(id) && dock.providers.filter(other => connected.includes(other)).length === 1
  const resting = (dock.providers.length > 0 ? dock.providers : offered).map(id => ({ value: id as string, label: nameOf(id) }))

  return (
    <>
      <Card className="half" title={t('settings.dock.heading')} hint={t('next.settings.dock.hint')}>
        <Row name={t('next.settings.dock.show')} hint={t('next.settings.dock.show.hint')}>
          <Switch label={t('settings.dock.showRailAriaLabel')} on={dock.enabled} disabled={busy} onChange={enabled => void save({ dock: { enabled } })} />
        </Row>
        <Row name={t('next.settings.dock.resting')} hint={t('next.settings.dock.resting.hint')}>
          {resting.length > 0
            ? <Select label={t('next.settings.dock.resting')} value={dock.preferred ?? resting[0]!.value} options={resting} disabled={busy} onChange={preferred => void save({ dock: { preferred } })} />
            : <span className="cb-hint">{t('next.settings.dock.nothing')}</span>}
        </Row>
        <Size scale={dock.scale} save={save} />
        <Row name={t('next.settings.dock.surface')} hint={t('next.settings.dock.surface.hint')}>
          <Select label={t('next.settings.dock.surface')} value={dock.theme} options={named(DOCK_THEMES)} disabled={busy} onChange={theme => void save({ dock: { theme } })} />
        </Row>
        <Row name={t('next.settings.dock.gauge')} hint={t('next.settings.dock.gauge.hint')}>
          <Select label={t('next.settings.dock.gauge')} value={dock.gaugeShape} options={named(DOCK_GAUGE_SHAPES)} disabled={busy} onChange={gaugeShape => void save({ dock: { gaugeShape } })} />
        </Row>
      </Card>
      <Card className="half" title={t('next.settings.dock.plans')} hint={t('next.settings.dock.plans.hint')}>
        {offered.length === 0 && (quota.error ? <Unread error={quota.error} onRetry={quota.refresh} /> : quota.data ? <p className="cb-hint">{t('next.settings.dock.nothing.hint')}</p> : <Reading />)}
        {offered.map(id => {
          const on = dock.providers.includes(id)
          const locked = last(id)
          return (
            <Row
              key={id}
              mark={<span className="cb-mark"><ProviderLogo provider={id} /></span>}
              name={nameOf(id)}
              hint={locked ? t('next.settings.dock.last') : quota.data && !connected.includes(id) ? t('next.settings.dock.out') : undefined}
            >
              <Switch label={t('settings.dock.providerSwitchLabel', { provider: nameOf(id) })} on={on} disabled={busy || locked} onChange={next => void save({ dock: { providers: next ? [...dock.providers, id] : dock.providers.filter(other => other !== id) } })} />
            </Row>
          )
        })}
      </Card>
    </>
  )
}

/** Dragging sends a value many times a second: only the newest waits for the one being saved. */
function Size({ scale, save }: { scale: number; save: Tray['save'] }) {
  const [moved, setMoved] = useState<number | null>(null)
  const next = useRef<number | null>(null)
  const saving = useRef(false)
  const value = moved ?? scale

  const move = async (to: number) => {
    setMoved(to)
    next.current = to
    if (saving.current) return
    saving.current = true
    while (next.current !== null) {
      const now = next.current
      next.current = null
      await save({ dock: { scale: now } })
    }
    saving.current = false
    setMoved(null)
  }

  return (
    <Row name={t('settings.dock.sizeLabel')} hint={percentText(value)}>
      <input type="range" className="cb-settings-range" aria-label={t('settings.dock.sizeAriaLabel')} aria-valuetext={percentText(value)} min={SCALE_MIN} max={SCALE_MAX} step={SCALE_STEP} value={value} onChange={event => void move(Number(event.target.value))} />
    </Row>
  )
}
