import { useEffect, useRef, useState } from 'react'
import { listen } from '@tauri-apps/api/event'
import { openUrl } from '@tauri-apps/plugin-opener'

import { readingTime } from '../lib/dates'
import { t } from '../lib/i18n'
import { readSetting, writeSetting } from '../lib/settings'
import { Glyph } from './Icons'
import { Button, Menu, SquareButton } from './parts'

export type ExportFormat = 'csv' | 'json'

export function Footer({ isLoading, readAt, onReport, onRefresh, onExport }: {
  isLoading: boolean
  readAt: Date | null
  onReport: () => void
  onRefresh: () => void
  onExport: (format: ExportFormat) => void
}) {
  const [isExporting, setExporting] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  return (
    <footer className="foot">
      <Button onClick={onReport}><Glyph name="command" size={14} />{t('Full Report')}</Button>
      <SquareButton
        label={t('Refresh')}
        title={readAt ? `${t('Refresh')} · ${t('as of %@', readingTime(readAt))}` : t('Refresh')}
        disabled={isLoading}
        onClick={onRefresh}
      >
        <Glyph name="refresh" />
      </SquareButton>
      <SquareButton
        ref={button}
        label={t('Export')}
        isOn={isExporting}
        aria-haspopup="menu"
        aria-expanded={isExporting}
        onClick={() => setExporting(!isExporting)}
      >
        <Glyph name="export" />
      </SquareButton>
      {isExporting && (
        <Menu
          anchor={button}
          label={t('Export')}
          entries={[
            { label: t('Tables (CSV)'), act: () => onExport('csv') },
            { label: t('One file (JSON)'), act: () => onExport('json') },
          ]}
          onClose={() => setExporting(false)}
        />
      )}
    </footer>
  )
}

const GITHUB_URL = 'https://github.com/getagentseal/codeburn'

const opens = (): number => Number(readSetting('starNudgeOpens')) || 0
const isDue = (): boolean =>
  readSetting('starNudgeDone') !== 'true' && readSetting('starBannerDismissed') !== 'true' && opens() >= 3

/// Asks for a star once, from the third time the popover opens.
export function StarBanner() {
  const [isShown, setShown] = useState(isDue)

  useEffect(() => {
    const unlisten = listen('codeburn://shown', () => {
      writeSetting('starNudgeOpens', String(opens() + 1))
      setShown(isDue())
    })
    return () => { void unlisten.then(stop => stop()) }
  }, [])

  if (!isShown) return null
  const finish = () => {
    writeSetting('starNudgeDone', 'true')
    setShown(false)
  }
  return (
    <section className="star-banner">
      <h2>{t('Enjoying CodeBurn?')}</h2>
      <p>{t('If it has been helping you, a star on GitHub would mean a lot. It keeps the project free and open.')}</p>
      <div>
        <Button isSmall onClick={finish}>{t('Not now')}</Button>
        <Button isSmall isMain onClick={() => { void openUrl(GITHUB_URL); finish() }}>{t('Star on GitHub')}</Button>
      </div>
    </section>
  )
}
