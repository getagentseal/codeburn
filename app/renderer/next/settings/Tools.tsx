import { useEffect, useState } from 'react'

import { cursorSyncLine } from '../../components/CursorSyncLine'
import { ProviderLogo } from '../../components/ProviderLogo'
import { usePolled } from '../../hooks/usePolled'
import { t } from '../../i18n'
import { codeburn } from '../../lib/ipc'
import { formatMoney } from '../../lib/format'
import { detectedProviders } from '../../lib/providers'
import type { CursorSyncStatus, MenubarPayload } from '../../lib/types'
import { Card } from '../overview/Card'
import { Failure, Reading, Row, Switch, Unread, useChange } from './parts'

export function ToolsPart({ refreshToken }: { refreshToken: number }) {
  // One day is enough to know which tools are here; a longer period would add
  // every one of them up only for this list.
  const today = usePolled<MenubarPayload>(() => codeburn.getOverview('today', 'all'), [refreshToken])
  const tools = detectedProviders(today.data?.current)
  const cursor = tools.some(tool => tool.id === 'grok')

  return (
    <>
      <Card
        title={!today.data ? t('next.settings.at.tools') : tools.length === 0 ? t('next.settings.tools.none') : t(tools.length === 1 ? 'next.settings.tools.found.one' : 'next.settings.tools.found.other', { count: tools.length })}
        hint={t(tools.length > 0 ? 'next.settings.tools.hint' : 'next.settings.tools.hint.none')}
      >
        {today.error ? <Unread error={today.error} onRetry={today.refresh} /> : !today.data && <Reading />}
        {tools.map(tool => (
          <Row
            key={tool.id}
            mark={<span className="cb-mark"><ProviderLogo provider={tool.id} /></span>}
            name={tool.label}
            hint={tool.excludedFromTotal ? t('next.settings.tools.apart') : undefined}
          >
            {tool.idle || tool.cost === 0
              ? <span className="cb-hint">{t(tool.idle ? 'next.settings.tools.idle' : 'next.settings.tools.used')}</span>
              : <span className="cb-settings-value" title={tool.estimated ? t('shared.usd.estimated') : undefined}>{t('next.settings.tools.today', { cost: `${tool.estimated ? '~' : ''}${formatMoney(tool.cost)}` })}</span>}
          </Row>
        ))}
      </Card>
      {cursor && <CursorSync status={today.data?.cursorSync} />}
    </>
  )
}

function CursorSync({ status }: { status?: CursorSyncStatus }) {
  const [enabled, setEnabled] = useState<boolean | null>(null)
  const change = useChange()
  useEffect(() => { codeburn.getCursorSync?.().then(setEnabled).catch(() => {}) }, [])
  if (enabled === null) return null

  // Saved as on, but the tool says off: CODEBURN_CURSOR_SYNC=0 wins.
  const overruled = enabled && status?.enabled === false
  const on = enabled && !overruled
  const line = on && status ? cursorSyncLine(status) : null
  const save = async (next: boolean) => {
    if (codeburn.setCursorSync && await change.run(t('next.settings.notSaved'), () => codeburn.setCursorSync!(next))) setEnabled(next)
  }

  return (
    <Card title={t('settings.providers.cursorSync.title')} hint={t('settings.providers.cursorSync.detail')}>
      <Row
        name={t(on ? 'next.settings.on' : 'next.settings.off')}
        hint={overruled ? t('settings.providers.cursorSync.envOff') : line && <span className={line.warn ? 'cb-alert' : undefined}>{line.text}</span>}
      >
        <Switch label={t('settings.providers.cursorSync.title')} on={on} disabled={overruled || change.busy} onChange={next => void save(next)} />
      </Row>
      <Failure failed={change.failed} />
    </Card>
  )
}
