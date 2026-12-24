import { useEffect, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react'

import { t } from '../i18n'
import { displayVersion, isIdeHost, isModifierChord, isWebHost, shortcutLabel } from '../lib/platform'
import { PAGES, type Page, type Section } from '../pages'
import { AboutModal } from './AboutModal'
import { Icon } from './icons'

export type { Section }

/** Grouped by what the screen is for, not by shortcut. */
const GROUPS: Array<Page['group']> = [undefined, 'usage', 'insight', 'account']

export function Sidebar({
  active,
  onNavigate,
}: {
  active: Section
  onNavigate: (section: Section) => void
  status?: ReactNode
}) {
  // A count, not a flag: every open is a fresh key, so reopening the modal
  // mid-fade cancels the exit instead of being closed by its pending timer.
  const [aboutOpens, setAboutOpens] = useState(0)
  const [collapsed, setCollapsed] = useSidebarCollapsed()

  return (
    <>
      <nav className={collapsed ? 'sb collapsed' : 'sb'}>
        <div className="app">
          <b className="flame-text">CodeBurn</b>
          <button
            type="button"
            className="sb-collapse"
            aria-label={collapsed ? t('shell.sidebar.expand') : t('shell.sidebar.collapse')}
            aria-expanded={!collapsed}
            data-tip={`${collapsed ? t('shell.sidebar.expand') : t('shell.sidebar.collapse')}${chord('B')}`}
            onClick={() => setCollapsed(value => !value)}
          >
            <Icon name={collapsed ? 'panel-left-open' : 'panel-left-close'} />
          </button>
        </div>
        {GROUPS.map(group => (
          <div className="grp" key={group ?? 'top'}>
            {group ? <div className="grp-label">{t(`shell.navGroup.${group}`)}</div> : null}
            {PAGES.filter(page => page.group === group && !page.next).map(page => {
              const label = t(`shell.nav.${page.id}`)
              return (
                <div
                  key={page.id}
                  className={page.id === active ? 'ni on' : 'ni'}
                  role="button"
                  aria-current={page.id === active ? 'page' : undefined}
                  data-tip={`${label}${chord(page.key)}`}
                  title={`${label}${chord(page.key)}`}
                  tabIndex={0}
                  onClick={() => onNavigate(page.id)}
                  onKeyDown={e => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      onNavigate(page.id)
                    }
                  }}
                >
                  <Icon name={page.icon} />
                  <span className="ni-label">{label}</span>
                </div>
              )
            })}
          </div>
        ))}
        <div className="push" />
        <div className="foot">
          <a className="about" href="#about" data-tip={t('shell.sidebar.about')} onClick={event => { event.preventDefault(); setAboutOpens(opens => opens + 1) }}>
            <Icon name="info" />
            <span className="ni-label">{t('shell.sidebar.about')}</span>
            <span className="ver">v{displayVersion()}</span>
          </a>
        </div>
      </nav>
      {aboutOpens > 0 ? <AboutModal openKey={String(aboutOpens)} onClose={() => setAboutOpens(0)} /> : null}
    </>
  )
}

/** The shortcut suffix for a tooltip; none in the IDE, which keeps those chords. */
export function chord(key: string): string {
  return isIdeHost() || isWebHost() ? '' : ` ${shortcutLabel(key)}`
}

const COLLAPSE_KEY = 'codeburn.sidebarCollapsed'

/** Whether only the icons show: remembered, and turned by the button or ⌘B. */
export function useSidebarCollapsed(): [boolean, Dispatch<SetStateAction<boolean>>] {
  const [collapsed, setCollapsed] = useState(readCollapsed)

  useEffect(() => { writeCollapsed(collapsed) }, [collapsed])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isModifierChord(event) || event.key.toLowerCase() !== 'b') return
      event.preventDefault()
      setCollapsed(value => !value)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  return [collapsed, setCollapsed]
}

/** Read at first render, not in an effect, so a collapsed sidebar never paints
 *  wide for a frame before snapping shut. */
function readCollapsed(): boolean {
  try { return globalThis.localStorage?.getItem(COLLAPSE_KEY) === '1' } catch { return false }
}

function writeCollapsed(collapsed: boolean): void {
  try { globalThis.localStorage?.setItem(COLLAPSE_KEY, collapsed ? '1' : '0') } catch { /* storage can be unavailable */ }
}
