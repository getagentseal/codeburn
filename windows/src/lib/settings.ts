import { useSyncExternalStore } from 'react'

/// The few preferences that live in the webview (everything the CLI also needs, like the
/// currency, lives in ~/.config/codeburn/config.json via the Rust side).

const KEYS = {
  theme: 'codeburn.theme',
  layout: 'codeburn.popover.sections',
  trendShowsTokens: 'codeburn.popover.trendShowsTokens',
  limitsShowLeft: 'codeburn.popover.limitsShowLeft',
  limitsShowClock: 'codeburn.popover.limitsShowClock',
  starBannerDismissed: 'codeburn.starBannerDismissed',
  starNudgeOpens: 'codeburn.starNudgeOpens',
  starNudgeDone: 'codeburn.starNudgeDone',
  trayBadge: 'codeburn.trayBadge',
  accent: 'codeburn.accent',
  accentOwn: 'codeburn.accentOwn',
} as const

type Key = keyof typeof KEYS

export function readSetting(key: Key): string | null {
  try {
    return localStorage.getItem(KEYS[key])
  } catch {
    return null
  }
}

export function writeSetting(key: Key, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(KEYS[key])
    else localStorage.setItem(KEYS[key], value)
  } catch {
    // Storage can be unavailable in a locked-down webview; preferences are best-effort.
  }
}

const flagListeners = new Set<() => void>()
const watchFlags = (listener: () => void) => {
  flagListeners.add(listener)
  return () => { flagListeners.delete(listener) }
}

/// A yes or no that is off until someone turns it on, the same in every place that shows it.
export function useFlag(key: Key): [isOn: boolean, set: (isOn: boolean) => void] {
  const isOn = useSyncExternalStore(watchFlags, () => readSetting(key) === 'yes')
  return [isOn, next => {
    writeSetting(key, next ? 'yes' : null)
    for (const listener of flagListeners) listener()
  }]
}

export type Theme = 'light' | 'dark'

export function applyTheme(theme: Theme | null): void {
  if (theme) document.documentElement.setAttribute('data-theme', theme)
  else document.documentElement.removeAttribute('data-theme')
  writeSetting('theme', theme)
}
