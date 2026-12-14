import { useEffect, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { openUrl } from '@tauri-apps/plugin-opener'

import { Group, Note, Pane, Row } from './controls'
import { ArrowUpRight, MARK_PATH } from '../components/Icons'
import { describeCliUpdate } from '../lib/cliUpdate'
import { relativePast } from '../lib/dates'
import { t, useI18nRevision } from '../lib/i18n'
import {
  EMPTY_UPDATE, badgeAction, checkUpdates, runUpdateAction, subscribeUpdate, updateCli, type UpdateState,
} from '../lib/update'
import { track } from '../lib/telemetry'

/// The mac's AboutSettingsTab: a brand hero, the version with a Check for Updates button,
/// the three links, and the licence line. A signed build installs what the check finds in one
/// click; otherwise the reader is sent to the release page and given the command that installs
/// it. See src-tauri/src/update.rs.

const LINKS = [
  { title: 'GitHub', url: 'https://github.com/getagentseal/codeburn' },
  { title: 'Website', url: 'https://codeburn.app' },
  { title: 'Issues', url: 'https://github.com/getagentseal/codeburn/issues' },
]

type Props = {
  /// A deep link's anchor. The tray's "Check for Updates" lands here on `about#check`, and
  /// a check the reader asked for from a menu should not wait for a second click.
  anchor?: string | null
}

export function AboutPane({ anchor }: Props) {
  const [version, setVersion] = useState('')
  const [update, setUpdate] = useState<UpdateState>(EMPTY_UPDATE)

  useEffect(() => {
    invoke<string>('app_version').then(setVersion).catch(() => {})
  }, [])
  useEffect(() => subscribeUpdate(setUpdate), [])
  useI18nRevision()
  useEffect(() => {
    if (anchor === 'check') void checkUpdates(true)
  }, [anchor])

  const status = update.status
  const storeManaged = status?.storeManaged ?? false
  const appUpdate = (status?.updateAvailable ?? false) && !storeManaged
  const cliUpdate = status?.cliUpdateAvailable ?? false
  const oneClick = status?.installRoute === 'oneClick'
  const action = badgeAction(update)
  const cliNote = describeCliUpdate(update.cliUpdate, t, status?.cliUpdateCommand ?? '')
  const busy = update.downloading || update.cliUpdate.running

  return (
    <Pane>
      <div className="stg-hero">
        <div className="stg-hero-mark" aria-hidden="true">
          <svg width="56" height="56" viewBox="60 40 880 920">
            <defs>
              <linearGradient id="about-flame" gradientUnits="userSpaceOnUse" x1="300" y1="70" x2="620" y2="930">
                <stop stopColor="#ffc23d" />
                <stop offset=".5" stopColor="#ff7a1a" />
                <stop offset="1" stopColor="#e8452a" />
              </linearGradient>
            </defs>
            <path fill="url(#about-flame)" fillRule="evenodd" d={MARK_PATH} />
          </svg>
        </div>
        <div className="stg-hero-name">CodeBurn</div>
        <div className="stg-hero-version">{version ? `Version ${version}` : 'Version'}</div>
        <div className="stg-hero-tagline">Your AI Bill, Itemized</div>
      </div>

      <Group title="Updates">
        <Row
          label={version ? `Version ${version}` : 'Version'}
          hint={lastChecked(update)}
          control={storeManaged ? null : (
            <>
              {appUpdate && (
                <button
                  type="button"
                  className="btn btn-prominent"
                  disabled={busy}
                  onClick={() => { track('update_click', { action }); runUpdateAction(action, status) }}
                >
                  {!oneClick ? 'Download from GitHub'
                    : status?.readyToInstall ? 'Restart to Update'
                    : update.cliUpdate.running ? t('Updating the CLI...')
                    : update.downloading ? 'Downloading...' : 'Update'}
                </button>
              )}
              <button
                type="button"
                className="btn"
                disabled={update.checking}
                onClick={() => { track('update_click', { action: 'check' }); void checkUpdates(true) }}
              >
                {update.checking ? 'Checking...' : 'Check for Updates'}
              </button>
            </>
          )}
        />
        {appUpdate && !oneClick && status && (
          <CommandRow
            label="Or install it from a terminal"
            hint="Downloads the same release, checks it and runs the installer."
            command={status.appUpdateCommand}
          />
        )}
        {cliUpdate && status && !(appUpdate && oneClick) && (
          <Row
            label={t('Update CLI')}
            control={(
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => { track('update_click', { action: 'cli' }); void updateCli() }}
              >
                {t('Update CLI')}
              </button>
            )}
          />
        )}
        {cliNote?.command && (
          <CommandRow label="Run it from a terminal" command={cliNote.command} />
        )}
        {cliNote && <Note>{cliNote.text}</Note>}
        <Note>{resultNote(update)}</Note>
      </Group>

      <Group
        title="Links"
        footer="Copyright 2026 Resham Joshi (iamtoruk) - AgentSeal. MIT License."
      >
        {LINKS.map(link => (
          <button
            key={link.title}
            type="button"
            className="stg-link-row"
            onClick={() => openUrl(link.url)}
          >
            <span className="stg-row-label">{link.title}</span>
            <span className="stg-link-arrow"><ArrowUpRight size={11} /></span>
          </button>
        ))}
      </Group>
    </Pane>
  )
}

/// A command the reader runs themselves, selectable and one click from the clipboard. The
/// same furniture the setup screen uses for the install command it cannot run either.
function CommandRow({ label, hint, command }: { label: string; hint?: string; command: string }) {
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(command)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      setCopied(false)
    }
  }
  return (
    <Row
      stacked
      label={label}
      hint={hint}
      control={(
        <div className="setup-command">
          <code>{command}</code>
          <button
            type="button"
            className="btn"
            aria-label={`Copy ${command} to the clipboard`}
            onClick={copy}
          >
            {copied ? 'Copied' : 'Copy'}
          </button>
        </div>
      )}
    />
  )
}

/// The three answers the mac's Check for Updates alert gives, in the pane rather than a
/// modal: up to date, an update is available, or the check failed and why.
function resultNote(update: UpdateState): string {
  const status = update.status
  if (!status) return update.checking ? 'Checking GitHub for a newer release...' : ''
  if (status.storeManaged) {
    const store = 'This copy came from the Microsoft Store, which keeps it up to date.'
    return status.cliUpdateAvailable && status.latestCliVersion
      ? `${store} CLI ${status.latestCliVersion} is available (you have ${status.installedCliVersion ?? 'none'}).`
      : `${store} There is nothing to check here.`
  }
  if (status.error) return `${status.failureStage === 'install' ? 'Update failed.' : 'Check failed.'} ${status.error}`
  const parts: string[] = []
  if (status.updateAvailable && status.latestVersion) {
    parts.push(`Version ${status.latestVersion} is available.`)
  }
  if (status.cliUpdateAvailable && status.latestCliVersion) {
    parts.push(`CLI ${status.latestCliVersion} is available (you have ${status.installedCliVersion ?? 'none'}).`)
  }
  if (parts.length === 0) {
    return `You are on the latest version (${status.currentVersion}).`
  }
  if (status.updateAvailable && status.installRoute !== 'oneClick') {
    parts.push(
      'These builds are unsigned and do not update themselves, so CodeBurn will not install one for you. Download it from GitHub and Windows will vet it before it runs.',
    )
    if (status.cliTooOld) {
      parts.push('Update the CLI first: the installed one is too old to install this app.')
    }
  }
  return parts.join(' ')
}

/// When GitHub last answered, cached or fresh. The check only spends a request every two
/// days, so a reader looking at an old date should be able to see that it is old.
function lastChecked(update: UpdateState): string {
  const at = update.status?.checkedAt
  if (!at) return ''
  return `Checked ${relativePast(new Date(at * 1000))}`
}
