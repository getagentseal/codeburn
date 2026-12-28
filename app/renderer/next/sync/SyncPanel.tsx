import { Icon } from '../icons'
import { useState, useEffect, useRef } from 'react'
import { type Report, type Connection, type Category } from '../../../../src/sharing/sync-types'
import { codeburn, normalizeCliError } from '../../lib/ipc'

import { localDateKey, periodWindowStart } from '../../lib/period'
import type { DateRange, Period } from '../../lib/types'
import type { Section } from '../../pages'

import { say } from './labels'
import type { ExportWindow } from './SyncExport'
import './sync.css'

const defaults: Partial<Record<Section, Category>> = {
  sessions: 'sessions',
  models: 'models',
  spend: 'projects',
  pullRequests: 'pulls',
  compare: 'models',
  periods: 'usage',
  results: 'results',
  optimize: 'optimize',
  today: 'usage',
  overview: 'usage',
}
export function SyncProgress({ busy }: { busy: boolean }) {
  const [progress, setProgress] = useState('')
  useEffect(() => {
    setProgress('')
    if (busy)
      return codeburn.onProgress?.((e) => {
        if (e.kind === 'tick' && e.provider === 'device-sync')
          setProgress(e.done + ' / ' + e.total + ' · ' + ((e.bytes ?? 0) / 1000000).toFixed(2) + say(' MB', ' Mo'))
      })
  }, [busy])
  return busy && progress ? <small role="status">{progress}</small> : null
}
export function useSynced(enabled: boolean, refresh: number) {
  const [reports, setReports] = useState<Report[]>([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const manual = useRef(false)
  const [nonce, setNonce] = useState(0)
  useEffect(() => {
    if (!enabled || !manual.current) setReports([])
    setError('')
    setBusy(false)
    if (!enabled || !codeburn.deviceSync) return
    const call = codeburn.deviceSync
    let first = !manual.current
    let active = true,
      loading = false
    async function load() {
      if (loading || !active) return
      loading = true
      try {
        const items = (await call('status')) as Connection[]
        if (!active) return
        if (!items.some((c) => c.direction === 'receive' && c.enabled)) {
          setReports([])
          return
        }
        setBusy(true)
        const read = async () => {
          const data = (await call('report')) as Report[]
          if (active) setReports(data)
        }
        const force = manual.current
        manual.current = false
        const stale = items.some(
          (c) => c.direction === 'receive' && c.enabled && !c.paused && (!c.saved || Date.now() - c.saved >= 240000),
        )
        if (!force && !stale) {
          setError('')
          await read()
          return
        }
        if (
          first &&
          items.some((c) => c.saved) &&
          items.every((c) => c.paused || !c.available?.some((k) => k === 'prompts' || k === 'replies'))
        )
          await read()
        if (!active || !items.some((c) => c.direction === 'receive' && c.enabled && !c.paused)) return
        const result = (await call(force ? 'quick' : 'refresh')) as Connection[]
        if (!active) return
        setError(
          result
            .filter((r) => r.error)
            .map((r) => r.name + ' · ' + r.error)
            .join(' · '),
        )
        await read()
      } catch (e) {
        if (active) setError(normalizeCliError(e).message)
      } finally {
        first = false
        loading = false
        if (active) setBusy(false)
      }
    }
    void load()
    const handle = setInterval(() => void load(), 300000)
    return () => {
      active = false
      clearInterval(handle)
    }
  }, [enabled, refresh, nonce])
  return {
    reports,
    error,
    busy,
    retry: () => {
      manual.current = true
      setNonce((n) => n + 1)
    },
  }
}

export function SyncPanel({
  state,
  section,
  period,
  range,
  comparison,
  children,
  exportWindow,
}: {
  children?: React.ReactNode
  exportWindow?: { current: ExportWindow | null }
  comparison?: { now: DateRange; before: DateRange }
  state: ReturnType<typeof useSynced>
  section: Section
  period: Period
  range: DateRange | null
}) {
  const { reports: source, busy, error, retry } = state
  const requested = defaults[section]
  const today = localDateKey(new Date())
  const dates =
    comparison?.now ??
    (section === 'today'
      ? { from: today, to: today }
      : section === 'results'
        ? { from: '1970-01-01', to: today }
        : (range ?? { from: periodWindowStart(period), to: today }))
  useEffect(() => {
    if (exportWindow && requested) exportWindow.current = { dates, requested }
  }, [exportWindow, requested, dates.from, dates.to])
  const peers = source.filter((r) => !r.local)
  if (!requested || (!peers.length && !busy && !error)) return <>{children}</>
  return (
    <>
      <div className="cb-syncbar">
        <div className="cb-syncrow">
          <div className="cb-syncstate" role="status">
            <Icon name="device" />
            <strong>{peers.length === 1 ? peers[0].name : say('Device sync', 'Synchronisation')}</strong>
            <span>
              {error
                ? say('Check sync', 'À vérifier')
                : busy
                  ? say('Syncing…', 'En cours…')
                  : peers.length
                    ? say('Last sync ', 'Dernière synchro ') +
                      new Date(Math.min(...peers.map((p) => p.saved))).toLocaleString(undefined, {
                        month: 'short',
                        day: 'numeric',
                        hour: '2-digit',
                        minute: '2-digit',
                      })
                    : say('No data', 'Aucune donnée')}
            </span>
          </div>
          <div className="cb-syncactions">
            <button type="button" className="cb-button plain" disabled={busy} onClick={retry}>
              <Icon name="refresh" />
              {say('Refresh', 'Actualiser')}
            </button>
          </div>
        </div>
      </div>
      {children}
    </>
  )
}
