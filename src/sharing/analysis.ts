import { mkdir, readFile, rename, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { getSharingDir } from './store.js'
import { numbers, type RecordRow, type Day, type Category } from './sync-types.js'

const fields = {
  git: ['added', 'present', 'commits', 'productive', 'reverted', 'abandoned', 'ambiguous', 'untracked'],
  archive: ['score', 'findings', 'tokensSaved'],
} as const
export type Analysis = Partial<Record<(typeof fields)[keyof typeof fields][number], number>>
export function sanitizeAnalysis(value: Analysis, kind: keyof typeof fields) {
  const result: Analysis = {}
  for (const key of fields[kind]) {
    const n = value[key]
    if (n == null) continue
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || (key === 'score' && n > 100))
      throw Error('Invalid analysis measurement')
    result[key] = n
  }
  return result
}
function path(dir: string, kind: keyof typeof fields) {
  return join(dir, 'sync-v1', kind + '-monthly.json')
}
export async function readAnalysis(keys: Category[], dir = getSharingDir()) {
  const days: Day[] = []
  for (const kind of ['git', 'archive'] as const) {
    if (!keys.includes(kind)) continue
    try {
      const rows = JSON.parse(await readFile(path(dir, kind), 'utf8')) as Day[]
      for (const day of rows) days.push({ date: day.date, rows: day.rows.filter((r) => r.kind === kind) })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
  }
  return days
}
export async function analyze(kind: 'git' | 'archive', dir = getSharingDir(), now = new Date()) {
  const { loadPricing } = await import('../models.js')
  await loadPricing()
  const { toDateString } = await import('../daily-cache.js')
  const days = new Map<string, Day>()
  function row(month: string, name: string, analysis: Analysis, savingsUSD = 0) {
    const date = month + '-01'
    const d = days.get(date) ?? { date, rows: [] as RecordRow[] }
    d.rows.push({ kind, name, ...numbers({ savingsUSD }), analysis: sanitizeAnalysis(analysis, kind), checked: now.toISOString() })
    days.set(date, d)
  }
  if (kind === 'git') {
    const { computeLines, linesRange } = await import('../lines.js')
    const range = linesRange(now)
    const keys = new Map<string, string[]>()
    const verdicts = new Map<string, Analysis>()
    const lines = await computeLines(
      range,
      'all',
      [],
      [],
      now,
      undefined,
      (_family, verdict, session) => {
        const month = toDateString(new Date(session.firstTimestamp)).slice(0, 7)
        const bucket = verdicts.get(month) ?? {}
        bucket[verdict.category] = (bucket[verdict.category] ?? 0) + 1
        verdicts.set(month, bucket)
      },
      (month, sha) => {
        const list = keys.get(month) ?? []
        list.push(
          createHash('sha256')
            .update('codeburn:git:' + sha)
            .digest('hex'),
        )
        keys.set(month, list)
      },
    )
    for (const m of lines.months) {
      row(m.month, 'git', { ...verdicts.get(m.month), commits: m.commits, added: m.added, present: m.present.at(-1) })
      days.get(m.month + '-01')!.rows[0].commitKeys = (keys.get(m.month) ?? []).sort()
    }
  } else {
    const { buildDurablePeriod } = await import('../usage-aggregator.js')
    const { getDateRange } = await import('../cli-date.js')
    const { filterProjectsByDateRange } = await import('../parser.js')
    const { scanAndDetect, findingUSD, totalSavingsUSD } = await import('../optimize.js')
    const { liveProjects, cache } = await buildDurablePeriod(getDateRange('lifetime'))
    if (cache.complete === false) throw Error('History still loading')
    const months = new Set(
      liveProjects.flatMap((p) =>
        p.sessions.flatMap((s) =>
          s.turns.flatMap((t) => t.assistantCalls.map((c) => toDateString(new Date(c.timestamp)).slice(0, 7))),
        ),
      ),
    )
    for (const month of [...months].sort()) {
      if (!/^\d{4}-\d{2}$/.test(month)) continue
      const start = new Date(month + '-01T00:00:00'),
        end = new Date(Math.min(+now, +new Date(start.getFullYear(), start.getMonth() + 1, 1) - 1))
      if (+end < +start) continue
      const range = { start, end }
      const projects = filterProjectsByDateRange(liveProjects, range)
      if (!projects.length) continue
      const { findings, healthScore, costRate } = await scanAndDetect(projects, range, 'all')
      row(month, 'summary', { score: healthScore, findings: findings.length }, totalSavingsUSD(findings, costRate))
      for (const f of findings)
        if (/^[a-z0-9_-]+$/i.test(f.id)) row(month, f.id, { tokensSaved: f.tokensSaved }, findingUSD(f, costRate))
    }
  }
  const file = path(dir, kind),
    tmp = file + '.' + randomUUID()
  await mkdir(join(dir, 'sync-v1'), { recursive: true, mode: 0o700 })
  try {
    await writeFile(tmp, JSON.stringify([...days.values()]), { mode: 0o600, flag: 'wx' })
    await rename(tmp, file)
  } finally {
    await rm(tmp, { force: true })
  }
  return { kind, months: days.size, checked: now.toISOString() }
}
