import { useState, type CSSProperties } from 'react'

import { t } from '../../i18n'
import { trackEvent } from '../../lib/track'
import { AccentPicker } from '../AccentPicker'
import { Card } from '../overview/Card'
import { Failure, keep, kept } from './parts'

type Theme = 'light' | 'dark' | 'system'

const THEMES: Theme[] = ['light', 'dark', 'system']
const BARS = [38, 62, 47, 80, 55, 94, 70]

const scheme = (value: 'light' | 'dark'): CSSProperties => ({ colorScheme: value })
const height = (percent: number) => ({ '--v': `${percent}%` }) as CSSProperties

export function AppearancePart() {
  // Without a choice the app is light, not whatever the system is.
  const [theme, setTheme] = useState<Theme>(() => THEMES.find(name => name === kept('codeburn.theme')) ?? 'light')
  const [unkept, setUnkept] = useState(false)

  const choose = (next: Theme) => {
    setTheme(next)
    if (next === 'system') document.documentElement.removeAttribute('data-theme')
    else document.documentElement.setAttribute('data-theme', next)
    setUnkept(!keep('codeburn.theme', next))
    trackEvent('settings_change', { setting: 'theme', value: next })
  }

  return (
    <>
      <Card className="half" title={t('settings.theme.label')} hint={t('next.settings.theme.hint')}>
        <div className="cb-shots" role="group" aria-label={t('settings.theme.label')}>
          {THEMES.map(name => (
            <button key={name} type="button" aria-pressed={name === theme} onClick={() => choose(name)}>
              <span className="shot" aria-hidden="true">
                {(name === 'system' ? ['light', 'dark'] as const : [name]).map(value => <Mini key={value} theme={value} />)}
              </span>
              {t(`next.settings.theme.${name}`)}
            </button>
          ))}
        </div>
        {unkept && <Failure failed={{ what: t('next.settings.unkept'), reason: '' }} />}
      </Card>
      <Card className="half tall" title={t('next.settings.sample.title')} hint={t('next.settings.sample.hint')}>
        <div className="cb-settings-samples" aria-hidden="true">
          <Sample theme="light" />
          <Sample theme="dark" />
        </div>
      </Card>
      <Card className="half" title={t('next.accent.label')} hint={t('next.accent.hint')}>
        <AccentPicker />
      </Card>
    </>
  )
}

function Mini({ theme }: { theme: 'light' | 'dark' }) {
  return <span className="cb-mini" style={scheme(theme)}><i /><span>{[44, 76, 58, 92].map(v => <i key={v} style={height(v)} />)}</span></span>
}

/** What the main color is used for, in one theme. Nothing in it can be pressed. */
function Sample({ theme }: { theme: 'light' | 'dark' }) {
  return (
    <div className="cb cb-settings-sample" style={scheme(theme)}>
      <b>{t(`next.settings.theme.${theme}`)}</b>
      <div className="bars">{BARS.map((v, i) => <i key={i} style={height(v)} />)}</div>
      <span className="cb-meter"><i style={{ '--v': '64%' } as CSSProperties} /></span>
      <div className="words">
        <span className="cb-button">{t('next.settings.sample.button')}</span>
        <span className="cb-link">{t('next.settings.sample.link')}</span>
        <span className="cb-alert">{t('next.settings.sample.warning')}</span>
      </div>
    </div>
  )
}
