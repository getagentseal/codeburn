import { useEffect, useSyncExternalStore } from 'react'

import { derive, PRESETS, readHex } from './color'

/** 'next' draws the new frame and pages. No control sets it yet. */
export type Design = 'today' | 'next'

const DESIGN_KEY = 'codeburn.design'
const ACCENT_KEY = 'codeburn.accent'

const listeners = new Set<() => void>()

function read(key: string): string | null {
  try { return globalThis.localStorage?.getItem(key) ?? null } catch { return null }
}

function write(key: string, value: string | null): void {
  try {
    if (value === null) globalThis.localStorage?.removeItem(key)
    else globalThis.localStorage?.setItem(key, value)
  } catch { /* storage can be unavailable */ }
  for (const listener of [...listeners]) listener()
}

// `storage` only reaches the other windows, so a value typed into this window's
// console is picked up when the window gets the focus back.
function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  window.addEventListener('storage', listener)
  window.addEventListener('focus', listener)
  return () => {
    listeners.delete(listener)
    window.removeEventListener('storage', listener)
    window.removeEventListener('focus', listener)
  }
}

export const readDesign = (): Design => read(DESIGN_KEY) === 'next' ? 'next' : 'today'

export function useDesign(): Design {
  return useSyncExternalStore(subscribe, readDesign)
}

export function setDesign(design: Design): void {
  write(DESIGN_KEY, design === 'next' ? 'next' : null)
}

/** The name of a preset or a color of one's own as "#rrggbb". */
export function readAccent(): string {
  const saved = read(ACCENT_KEY) ?? ''
  return accentColor(saved) ? saved : PRESETS[0][0]
}

export function accentColor(accent: string): string | null {
  return PRESETS.find(([name]) => name === accent)?.[1] ?? (accent.startsWith('#') ? readHex(accent) : null)
}

export function useAccent(): string {
  return useSyncExternalStore(subscribe, readAccent)
}

export function setAccent(accent: string): void {
  write(ACCENT_KEY, accent)
}

/** Hands the picked color to the tokens in system.css. They sit on <html>, under
 *  names of their own, because menus and tips are drawn outside the frame. */
export function useAccentColors(on: boolean): void {
  const accent = useAccent()
  useEffect(() => {
    const color = on ? accentColor(accent) : null
    if (!color) return
    const { style } = document.documentElement
    const names = Object.entries(derive(color).colors).map(([name, [light, dark]]) => {
      style.setProperty(`--pick-${name}`, `light-dark(${light}, ${dark})`)
      return `--pick-${name}`
    })
    return () => { for (const name of names) style.removeProperty(name) }
  }, [accent, on])
}
