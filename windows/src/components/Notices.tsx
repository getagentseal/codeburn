import { useEffect, useState } from 'react'

import { describeCliUpdate } from '../lib/cliUpdate'
import { readingTime } from '../lib/dates'
import { t } from '../lib/i18n'
import type { CursorSyncStatus } from '../lib/payload'
import { EMPTY_UPDATE, subscribeUpdate, updateCli, type UpdateState } from '../lib/update'
import { ChevronRight, XIcon } from './Icons'
import { Button, CopyCommand, NoticeLine } from './parts'

const CURSOR_SYNC_ERRORS: Record<string, string> = {
  login: 'Cursor login expired, open Cursor to sign in again',
  network: "Couldn't reach cursor.com, will retry",
  export: "Couldn't read the usage export from cursor.com, will retry",
  locked: "Cursor encrypted its app session, CodeBurn can't unlock it on Windows yet",
}

export type News = {
  /// The limits that are nearly used up, one line for each tool.
  tightLimits: string[]
  /// Null when a click would lead nowhere: the limits are open already or hidden.
  onLimits: (() => void) | null
  exceededBudget: string | null
  /// A refresh failed, and what is shown is from then.
  oldFigures: { readAt: Date; reason: string } | null
  onRetry: () => void
  mayBeIncomplete: boolean
  cursorSync: CursorSyncStatus | undefined
  lacksDevices: boolean
}

/// What is worth knowing before reading the figures, under the header. Port of `Notices` in
/// mac/.../Views/MenuBarContent.swift.
export function Notices({ news, failure, onDismissFailure }: {
  /// Null while there are no figures to say anything about.
  news: News | null
  /// Something the reader asked for did not work: an export, a terminal.
  failure: string | null
  onDismissFailure: () => void
}) {
  const sync = news?.cursorSync?.state === 'off' ? undefined : news?.cursorSync
  return (
    <div className="notices">
      {news && news.tightLimits.length > 0 && <LimitsLine text={news.tightLimits.join('\n')} onOpen={news.onLimits} />}
      {news?.exceededBudget && <NoticeLine text={t('Daily budget of %@ exceeded', news.exceededBudget)} isWarning />}
      {news?.oldFigures && (
        <NoticeLine text={[t("Couldn't refresh. These figures are from %@.", readingTime(news.oldFigures.readAt)), news.oldFigures.reason].join('\n')}>
          <Button isSmall onClick={news.onRetry}>{t('Retry')}</Button>
        </NoticeLine>
      )}
      {news?.mayBeIncomplete && <NoticeLine text={t('This total may be incomplete.')} />}
      {sync && <NoticeLine text={cursorSyncText(sync)} isWarning={!!sync.errorCode} />}
      {news?.lacksDevices && <NoticeLine text={t("Other devices can't be reached. Showing this PC.")} />}
      <CliUpdateLine />
      {failure && (
        <NoticeLine text={failure} isWarning>
          <button type="button" className="notice-close" aria-label={t('Dismiss')} onClick={onDismissFailure}><XIcon size={11} /></button>
        </NoticeLine>
      )}
    </div>
  )
}

function LimitsLine({ text, onOpen }: { text: string; onOpen: (() => void) | null }) {
  if (!onOpen) return <NoticeLine text={text} isWarning />
  return (
    <button type="button" className="notice-button" title={t('Limits')} onClick={onOpen}>
      <NoticeLine text={text} isWarning><ChevronRight size={10} strokeWidth={2} /></NoticeLine>
    </button>
  )
}

function cursorSyncText({ errorCode, lastSuccessAt }: CursorSyncStatus): string {
  if (errorCode) return t(CURSOR_SYNC_ERRORS[errorCode] ?? CURSOR_SYNC_ERRORS.export)
  return lastSuccessAt ? t('Synced from cursor.com %@', readingTime(new Date(lastSuccessAt))) : t('Not synced from cursor.com yet')
}

/// The installed CLI is behind the latest release. `codeburn update` runs from here
/// (src-tauri/src/update.rs); when it cannot finish, the line says why and offers the command.
function CliUpdateLine() {
  const [{ status, cliUpdate }, setUpdate] = useState<UpdateState>(EMPTY_UPDATE)
  useEffect(() => subscribeUpdate(setUpdate), [])
  const note = describeCliUpdate(cliUpdate, t, status?.cliUpdateCommand ?? '')
  if (!status?.cliUpdateAvailable && !cliUpdate.running && !note?.failed) return null
  return (
    <NoticeLine text={note?.text ?? t('CLI v%@ available', status?.latestCliVersion ?? '')}>
      {note?.command && <CopyCommand command={note.command} />}
      {!note && <Button isSmall onClick={() => { void updateCli() }}>{t('Update CLI')}</Button>}
    </NoticeLine>
  )
}
