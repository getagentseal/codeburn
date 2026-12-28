import { createContext, useContext } from 'react'
import { localDateKey, periodWindowStart } from '../../lib/period'
import type { DateRange, Period, SessionDrillRow, ContributionSegment } from '../../lib/types'
import { type Report, add, numbers } from '../../../../src/sharing/sync-types'
import { say } from './labels'

export const RemoteData = createContext<Report[]>([])
export const useRemote = () => useContext(RemoteData)
export const datesOf = (period: Period, range?: DateRange | null) =>
  range ?? { from: periodWindowStart(period), to: localDateKey(new Date()) }
export function mergeSessions(local: SessionDrillRow[], reports: Report[], range: DateRange, ids: string[] = []): SessionDrillRow[] {
  if (!reports.some((p) => !p.local && p.categories.includes('sessions'))) return local
  const known = new Set([...ids, ...local.map((r) => r.sessionId)])
  const localDays = new Set<string>()
  const remote = new Map<string, SessionDrillRow>()
  for (const peer of reports.filter((p) => p.local))
    for (const d of peer.days)
      for (const r of d.rows) if (r.kind === 'sessions' && r.localId && known.has(r.localId)) localDays.add(r.name + ':' + d.date)
  const seen = new Set(localDays)
  for (const peer of reports) {
    if (peer.local || !peer.categories.includes('sessions')) continue
    for (const day of peer.days) {
      if (day.date < range.from || day.date > range.to) continue
      for (const r of day.rows) {
        if (r.kind !== 'sessions' || !r.start || !r.end) continue
        const key = r.name + ':' + day.date
        if (seen.has(key)) continue
        seen.add(key)
        let row = remote.get(r.name)
        if (!row) {
          const project = r.project || peer.name
          row = {
            sessionId: 'sync-' + r.name,
            provider: r.tool ?? 'unknown',
            project,
            projectId: project,
            title: peer.name + ' · ' + (r.project || say('Session', 'Session')) + ' · ' + r.name.slice(0, 8),
            synced: {
              id: peer.id,
              name: peer.name,
              key: r.name,
              text: peer.categories.includes('prompts') || peer.categories.includes('replies'),
            },
            ...numbers({}),
            turns: r.turns ?? 0,
            models: r.models ?? [],
            startedAt: r.start,
            endedAt: r.end,
            durationMs: Math.max(0, Date.parse(r.end) - Date.parse(r.start)),
            contributions: { segments: [] },
          }
          remote.set(r.name, row)
        }
        if (peer.categories.includes('actions') && row.synced)
          for (const action of r.actions ?? []) {
            const actions = (row.synced.actions ??= [])
            const prior = actions.find((a) => a.name === action.name && a.group === action.group)
            if (prior) {
              prior.count += action.count
              prior.cost += action.cost
            } else actions.push({ ...action })
          }
        row.models = [...new Set([...row.models, ...(r.models ?? [])])]
        add(row, r)
        for (const segment of r.segments ?? [r]) {
          const s: ContributionSegment = {
            day: day.date,
            ...numbers(segment),
            category: 'category' in segment ? (segment.category ?? null) : null,
            branch: 'branch' in segment ? (segment.branch ?? null) : null,
            prs: 'prs' in segment ? (segment.prs ?? []).map((k) => 'https://github.com/' + k.replace('#', '/pull/')) : [],
            models: !Array.isArray(segment.models) && segment.models ? segment.models : {},
          }
          row.contributions!.segments.push(s)
          if (s.branch && !row.branches?.includes(s.branch)) (row.branches ??= []).push(s.branch)
        }
      }
    }
  }
  return [...local, ...remote.values()]
}
