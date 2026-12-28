import { useMemo, useState, type ReactNode } from 'react'
import type { Report, RecordRow } from '../../../../src/sharing/sync-types'
import { formatMoney, moneyTicks } from '../../lib/format'
import { Columns } from '../charts/Columns'
import { Segments } from '../frame/Segments'
import { Card } from '../overview/Card'
import { monthName, percentText } from '../text'
import { countTicks, whole } from '../results/words'
import { say } from './labels'
import './history.css'

type Kind = 'git' | 'archive'
type Metric = 'commits' | 'retention' | 'savings' | 'score' | 'local'
const color = (i: number) => 'var(--series-' + (1 + (i % 5)) + ')'
const nameOf = (p: Report) => (p.local ? say('This computer', 'Cet ordinateur') : p.name)
const monthLabel = (date: string) => monthName(date) + ' ' + date.slice(0, 4)
export function monthly(reports: Report[], kind: Kind) {
  const peers = reports
    .filter((p) => p.categories.includes(kind))
    .map((p) => {
      const rows = new Map<string, RecordRow>()
      const findings = new Map<string, RecordRow[]>()
      for (const day of p.days) {
        const key = day.date.slice(0, 7)
        for (const r of day.rows) {
          if (r.kind !== kind || !r.analysis) continue
          if (kind === 'archive' && r.name !== 'summary') {
            const list = findings.get(key) ?? []
            list.push(r)
            findings.set(key, list)
          } else rows.set(key, r)
        }
      }
      return { p, rows, findings }
    })
    .filter((peer) => peer.rows.size)
  const keys = [...new Set(peers.flatMap((peer) => [...peer.rows.keys()]))].sort()
  const months: string[] = []
  if (keys.length) {
    const date = new Date(keys[0] + '-01T00:00:00Z')
    const end = new Date(keys.at(-1)! + '-01T00:00:00Z')
    while (date <= end) {
      months.push(date.toISOString().slice(0, 7))
      date.setUTCMonth(date.getUTCMonth() + 1)
    }
  }
  // Attribute each SHA once, in its earliest source month even across time zones.
  const commits = new Map<string, { month: string; owners: Set<number> }>()
  let exact = kind === 'git'
  for (const month of months)
    peers.forEach(({ rows }, i) => {
      const row = rows.get(month)
      if (!row) return
      if (!row.commitKeys || row.commitKeys.length !== row.analysis?.commits) {
        exact = false
        return
      }
      for (const key of row.commitKeys) {
        const known = commits.get(key) ?? { month, owners: new Set<number>() }
        known.owners.add(i)
        commits.set(key, known)
      }
    })
  const counts = new Map(months.map((m) => [m, Array<number>(peers.length + 1).fill(0)]))
  let shared = 0
  for (const { month, owners } of commits.values()) {
    const common = owners.size > 1
    counts.get(month)![common ? peers.length : [...owners][0]]++
    if (common) shared++
  }
  return { peers, months, exact, counts, shared, total: commits.size }
}

export function History({
  reports,
  kind,
  local,
  findingName,
}: {
  reports: Report[]
  kind: Kind
  local?: (action?: ReactNode) => ReactNode
  findingName?: (id: string, other: string) => string
}) {
  const { peers, months, exact, counts, shared, total } = useMemo(() => monthly(reports, kind), [reports, kind])
  const git = kind === 'git'
  const [metric, setMetric] = useState<Metric>(git ? 'commits' : 'savings')
  const [selected, select] = useState('')
  if (!peers.some(({ p }) => !p.local)) return <>{local?.()}</>
  const commits = metric === 'commits',
    retention = metric === 'retention',
    savings = metric === 'savings'
  const stacked = commits && exact
  const common = say('Shared commits', 'Commits communs')
  const names = peers.map(({ p }) => nameOf(p))
  if (stacked && shared) {
    names.forEach((name, i) => {
      names[i] = name + say(' only', ' uniquement')
    })
    names.push(common)
  }
  const colors = names.map((_, i) => ({ color: color(i), hatched: i === peers.length }))
  const options: { value: Metric; label: string }[] = git
    ? [
        { value: 'commits', label: 'Commits' },
        { value: 'retention', label: say('Lines kept', 'Lignes conservées') },
        ...(local ? [{ value: 'local' as const, label: say('Local analysis', 'Analyse locale') }] : []),
      ]
    : [
        { value: 'savings', label: say('Savings', 'Économies') },
        { value: 'score', label: 'Score' },
      ]
  const action = (
    <Segments<Metric>
      label={say('Chart metric', 'Indicateur du graphique')}
      look="small"
      options={options}
      value={metric}
      onChange={(v) => {
        setMetric(v)
        select('')
      }}
    />
  )
  if (metric === 'local' && local) return <>{local(action)}</>
  const title = commits
    ? say('Commits by month', 'Commits par mois')
    : retention
      ? say('Lines still in the code', 'Lignes encore présentes')
      : savings
        ? say('Potential savings', 'Économies possibles')
        : say('Optimization score', 'Score d’optimisation')
  const hint = stacked
    ? whole(total) +
      ' ' +
      say('distinct commits across computers', 'commits distincts sur les ordinateurs') +
      (shared ? ' · ' + whole(shared) + ' ' + say('shared, counted once', 'en commun, comptés une fois') : '')
    : commits
      ? say(
          'Counts per computer. Some commit IDs are unavailable.',
          'Comptes par ordinateur. Certains identifiants sont indisponibles.',
        )
      : retention
        ? say(
            'Share of lines added each month that remain today.',
            'Part des lignes ajoutées chaque mois encore présentes aujourd’hui.',
          )
        : savings
          ? say('Monthly estimates per computer, before applying fixes.', 'Estimations mensuelles par ordinateur avant correction.')
          : say('Monthly score out of 100 by computer.', 'Score mensuel sur 100 par ordinateur.')
  const fmt = (n: number) => (commits ? whole(n) : retention ? percentText(n / 100) : savings ? formatMoney(n) : whole(n) + '/100')
  const columns = months.map((month) => {
    const entries = peers.map((peer) => peer.rows.get(month))
    const values = stacked
      ? counts.get(month)!.slice(0, names.length)
      : entries.map((r) => {
          if (!r) return 0
          const a = r.analysis!
          return commits
            ? (a.commits ?? 0)
            : retention
              ? a.added
                ? (100 * (a.present ?? 0)) / a.added
                : 0
              : savings
                ? r.savingsUSD
                : (a.score ?? 0)
        })
    const sum = stacked ? values.reduce((a, b) => a + b, 0) : Math.max(...values)
    const lines = names.map((name, i) => {
      const r = entries[i],
        a = r?.analysis
      const missing =
        !entries.some(Boolean) || (i < peers.length && (!a || (retention && !a.added) || (metric === 'score' && a.score == null)))
      let amount = missing ? '—' : fmt(values[i])
      if (!missing && a) {
        if (retention) amount += ' · ' + whole(a.present ?? 0) + ' / ' + whole(a.added!)
        if (savings && a.score != null) amount += ' · ' + whole(a.score) + '/100'
        if (metric === 'score' && r) amount += ' · ' + formatMoney(r.savingsUSD)
      }
      return { name, amount, ...colors[i] }
    })
    const name = monthLabel(month)
    const amount = !entries.some(Boolean) ? say('No data', 'Aucune donnée') : stacked ? whole(sum) : ''
    return {
      key: month,
      values,
      sum,
      amount,
      tick: monthName(month, 'short'),
      on: selected === month,
      label: [name, amount, ...lines.map((l) => l.name + ' ' + l.amount)].filter(Boolean).join(' · '),
      tip: () => ({ name, amount, lines }),
      onOpen: () => select(month === selected ? '' : month),
    }
  })
  const max = Math.max(1, ...columns.map((c) => c.sum))
  const ticks = commits
    ? countTicks(max)
    : savings
      ? moneyTicks(max)
      : [0, 25, 50, 75, 100].map((at) => ({ at, text: retention ? percentText(at / 100) : String(at) }))
  const range = [...new Set([months[0], months.at(-1)!])].map((m) => monthName(m, 'short') + ' ' + m.slice(0, 4)).join(' – ')
  return (
    <Card title={title} hint={range + ' · ' + hint} action={action} className="cb-monthly">
      <Columns label={title} from="end" average={null} colors={colors} columns={columns} ticks={ticks} grouped={!stacked} />
      <ul className="cb-legend">
        {names.map((name, i) => (
          <li key={i}>
            <i className={colors[i].hatched ? 'cb-dot cb-hatch' : 'cb-dot'} style={{ '--c': colors[i].color }} />
            <span className="cb-cut">{name}</span>
            {stacked && <span className="cb-sub">{whole(columns.reduce((n, c) => n + c.values[i], 0))}</span>}
          </li>
        ))}
      </ul>
      {selected && months.includes(selected) && (
        <div className="cb-month-focus">
          <h3 className="cb-h">{monthLabel(selected)}</h3>
          {peers.map(({ p, rows, findings }) => {
            const row = rows.get(selected),
              a = row?.analysis
            if (!row || !a)
              return (
                <div key={p.id}>
                  <strong>{nameOf(p)}</strong>
                  <p className="cb-hint">{say('No data', 'Aucune donnée')}</p>
                </div>
              )
            return (
              <div key={p.id}>
                <strong>{nameOf(p)}</strong>
                {git ? (
                  <>
                    <p>
                      {whole(a.commits ?? 0)} commits · {say('Lines kept / added', 'Lignes conservées / ajoutées')}{' '}
                      {whole(a.present ?? 0)} / {whole(a.added ?? 0)}
                    </p>
                    <p className="cb-hint">
                      {say('Productive / reverted / abandoned sessions', 'Sessions productives / annulées / abandonnées')} ·{' '}
                      {a.productive ?? 0} / {a.reverted ?? 0} / {a.abandoned ?? 0}
                    </p>
                  </>
                ) : (
                  <>
                    <p>
                      {formatMoney(row.savingsUSD)} · {a.score == null ? '—' : a.score + '/100'} · {a.findings ?? 0}{' '}
                      {say('findings', 'pistes')}
                    </p>
                    {findings.get(selected)?.map((x, i) => (
                      <p key={i} className="cb-hint">
                        {findingName?.(x.name, x.name) ?? x.name} · {formatMoney(x.savingsUSD)} · {whole(x.analysis?.tokensSaved ?? 0)}{' '}
                        tokens
                      </p>
                    ))}
                  </>
                )}
              </div>
            )
          })}
        </div>
      )}
    </Card>
  )
}
