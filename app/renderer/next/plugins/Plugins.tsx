import type { Section } from '../../components/Sidebar'
import { t } from '../../i18n'
import { codeburn } from '../../lib/ipc'
import { motionClass } from '../../lib/motion'
import { isWindowsPlatform } from '../../lib/platform'
import type { SettingsPane } from '../../sections/Settings'
import { Bar } from '../frame/Bar'
import { pageName } from '../frame/Sidebar'
import { Card, Page } from '../overview/Card'
import { Row } from '../settings/parts'
import { Companion } from './Companion'
import { Installed } from './Installed'
import './plugins.css'

const TEAMS_URL = 'https://codeburn.app/teams'

export function PluginsPage({ onNavigate }: { onNavigate?: (section: Section, pane?: SettingsPane) => void } = {}) {
  return (
    <>
      <Bar title={pageName('plugins')} sub={t('next.plugins.sub')} />
      <div className={motionClass('body', 'section-fade')}>
        <Page>
          <Companion onSettings={onNavigate && (() => onNavigate('settings', 'menubar'))} />
          <Teams />
          {/* The tool has no plugins on Windows yet, so it is not asked there. */}
          {!isWindowsPlatform() && <Installed />}
        </Page>
      </div>
    </>
  )
}

/** Not there yet, and said so. The one thing to do is to ask for it. */
function Teams() {
  return (
    <Card
      wide="three"
      className="cb-plugins-teams"
      title={t('next.plugins.teams')}
      hint={t('next.plugins.teams.hint')}
      action={<button type="button" className="cb-link" onClick={() => { void codeburn.openExternal(TEAMS_URL) }}>{t('next.plugins.teams.ask')}</button>}
    >
      {['board', 'leaves', 'own'].map(key => <Row key={key} name={t(`next.plugins.teams.${key}`)} hint={t(`next.plugins.teams.${key}.hint`)} />)}
    </Card>
  )
}
