import { useEffect, useRef, useState } from 'react'

import { t } from '../../i18n'
import { codeburn } from '../../lib/ipc'
import { motionClass } from '../../lib/motion'
import { isIdeHost, mayChange } from '../../lib/platform'
import type { ClaudeConfigSelector, CompanionStatus, Period, Scope } from '../../lib/types'
import type { SettingsPane } from '../../sections/Settings'
import { Bar } from '../frame/Bar'
import { pageName } from '../frame/Sidebar'
import { Card, Page } from '../overview/Card'
import { useKept } from '../place'
import { AboutPart } from './About'
import { AppearancePart } from './Appearance'
import { ComputersPart } from './Computers'
import { ExportPart } from './Export'
import { GeneralPart } from './General'
import { MenuBarPart } from './MenuBar'
import { PricesPart } from './Prices'
import { PrivacyPart } from './Privacy'
import { ProjectsPart } from './Projects'
import { TeamPart } from './Team'
import { ToolsPart } from './Tools'
import './settings.css'

const PARTS = ['general', 'appearance', 'tools', 'projects', 'prices', 'computers', 'export', 'team', 'privacy', 'menubar', 'about'] as const
export type Part = typeof PARTS[number]

/** Where each pane of the settings before is now. */
const PART_OF: Record<SettingsPane, Part> = {
  general: 'general', providers: 'tools', projects: 'projects', aliases: 'prices', pricing: 'prices', plans: 'general',
  devices: 'computers', export: 'export', sharing: 'team', privacy: 'privacy', menubar: 'menubar',
}

export function SettingsPage({ period, refreshToken = 0, initialPane = 'general', claudeConfigs, claudeConfigSource = null, onConfigMutated, scope = 'local', onScopeChange, projectFiltered = false }: {
  period: Period
  refreshToken?: number
  initialPane?: SettingsPane
  claudeConfigs?: ClaudeConfigSelector
  claudeConfigSource?: string | null
  onConfigMutated?: () => void
  scope?: Scope
  onScopeChange?: (scope: string) => void
  projectFiltered?: boolean
}) {
  const [part, setPart] = useKept<Part>('part', PART_OF[initialPane])
  const [asked, setAsked] = useState(initialPane)
  const page = useRef<HTMLDivElement>(null)
  const companion = useCompanion()
  // An editor sets the look itself, and only Windows keeps its menu bar app's settings here.
  // A page of `codeburn web` that only reads keeps nothing but its own look. The projects of a limited command are fixed.
  const { project = [], exclude = [] } = codeburn?.web?.scope ?? {}, fixed = project.length + exclude.length > 0
  const shown = PARTS.filter(name => (mayChange() || name === 'appearance' || name === 'about') && !(name === 'projects' && fixed) && (name !== 'appearance' || !isIdeHost()) && (name !== 'menubar' || companion === undefined || (companion?.supported && companion.menuBar)))
  const listed = shown.filter(name => name !== 'menubar' || companion)
  const at = shown.includes(part) ? part : shown[0]!

  if (asked !== initialPane) { setAsked(initialPane); setPart(PART_OF[initialPane]) }

  const open = (next: Part) => {
    setPart(next)
    const body = page.current?.closest('.body')
    if (body) body.scrollTop = 0
  }

  return (
    <>
      <Bar title={pageName('settings')} sub={t(`next.settings.at.${at}`)} />
      <div className={motionClass('body', 'section-fade')}>
        <Page ref={page}>
          <div className="cb-settings">
            <nav className="cb-settings-menu" aria-label={t('settings.rail.ariaLabel')}>
              {listed.map(name => (
                <button key={name} type="button" className="cb-page" aria-current={name === at ? 'page' : undefined} onClick={() => open(name)}>
                  {t(`next.settings.at.${name}`)}
                </button>
              ))}
            </nav>
            <div className="cb-settings-cards" key={at}>
              {at === 'general' && <GeneralPart {...{ period, refreshToken, claudeConfigs, claudeConfigSource, onConfigMutated, scope, onScopeChange, projectFiltered }} />}
              {!mayChange() && <Card title={t('web.settings')} hint={t('web.settings.hint')} />}
              {at === 'appearance' && <AppearancePart />}
              {at === 'tools' && <ToolsPart refreshToken={refreshToken} />}
              {at === 'projects' && <ProjectsPart refreshToken={refreshToken} onConfigMutated={onConfigMutated} />}
              {at === 'prices' && <PricesPart period={period} refreshToken={refreshToken} onConfigMutated={onConfigMutated} land={initialPane === 'pricing'} />}
              {at === 'computers' && <ComputersPart {...{ period, refreshToken, scope, onScopeChange, projectFiltered }} />}
              {at === 'export' && <ExportPart refreshToken={refreshToken} period={period} />}
              {at === 'team' && <TeamPart />}
              {at === 'privacy' && <PrivacyPart onOpen={open} />}
              {at === 'menubar' && <MenuBarPart refreshToken={refreshToken} />}
              {at === 'about' && <AboutPart />}
            </div>
          </div>
        </Page>
      </div>
    </>
  )
}

/** Undefined until it is known, null where it can't be told. */
function useCompanion(): CompanionStatus | null | undefined {
  const [status, setStatus] = useState<CompanionStatus | null | undefined>(() => codeburn?.companionStatus ? undefined : null)
  useEffect(() => {
    let live = true
    codeburn?.companionStatus?.().then(next => { if (live) setStatus(next) }).catch(() => { if (live) setStatus(null) })
    return () => { live = false }
  }, [])
  return status
}
