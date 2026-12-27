import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'

import type { DisplayMetric } from '../lib/appSettings'
import { formatTokens, isEstimatedCost } from '../lib/currency'
import { t } from '../lib/i18n'
import { useMoney } from '../lib/money'
import type { ClaudeConfigOption, CombinedUsage, IdentityRow, MenubarPayload } from '../lib/payload'
import type { Scope } from '../lib/period'
import { isExactCount, sessionCount, shortSessionCount, type SessionCountBasis } from '../lib/session-count-label'
import { ChevronDown, Glyph } from './Icons'
import { Menu, Middle, QuietNote, Spinner, callCount, type MenuEntry } from './parts'

export type ScopeChoice = {
  scope: Scope
  /// Several chosen days are only counted on this PC.
  canCombine: boolean
  accounts: ClaudeConfigOption[]
  accountId: string | null
  onScope: (scope: Scope) => void
  onAccount: (id: string | null) => void
}

const SCOPE_NAMES: Record<Scope, string> = { local: 'This PC', combined: 'All devices' }

/// The total of the chosen tool, period and devices. Port of mac/.../Views/HeroSection.swift.
export function Hero({ caption, payload, missing, metric, showsAccounts, choice }: {
  caption: string
  /// Null while it is read.
  payload: MenubarPayload | null
  /// Said in place of a total that is not there. Null while it only loads.
  missing: string | null
  metric: DisplayMetric
  /// On the Claude tab: which login the total comes from.
  showsAccounts: boolean
  choice: ScopeChoice
}) {
  return (
    <section className="hero">
      <div className="hero-top">
        <span className="hero-caption">{caption}</span>
        <ScopeMenu {...choice} />
      </div>
      {payload ? <Total {...{ payload, metric, showsAccounts, isCombined: choice.scope === 'combined' }} /> : (
        <div className="hero-figure">
          {missing ? <span className="hero-missing">{missing}</span> : (
            <>
              <span className="hero-placeholder" />
              <Spinner />
              <span className="hero-loading">{t('Loading…')}</span>
            </>
          )}
        </div>
      )}
    </section>
  )
}

function Total({ payload, metric, showsAccounts, isCombined }: {
  payload: MenubarPayload
  metric: DisplayMetric
  showsAccounts: boolean
  isCombined: boolean
}) {
  const money = useMoney()
  const { current } = payload
  // The other devices may not answer; the total is this PC's then.
  const combined = isCombined ? payload.combined : undefined
  const totals = combined?.combined ?? current
  const basis = current.sessionCountBasis
  const tokens = totals.inputTokens + totals.outputTokens
  const cost = money.full(totals.cost)
  // The combined total does not say how much of it is estimated, so it is never marked.
  const estimated = combined ? 0 : (current.providerDetails ?? []).reduce((sum, tool) => sum + (tool.estimatedCostUSD ?? 0), 0)
  const saved = combined ? 0 : current.localModelSavings?.totalUSD ?? 0
  const accounts = showsAccounts && !combined ? current.identities ?? [] : []
  return (
    <>
      <div className="hero-figure">
        <Fitted text={metric === 'tokens' || metric === 'totalTokens'
          ? tokenTotal(tokens)
          : `${isEstimatedCost(totals.cost, estimated, cost) ? '~' : ''}${cost}`}
        />
        <div className="hero-counts">
          {metric === 'tokens' ? (
            <>
              <span>{t('%@ in', formatTokens(totals.inputTokens))}</span>
              <span>{t('%@ out', formatTokens(totals.outputTokens))}</span>
            </>
          ) : (
            <>
              <span>{callCount(totals.calls, false)}</span>
              {combined
                ? <span title={t('Session identities are unavailable across devices.')}>{t('Session count unavailable')}</span>
                : <span title={isExactCount(basis) ? undefined : t('Older session logs may be unavailable.')}>{sessionCount(current.listedSessions ?? current.sessions, basis)}</span>}
            </>
          )}
        </div>
      </div>
      {combined && <DeviceRows usage={combined} />}
      {accounts.length > 1 && <AccountRows rows={accounts} basis={basis} />}
      {saved > 0 && <div className="hero-saved"><QuietNote>{t('Saved %@ with local models', money.full(saved))}</QuietNote></div>}
    </>
  )
}

function tokenTotal(tokens: number): string {
  return `${tokens >= 1_000_000_000 ? `${(tokens / 1_000_000_000).toFixed(2)}B` : formatTokens(tokens)} tok`
}

const SIZES = [34, 28, 23]
const SMALLEST = 14

/// The largest size that leaves room for the calls and sessions.
function Fitted({ text }: { text: string }) {
  const ref = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const label = ref.current
    if (!label) return
    label.style.fontSize = `${SIZES[0]}px`
    const { scrollWidth: needed, clientWidth: room } = label
    const size = SIZES.find(size => Math.ceil(needed * size / SIZES[0]) <= room) ?? Math.max(SMALLEST, SIZES[0] * room / needed - 0.5)
    label.style.fontSize = `${size}px`
  })
  return <span ref={ref} className="hero-total">{text}</span>
}

function ScopeMenu({ scope, canCombine, accounts, accountId, onScope, onAccount }: ScopeChoice) {
  const [isOpen, setOpen] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  const account = accounts.find(option => option.id === accountId)
  const name = account?.label ?? t(SCOPE_NAMES[scope])
  const entries: MenuEntry[] = [
    { label: t(SCOPE_NAMES.local), isOn: scope === 'local', act: () => onScope('local') },
    { label: t(SCOPE_NAMES.combined), isOn: scope === 'combined', isDisabled: !canCombine, act: () => onScope('combined') },
    ...(accounts.length > 1 ? [
      'divider' as const,
      { heading: t('Claude accounts') },
      { label: t('All accounts'), isOn: !account, act: () => onAccount(null) },
      ...accounts.map(option => ({ label: option.label, isOn: option === account, act: () => onAccount(option.id) })),
    ] : []),
  ]
  return (
    <>
      <button
        ref={button}
        type="button"
        className="text-button scope-button"
        aria-label={`${t('Which usage to count')}: ${name}`}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        onClick={() => setOpen(!isOpen)}
      >
        <Glyph name={account ? 'account' : 'device'} size={14} />
        <Middle text={name} />
        <ChevronDown size={9} strokeWidth={2.2} />
      </button>
      {isOpen && <Menu anchor={button} label={t('Which usage to count')} entries={entries} onClose={() => setOpen(false)} />}
    </>
  )
}

function DeviceRows({ usage }: { usage: CombinedUsage }) {
  const { short } = useMoney()
  return (
    <div className="hero-sources">
      {usage.perDevice.map(device => (
        <SourceRow
          key={device.id}
          icon="device"
          name={device.local ? t('%@ · local', device.name) : device.name}
          note={device.error ? null : formatTokens(device.inputTokens === undefined ? device.totalTokens : device.inputTokens + (device.outputTokens ?? 0))}
          value={device.error ? null : short(device.cost)}
        />
      ))}
      <QuietNote>
        {`${t('%1$lld of %2$lld devices', usage.combined.reachableCount, usage.combined.deviceCount)} · ${t('the sections below count this PC only')}`}
      </QuietNote>
    </div>
  )
}

function AccountRows({ rows, basis }: { rows: IdentityRow[]; basis?: SessionCountBasis }) {
  const { short } = useMoney()
  return (
    <div className="hero-sources">
      {[...rows].sort((a, b) => b.cost - a.cost).map(row => (
        <SourceRow
          key={row.hash}
          icon="account"
          name={[row.hash === 'unattributed' ? t('Unattributed') : row.label, row.plan].filter(Boolean).join(' · ')}
          note={`${callCount(row.calls, false)} · ${shortSessionCount(row.sessions, basis)}`}
          value={short(row.cost)}
        />
      ))}
    </div>
  )
}

/// `value` is null when the device did not answer.
function SourceRow({ icon, name, note, value }: { icon: 'device' | 'account'; name: string; note: ReactNode; value: string | null }) {
  return (
    <div className="source-row">
      <Glyph name={icon} size={14} />
      <Middle text={name} className="source-row-name" />
      {note && <span className="source-row-note">{note}</span>}
      {value ? <span className="source-row-value">{value}</span> : <span>{t('Unavailable')}</span>}
    </div>
  )
}
