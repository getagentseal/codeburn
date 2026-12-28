import { createContext, useContext, useState, useEffect } from 'react'
import { categories, type Category, type Report } from '../../../../src/sharing/sync-types'
import { t } from '../../i18n'
import { codeburn, normalizeCliError } from '../../lib/ipc'
import { localDateKey, periodWindowStart } from '../../lib/period'
import type { DateRange, Period } from '../../lib/types'
import { Card } from '../overview/Card'
import { label, say } from './labels'
import { rollup } from './rollup'
import './sync.css'

export type ExportWindow = { dates: DateRange; requested: Category }
export const ExportScope = createContext<ExportWindow | null>(null)

function download(rows: unknown[], kind: Category | 'details', range: DateRange) {
  const url = URL.createObjectURL(new Blob([JSON.stringify({ range, kind, rows }, null, 2)], { type: 'application/json' }))
  const a = document.createElement('a')
  a.download = 'codeburn-' + kind + '-' + range.from + '-' + range.to + '.json'
  a.href = url
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 5000)
}

export function SyncExport({ period, refreshToken }: { period: Period; refreshToken: number }) {
  const window = useContext(ExportScope)
  const [source, setSource] = useState<Report[] | null>(null)
  const [error, setError] = useState('')
  const [attempt, retry] = useState(0)
  const [choice, choose] = useState<Category | 'details' | null>(null)
  useEffect(() => {
    let active = true
    setSource(null)
    setError('')
    codeburn
      .deviceSync?.('report')
      .then((data) => {
        if (active) setSource(data as Report[])
      })
      .catch((e) => {
        if (active) setError(normalizeCliError(e).message)
      })
    return () => {
      active = false
    }
  }, [refreshToken, attempt])
  const requested = window?.requested ?? 'usage'
  const dates = window?.dates ?? { from: periodWindowStart(period), to: localDateKey(new Date()) }
  const reports = source ?? []
  const peers = reports.filter((p) => !p.local)
  const available = categories.filter(
    (k) =>
      !['prompts', 'replies', 'observations', 'delivery', 'stories', 'accounts', 'archive', 'git'].includes(k) &&
      peers.some((r) => r.categories.includes(k)),
  )
  const kind =
    choice && choice !== 'details' && available.includes(choice)
      ? choice
      : requested && available.some((k) => k === requested)
        ? requested
        : available[0]

  if (source && !peers.length) return null
  return (
    <Card
      title={say('Synced usage', 'Utilisation synchronisée')}
      hint={say(
        'Export saved data from this computer and paired devices.',
        'Exporte les données enregistrées sur cet ordinateur et les appareils associés.',
      )}
    >
      {error ? (
        <div role="alert">
          {error}{' '}
          <button type="button" className="cb-button plain" onClick={() => retry((i) => i + 1)}>
            {say('Retry', 'Réessayer')}
          </button>
        </div>
      ) : !source ? (
        <p role="status">{say('Loading saved reports…', 'Chargement des rapports enregistrés…')}</p>
      ) : (
        <>
          <div className="cb-syncinfo">
            <div className="cb-syncrow">
              <label>
                {say('Data to export', 'Données à exporter')}
                <select
                  className="cb-select"
                  value={!kind || choice === 'details' ? 'details' : kind}
                  onChange={(e) => choose(e.target.value as Category | 'details')}
                >
                  {available.map((k) => (
                    <option key={k} value={k}>
                      {label(k)}
                    </option>
                  ))}
                  <option value="details">{say('All categories by computer', 'Toutes les catégories par ordinateur')}</option>
                </select>
              </label>
              <button
                type="button"
                className="cb-button"
                onClick={() => {
                  if (!kind || choice === 'details')
                    download(
                      reports.map((p) => ({
                        name: p.name,
                        saved: p.saved,
                        categories: p.categories,
                        days: p.days
                          .filter((d) => d.date >= dates.from && d.date <= dates.to)
                          .map((d) => ({ date: d.date, rows: d.rows.map(({ localId, ...row }) => row) })),
                      })),
                      'details',
                      dates,
                    )
                  else
                    download(
                      rollup(
                        reports.map((r) => (r.local ? { ...r, name: t('next.filter.thisComputer') } : r)),
                        kind,
                        dates,
                        '',
                        '',
                      ),
                      kind,
                      dates,
                    )
                }}
              >
                {say('Download JSON', 'Télécharger le JSON')}
              </button>
            </div>
            <p>
              {dates.from} – {dates.to} · {say('All computers', 'Tous les ordinateurs')} ·{' '}
              {say('No message text', 'Sans le texte des messages')}
            </p>
          </div>
        </>
      )}
    </Card>
  )
}
