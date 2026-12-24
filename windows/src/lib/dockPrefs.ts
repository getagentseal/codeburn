/// The Capacity Dock's own preferences, from mac/.../Data/CapacityDockPreferences.swift.
///
/// They live in `windows-dock.json` rather than `windows-settings.json` because the rail's
/// placement is already there and the dock reads the file from Rust before the page exists.
/// `codeburn://dock-settings-changed` carries the whole object after every write.

import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'

export type DockTheme = 'graphite' | 'glass'
export type DockGaugeShape = 'circle' | 'squircle'
/// How the rail draws Claude with more than one config directory.
export type DockClaudeProfiles = 'combined' | 'separate'

export const DOCK_CLAUDE_PROFILES: Array<{ id: DockClaudeProfiles; label: string }> = [
  { id: 'combined', label: 'Combined' },
  { id: 'separate', label: 'Separate rings' },
]

export const DOCK_THEMES: Array<{ id: DockTheme; label: string }> = [
  { id: 'graphite', label: 'Graphite' },
  // The mac's second appearance is Liquid Glass. Windows cannot shape its acrylic material:
  // the DWM backdrop is drawn for the whole window rectangle and neither a window region nor
  // the corner preference clips it, and the dock's window is far bigger than the rail it
  // paints. So this is a translucent surface the page draws inside the rail's own outline,
  // which is what "glass" can mean for a shaped window here.
  { id: 'glass', label: 'Glass' },
]

export const DOCK_GAUGE_SHAPES: Array<{ id: DockGaugeShape; label: string }> = [
  { id: 'circle', label: 'Circle' },
  { id: 'squircle', label: 'Squircle' },
]

export type DockDetailTheme = 'match' | 'graphite' | 'glass'

/// The hover bubble's surface. `match` is the rail's own theme, which is what it always was.
export const DOCK_DETAIL_THEMES: Array<{ id: DockDetailTheme; label: string }> = [
  { id: 'match', label: 'Match dock' },
  { id: 'graphite', label: 'Graphite' },
  { id: 'glass', label: 'Glass' },
]

/// CapacityDockPreferences.scaleRange and its 0.05 step.
export const DOCK_SCALE_MIN = 0.6
export const DOCK_SCALE_MAX = 1.2
export const DOCK_SCALE_STEP = 0.05
/// A second line does not fit the smaller rails.
export const DOCK_RESET_TIME_MIN_PERCENT = 80
/// CapacityDockPreferences.maxAutoProviders.
export const DOCK_MAX_AUTO_PROVIDERS = 5

export type DockPrefs = {
  enabled: boolean
  preferred: string | null
  scale: number
  theme: DockTheme
  gaugeShape: DockGaugeShape
  detailTheme: DockDetailTheme
  /// Which providers the rail shows. Empty means nothing has been chosen yet, which is what
  /// lets the dock auto-seed from whatever is connected.
  providers: string[]
  /// Latches once the user edits the provider set, so auto-seeding stops second-guessing them.
  manualSelection: boolean
  /// Keeps every selected ring out at rest instead of collapsing to the resting provider.
  keepExpanded: boolean
  /// One Claude ring, or one captioned ring per config directory.
  claudeProfiles: DockClaudeProfiles
  /// A line under each number with the time until the reset, from DOCK_RESET_TIME_MIN_PERCENT up.
  showResetTime: boolean
}

export const DEFAULT_DOCK_PREFS: DockPrefs = {
  enabled: false,
  preferred: null,
  scale: DOCK_SCALE_MIN,
  theme: 'graphite',
  gaugeShape: 'circle',
  detailTheme: 'match',
  providers: [],
  manualSelection: false,
  keepExpanded: false,
  claudeProfiles: 'combined',
  showResetTime: false,
}

export function parseDockPrefs(raw: Record<string, unknown>): DockPrefs {
  const scale = typeof raw.scale === 'number' && Number.isFinite(raw.scale) ? raw.scale : DOCK_SCALE_MIN
  return {
    enabled: raw.enabled === true,
    preferred: typeof raw.preferred === 'string' ? raw.preferred : null,
    scale: Math.min(DOCK_SCALE_MAX, Math.max(DOCK_SCALE_MIN, scale)),
    theme: raw.theme === 'glass' || raw.theme === 'acrylic' ? 'glass' : 'graphite',
    gaugeShape: raw.gaugeShape === 'squircle' ? 'squircle' : 'circle',
    detailTheme: raw.detailTheme === 'graphite' || raw.detailTheme === 'glass' ? raw.detailTheme : 'match',
    providers: Array.isArray(raw.providers) ? raw.providers.filter((p): p is string => typeof p === 'string') : [],
    manualSelection: raw.manualSelection === true,
    keepExpanded: raw.keepExpanded === true,
    claudeProfiles: raw.claudeProfiles === 'separate' ? 'separate' : 'combined',
    showResetTime: raw.showResetTime === true,
  }
}

export function hasResetLine(prefs: DockPrefs, scale: number): boolean {
  return prefs.showResetTime && Math.round(scale * 100) >= DOCK_RESET_TIME_MIN_PERCENT
}

export async function loadDockPrefs(): Promise<DockPrefs> {
  try {
    return parseDockPrefs(await invoke<Record<string, unknown>>('dock_prefs') ?? {})
  } catch {
    return DEFAULT_DOCK_PREFS
  }
}

/// One write at a time. The command is async on the Rust side, so two writes started together
/// are two tasks that can finish in either order, and a dragged size slider starts one every
/// few pixels: the last value the reader chose could be overwritten by an earlier one, leaving
/// the rail at a size the slider does not show. Writes queue behind each other, and a patch
/// that is still waiting is merged into the one ahead of it rather than costing another round
/// trip, which is also what keeps the rail moving smoothly under the slider.
let writeChain: Promise<DockPrefs> = Promise.resolve(DEFAULT_DOCK_PREFS)
let pending: Partial<DockPrefs> | null = null

export function writeDockPrefs(patch: Partial<DockPrefs>): Promise<DockPrefs> {
  if (pending) {
    Object.assign(pending, patch)
    return writeChain
  }
  const queued: Partial<DockPrefs> = { ...patch }
  pending = queued
  writeChain = writeChain.then(async () => {
    pending = null
    try {
      return parseDockPrefs(await invoke<Record<string, unknown>>('set_dock_prefs', { patch: queued }) ?? {})
    } catch {
      return loadDockPrefs()
    }
  })
  return writeChain
}

export function onDockPrefsChanged(listener: (prefs: DockPrefs) => void): () => void {
  let stop: (() => void) | null = null
  let cancelled = false
  void listen<Record<string, unknown>>('codeburn://dock-settings-changed', event => {
    listener(parseDockPrefs(event.payload ?? {}))
  }).then(fn => {
    if (cancelled) fn()
    else stop = fn
  })
  return () => {
    cancelled = true
    if (stop) stop()
  }
}

/// CapacityDockPreferences.normalizedPreferred: the rail can only rest on a provider it is
/// actually showing, so a resting provider that has left the set gives way to the first one
/// still in it.
export function normalizedPreferred(preferred: string | null, selected: string[]): string | null {
  if (preferred !== null && selected.includes(preferred)) return preferred
  return selected[0] ?? null
}

/// Ids in order, skipping duplicates, capped at the rail's auto-seed limit.
function cappedIds(ids: string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const id of ids) {
    if (seen.has(id)) continue
    seen.add(id)
    out.push(id)
    if (out.length >= DOCK_MAX_AUTO_PROVIDERS) break
  }
  return out
}

/// CapacityDockPreferences.autoSeedFromConnected: until the user edits the provider set, a
/// newly connected provider fills a free slot. The resting provider and anyone already on
/// the rail stay, in their current order, so one quota refresh that misses Codex cannot
/// replace the rail with Cursor and leave that as the saved choice. Returns the patch to
/// write, or null when there is nothing to do.
export function autoSeed(prefs: DockPrefs, connected: string[], known?: string[]): Partial<DockPrefs> | null {
  if (prefs.manualSelection) return null
  // Nothing connected yet is a reason to wait, not a reason to empty the dock.
  if (connected.length === 0 && prefs.providers.length === 0) return null
  // A resting provider that this refresh did not report is kept at the front of the
  // candidates so the cap cannot drop it to make room for whoever did answer. Only one the
  // CLI reads: a rail of separate Claude rings also saves its profile row id as the resting
  // choice, and that id is not a provider.
  const pinned = prefs.preferred !== null
    && !prefs.providers.includes(prefs.preferred)
    && (known?.includes(prefs.preferred) ?? true)
    ? [prefs.preferred]
    : []
  const desired = cappedIds([...pinned, ...prefs.providers, ...connected])
  if (desired.length === 0) return null
  if (desired.length === prefs.providers.length && desired.every((id, i) => prefs.providers[i] === id)) {
    return null
  }
  const preferred = normalizedPreferred(prefs.preferred, desired)
  // Leave a saved resting provider out of the patch when it did not change. The file is
  // shared with the desktop app, and a key this write does not mean to change stays as it was.
  if (preferred === prefs.preferred) return { providers: desired }
  return { providers: desired, preferred }
}

/// CapacityDockProviderSelection.canDeselect: the rail must never end up with nothing to
/// show, so the last connected provider in the set stays switched on.
export function canDeselect(id: string, selected: string[], isConnected: (id: string) => boolean): boolean {
  if (!selected.includes(id)) return true
  if (!isConnected(id)) return true
  return selected.filter(isConnected).length > 1
}

/// CapacityDockProviderSelection.manageableProviders: everything connected, plus anything
/// already in the set, so a provider whose connection later fails can still be removed.
export function manageableProviders(all: string[], selected: string[], isConnected: (id: string) => boolean): string[] {
  return all.filter(id => selected.includes(id) || isConnected(id))
}
