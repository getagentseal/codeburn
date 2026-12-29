import { codeburn } from './ipc'

export type Theme = 'light' | 'dark' | 'system'

/** Colours the page, and the title bar that Windows and Linux draw above it. */
export function applyTheme(theme: Theme): void {
  if (theme === 'system') document.documentElement.removeAttribute('data-theme')
  else document.documentElement.setAttribute('data-theme', theme)
  void codeburn.setTheme?.(theme)?.catch(() => {})
}
