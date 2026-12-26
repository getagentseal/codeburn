import { useEffect, useState, type ReactNode } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'

import { t } from '../lib/i18n'
import { evenPace, hasReset, levelOf, limitsNote, missingReason, periodName, reconnectAdvice, resetText, showsWindows, signInAdvice, windowNote } from '../lib/limits'
import { lastCycleOf, type LastCycle, type PlanUsage } from '../lib/plan'
import { quotaSummaries, refreshQuota, tabSummaries, type QuotaState, type QuotaSummary, type QuotaWindow } from '../lib/quota'
import { useFlag } from '../lib/settings'
import { ALL_TOOLS, type Tool } from '../lib/tools'
import { ProviderGlyph } from '../providerIcons'
import { KeySlashIcon, RetryIcon, WarningIcon } from './Icons'
import { Button, CopyCommand, FillBar, Middle, QuietNote, Spinner } from './parts'

const UPDATE_CLI = 'npm install -g codeburn'
const LAST_CYCLE_REFRESH_MS = 5 * 60_000

/// The limits of every connected tool, or all details of the chosen one. Port of
/// mac/.../Views/LimitsSection.swift.
export function Limits({ tool, quota, onConnectClaude, onSettings }: {
  tool: Pick<Tool, 'id' | 'name'>
  quota: QuotaState
  onConnectClaude: () => Promise<unknown>
  onSettings: () => void
}) {
  const isAll = tool.id === ALL_TOOLS
  const quotas = isAll ? quotaSummaries(quota).filter(summary => summary.connection !== 'disconnected') : tabSummaries(quota, tool.id)
  const connect = (summary: QuotaSummary) => (summary.id === 'claude' ? onConnectClaude() : refreshQuota())

  if (quotas.length === 0) {
    if (quota.cliOutdated) {
      return (
        <Card title={t('Live limits need a newer CodeBurn CLI')} icon={<WarningIcon size={19} filled={false} />}>
          <CopyCommand command={UPDATE_CLI} />
        </Card>
      )
    }
    if (quota.error && quota.providers.length === 0) {
      return (
        <Card
          title={t("Couldn't load plan data")}
          icon={<WarningIcon size={19} filled={false} />}
          message={quota.error}
          action={<TryingButton label={t('Retry')} isMain act={refreshQuota} />}
        />
      )
    }
    if (quota.fetchedAt === null) return <div className="limits-loading"><Spinner />{t('Loading…')}</div>
    if (!isAll) return <QuietNote>{t('%@ does not report any limits.', tool.name)}</QuietNote>
    return (
      <div className="limits-reason">
        <QuietNote>{t('No limits connected yet.')}</QuietNote>
        <Button isSmall onClick={onSettings}>{t('Settings…')}</Button>
      </div>
    )
  }

  const hasMark = quotas.some(summary => showsWindows(summary) && summary.windows.some(window => evenPace(window, quota.fetchedAt) !== null))
  return (
    <div className="limits">
      {quotas.map(summary => {
        if (!isAll && summary.connection === 'disconnected') return <SignIn key={summary.id} quota={summary} connect={() => connect(summary)} />
        if (!isAll && summary.connection === 'terminalFailure') return <Reconnect key={summary.id} quota={summary} connect={() => connect(summary)} />
        return (
          <div key={summary.id} className="limits-tool">
            <Heading quota={summary} readAt={quota.fetchedAt} />
            {showsWindows(summary)
              ? isAll ? <LimitWindowRows quota={summary} readAt={quota.fetchedAt} /> : <ProjectedRows quota={summary} readAt={quota.fetchedAt} />
              : (
                <div className="limits-reason">
                  <QuietNote><Text>{missingReason(summary)}</Text></QuietNote>
                  {summary.connection === 'terminalFailure' && <TryingButton label={t('Reconnect')} act={() => connect(summary)} />}
                  {summary.connection === 'transientFailure' && <TryingButton label={t('Retry')} act={refreshQuota} />}
                </div>
              )}
            {!isAll && summary.footerLines.map(line => <QuietNote key={line}>{line}</QuietNote>)}
          </div>
        )
      })}
      {hasMark && <Footnote />}
    </div>
  )
}

function Heading({ quota, readAt }: { quota: QuotaSummary; readAt: number | null }) {
  return (
    <div className="limits-heading">
      <ProviderGlyph id={quota.id} size={13} />
      <b>{quota.name}</b>
      {quota.planLabel && quota.planLabel !== quota.name && <span className="limits-plan">{quota.planLabel}</span>}
      <span className="limits-note">{limitsNote(quota, readAt)}</span>
    </div>
  )
}

function Footnote() {
  const [showsClock] = useFlag('limitsShowClock')
  return (
    <QuietNote>
      {showsClock
        ? t('The mark on a bar is an even pace. Times are when it resets.')
        : t('The mark on a bar is an even pace. Times are until the reset.')}
    </QuietNote>
  )
}

/// The chosen tool also says where every window ends up. For Claude that can be where the last
/// one did.
function ProjectedRows({ quota, readAt }: { quota: QuotaSummary; readAt: number | null }) {
  const [lastCycle, setLastCycle] = useState<LastCycle>({})
  const isClaude = quota.id === 'claude'
  useEffect(() => {
    if (!isClaude) return
    let isGone = false
    let lastRead = 0
    const read = () => {
      if (Date.now() - lastRead < LAST_CYCLE_REFRESH_MS) return
      lastRead = Date.now()
      invoke<PlanUsage>('plan_usage').then(usage => { if (!isGone) setLastCycle(lastCycleOf(usage)) }).catch(() => {})
    }
    read()
    // Only when the card opens: closed it stays mounted.
    const unlisten = listen('codeburn://shown', read)
    return () => { isGone = true; void unlisten.then(stop => stop()) }
  }, [isClaude])
  return <LimitWindowRows quota={quota} readAt={readAt} lastCycle={lastCycle} />
}

/// One line for each window: name, bar, how full, when it resets.
export function LimitWindowRows({ quota, readAt, lastCycle = null }: { quota: QuotaSummary; readAt: number | null; lastCycle?: LastCycle | null }) {
  const [showsLeft, setShowsLeft] = useFlag('limitsShowLeft')
  const [showsClock, setShowsClock] = useFlag('limitsShowClock')

  const row = (window: QuotaWindow) => {
    const isUnknown = hasReset(window, readAt)
    const used = Math.round(window.usedPct)
    const note = windowNote(quota.id, window, readAt, lastCycle)
    return (
      <div key={window.label}>
        <div className="limit-row">
          <span className="limit-name" title={periodName(window)}>{periodName(window)}</span>
          <FillBar percent={isUnknown ? null : window.usedPct} mark={evenPace(window, readAt)} />
          <button
            type="button"
            className={`limit-percent is-${isUnknown ? 'unknown' : levelOf(window.usedPct)} ${showsLeft ? 'is-left' : ''}`}
            title={t('Used or left')}
            onClick={() => setShowsLeft(!showsLeft)}
          >
            {isUnknown ? '?' : showsLeft ? t('%lld%% left', Math.max(0, 100 - used)) : `${used}%`}
          </button>
          <button
            type="button"
            className={`limit-time ${showsClock ? 'is-clock' : ''}`}
            title={t('Time left or time of day')}
            onClick={() => setShowsClock(!showsClock)}
          >
            {isUnknown ? '' : resetText(window, showsClock)}
          </button>
        </div>
        {note && <p className={`quiet-note ${note.isWarning ? 'is-warning' : ''}`}>{note.text}</p>}
      </div>
    )
  }
  return <div className="limit-rows">{quota.windows.map(row)}</div>
}

/// Our own texts mark commands with backticks.
function Text({ children }: { children: string }) {
  return <>{children.split('`').map((part, index) => (index % 2 ? <code key={index}>{part}</code> : part))}</>
}

function SignIn({ quota, connect }: { quota: QuotaSummary; connect: () => Promise<unknown> }) {
  // Only Claude's sign-in can be opened from here; for the others the person signs in first.
  const canOpen = quota.id === 'claude'
  return (
    <Card
      title={t('No %@ credentials found', quota.name)}
      icon={<KeySlashIcon size={19} />}
      message={<Text>{signInAdvice(quota)}</Text>}
      action={(
        <>
          {canOpen && <TryingButton label={t('Connect')} isMain act={connect} />}
          <TryingButton label={t('Try Again')} isMain={!canOpen} act={refreshQuota} />
        </>
      )}
    />
  )
}

function Reconnect({ quota, connect }: { quota: QuotaSummary; connect: () => Promise<unknown> }) {
  return (
    <Card
      title={t('Reconnect %@', quota.name)}
      icon={<RetryIcon size={19} />}
      message={quota.reason ?? <Text>{reconnectAdvice(quota)}</Text>}
      action={<TryingButton label={t('Reconnect')} isMain act={connect} />}
    />
  )
}

function Card({ icon, title, message, action, children }: { icon: ReactNode; title: string; message?: ReactNode; action?: ReactNode; children?: ReactNode }) {
  return (
    <div className="limits-card">
      {icon}
      <Middle text={title} className="limits-card-title" />
      {message && <p>{message}</p>}
      {children}
      {action && <div className="limits-card-actions">{action}</div>}
    </div>
  )
}

/// Says that it is trying, for a moment even when the answer is there at once. Without that a
/// second failure looks as if the click did nothing.
function TryingButton({ label, isMain, act }: { label: string; isMain?: boolean; act: () => Promise<unknown> }) {
  const [isTrying, setTrying] = useState(false)
  const click = async () => {
    if (isTrying) return
    setTrying(true)
    await Promise.allSettled([act(), new Promise(done => window.setTimeout(done, 700))])
    setTrying(false)
  }
  return (
    <Button isMain={isMain} isSmall={!isMain} className={isTrying ? 'is-trying' : undefined} aria-busy={isTrying} onClick={() => { void click() }}>
      <span>{label}</span>
      {isTrying && <Spinner />}
    </Button>
  )
}
