import { useState } from 'react'

import { AboutModal } from '../../components/AboutModal'
import { chord, useSidebarCollapsed } from '../../components/Sidebar'
import { t } from '../../i18n'
import { displayVersion } from '../../lib/platform'
import { useRefreshedLabel, type Refreshed } from '../../lib/refreshed'
import { PAGES, type Section } from '../../pages'
import { Icon, type IconName } from '../icons'

/** What happened, what to do about it, the app itself. */
const GROUPS: Section[][] = [
  ['overview', 'sessions', 'spend', 'models'],
  ['pullRequests', 'optimize', 'compare', 'periods', 'plans'],
  ['plugins', 'settings'],
]

const ICONS: Record<Section, IconName> = {
  overview: 'overview', sessions: 'sessions', spend: 'breakdown', models: 'model', pullRequests: 'pulls', optimize: 'optimize',
  compare: 'compare', periods: 'calendar', plans: 'plans', plugins: 'plugins', settings: 'settings',
}

const KEYS = new Map(PAGES.map(page => [page.id, page.key]))

export function Sidebar({ active, onNavigate, refreshed, onRefresh }: {
  active: Section
  onNavigate: (section: Section) => void
  refreshed: Refreshed
  onRefresh: () => void
}) {
  const [narrow, setNarrow] = useSidebarCollapsed()
  const [aboutOpens, setAboutOpens] = useState(0)
  const fold = narrow ? t('shell.sidebar.expand') : t('shell.sidebar.collapse')
  return (
    <>
      <nav className={narrow ? 'cb cb-sidebar next-sidebar narrow' : 'cb cb-sidebar next-sidebar'} aria-label={t('next.sidebar.pages')}>
        <div className="next-fold">
          <button type="button" className="cb-square" aria-label={fold} aria-expanded={!narrow} title={`${fold}${chord('B')}`} onClick={() => setNarrow(value => !value)}><Icon name="sidebar" /></button>
        </div>
        {GROUPS.map((group, at) => group.map((id, i) => (
          <button
            key={id}
            type="button"
            className={at > 0 && i === 0 ? 'cb-page gap' : 'cb-page'}
            aria-current={id === active ? 'page' : undefined}
            aria-label={t(`shell.nav.${id}`)}
            title={`${t(`shell.nav.${id}`)}${chord(KEYS.get(id)!)}`}
            onClick={() => onNavigate(id)}
          >
            <Icon name={ICONS[id]} />
            <span className="cb-cut">{t(`shell.nav.${id}`)}</span>
          </button>
        )))}
        <button type="button" className="cb-page quiet" aria-label={t('shell.sidebar.about')} title={t('shell.sidebar.about')} onClick={() => setAboutOpens(opens => opens + 1)}>
          <Icon name="info" />
          <span className="cb-cut">{t('shell.sidebar.about')} {displayVersion()}</span>
        </button>
        <RefreshButton refreshed={refreshed} onRefresh={onRefresh} />
      </nav>
      {aboutOpens > 0 ? <AboutModal openKey={String(aboutOpens)} onClose={() => setAboutOpens(0)} /> : null}
    </>
  )
}

function RefreshButton({ refreshed, onRefresh }: { refreshed: Refreshed; onRefresh: () => void }) {
  const label = useRefreshedLabel(refreshed)
  return (
    <>
      <span className="sr-only" role="status" aria-live="polite">{refreshed.refreshing ? t('shell.status.refreshing') : ''}</span>
      <button type="button" className="cb-page quiet next-refresh" aria-label={`${t('shell.action.refresh')}, ${label}`} title={`${t('shell.action.refresh')}${chord('R')}`} onClick={onRefresh}>
        <Icon name="refresh" className={refreshed.refreshing ? 'cb-spin' : undefined} />
        <span className="cb-cut">{label}</span>
      </button>
    </>
  )
}
