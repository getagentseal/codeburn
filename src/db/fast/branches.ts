// Spend by branch read from the stored sums.
import { existsSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { buildBranchSpendReport, type BranchSpendReport } from '../../branch-spend.js'
import type { ProjectSummary } from '../../types.js'
import { readBranchOrigins } from '../branch-origins.js'
import { each } from '../rows.js'
import { foldersById, placeRows, readRange } from './folders.js'
import { all, close, openScope, type FastRequest } from './models.js'

type Call = { costUSD: number } & Record<string, unknown>
type Sums = {
  session_id: number; record: number; project_id: number; provider_id: number; branch: string; model_id: number; calls: number; cost: number
  input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number; first: number; last: number
}

const nothing = { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 }

export function fastBranchSpend(db: DatabaseSync, request: FastRequest): BranchSpendReport | undefined {
  const q = openScope(db, request)
  // A folder or its remote is another one than the database knows.
  if (!q || q.moved) return undefined
  // The models of a session are the ones that cost something, call by call.
  if (all(q, `SELECT 1 FROM session_day x WHERE ${q.within('x')} AND x.cost_usd < 0 LIMIT 1`).length) return undefined
  // Two logs of one session can begin in two folders, and only one of these is stored. They began in that one when they lie in one folder and all their calls ran there.
  if (all(q, `SELECT 1 FROM session_records r CROSS JOIN sessions s ON s.id = r.session_id WHERE r.record > 0 AND EXISTS (SELECT 1 FROM session_day x WHERE x.session_id = r.session_id AND ${q.within('x')})
      AND (EXISTS (SELECT 1 FROM session_records o WHERE o.session_id = r.session_id AND o.own_key IS NOT r.own_key)
        OR EXISTS (SELECT 1 FROM calls c WHERE c.session_id = r.session_id AND c.cwd IS NOT s.working_directory)) LIMIT 1`).length) return undefined
  // The first and the last call are shown by the tool's own time text, and the store sums only its milliseconds. Calls of one moment all have to say the same.
  const texts = new Map<string, string>()
  for (const { session, ts, text, other } of all<{ session: number; ts: number; text: string; other: string }>(q, `WITH ends AS MATERIALIZED (SELECT x.session_id, min(x.first_ts) first, max(x.last_ts) last FROM session_day x WHERE ${q.within('x')}
      GROUP BY x.session_id, x.record, x.project_id, x.git_branch)
    SELECT e.session_id session, e.ts, max(coalesce(c.ts_text, '')) text, min(coalesce(c.ts_text, '')) other FROM (SELECT session_id, first ts FROM ends UNION SELECT session_id, last FROM ends) e
      CROSS JOIN calls c ON c.session_id = e.session_id AND c.ts = e.ts AND c.counted = 1 GROUP BY 1, 2 HAVING text <> ''`)) {
    if (text !== other) return undefined
    texts.set(`${session} ${ts}`, text)
  }
  const timeOf = (session: number, ts: number) => texts.get(`${session} ${ts}`) ?? new Date(ts).toISOString()
  const range = readRange(q)
  const origins = range && readBranchOrigins(db)
  if (!range || !origins) return undefined

  const claude = [...q.tools].find(([, name]) => name === 'claude')?.[0]
  const facts = new Map(all<{ id: number; folder: string | null; sidechain: number }>(q, `SELECT s.id, s.working_directory folder, s.is_sidechain sidechain FROM sessions s
    WHERE s.id IN (SELECT x.session_id FROM session_day x WHERE ${q.within('x')})`).map(row => [row.id, row]))
  // What a log of Claude did before it named a branch is of an unknown one, also when it named that branch outside of the range.
  const named = new Set(all<{ log: string }>(q, `SELECT DISTINCT x.session_id || ' ' || x.record log FROM session_day x WHERE ${q.within('x')} AND x.provider_id = $claude AND x.git_branch = ''
    AND EXISTS (SELECT 1 FROM turns t WHERE t.session_id = x.session_id AND t.record = x.record AND t.git_branch <> '')`, { $claude: claude ?? -1 }).map(row => row.log))
  const work = new Map<string, Map<string, Call[]>>()
  for (const row of each(q.db.prepare(`SELECT x.session_id, x.record, x.project_id, x.provider_id, x.git_branch branch, x.model_id, sum(x.calls) calls, sum(x.cost_usd) cost, sum(x.input_tokens) input,
      sum(x.output_tokens) output, sum(x.reasoning_tokens) reasoning, sum(x.cache_read_tokens) cacheRead, sum(x.cache_write_tokens) cacheWrite, min(x.first_ts) first, max(x.last_ts) last
    FROM session_day x WHERE ${q.within('x')} GROUP BY 1, 2, 3, 4, 5, 6 ORDER BY 1, 2, 3, 5`), q.args) as Iterable<unknown> as Iterable<Sums>) {
    const slice = `${row.session_id} ${row.record} ${row.project_id}`
    const branches = work.get(slice) ?? new Map<string, Call[]>()
    work.set(slice, branches)
    // Only a log of Claude says at every prompt which branch it is on. Of another tool the prompts without one follow the branch before them.
    if (row.branch && branches.has('') && row.provider_id !== claude) return undefined
    const call = { provider: q.tools.get(row.provider_id)!, model: q.models.get(row.model_id)! }
    branches.set(row.branch, branches.get(row.branch) ?? [])
    branches.get(row.branch)!.push(
      { ...call, costUSD: row.cost, timestamp: timeOf(row.session_id, row.first), ...(row.calls ? { requestCount: row.calls } : { supplementaryAccounting: true }),
        usage: { inputTokens: row.input, outputTokens: row.output, reasoningTokens: row.reasoning, cacheReadInputTokens: row.cacheRead, cacheCreationInputTokens: row.cacheWrite } },
      ...(row.last > row.first ? [{ ...call, costUSD: 0, timestamp: timeOf(row.session_id, row.last), supplementaryAccounting: true, usage: nothing }] : []),
    )
  }
  // The models of a session stand most expensive first, and of one sum as they were met.
  for (const branches of work.values()) {
    for (const calls of branches.values()) {
      const costs = calls.map(call => call.costUSD).filter(cost => cost > 0).sort((a, b) => a - b)
      if (costs.some((cost, i) => i > 0 && close(costs[i - 1]!, cost))) return undefined
    }
  }

  const projects = new Map([...range.folders.values()].map(({ id, name, path }) => [id, { project: name, projectPath: path, sessions: [] as unknown[] }]))
  for (const slice of range.slices) {
    const { folder, sidechain } = facts.get(slice.session_id)!
    if (sidechain && slice.provider_id !== claude) return undefined
    projects.get(slice.folder)!.sessions.push({
      sessionId: slice.native_id, project: slice.name, ...(slice.title ? { title: slice.title } : {}), ...(folder ? { workingDirectory: folder } : {}),
      ...(sidechain ? { isSidechain: true } : {}), ...(named.has(`${slice.session_id} ${slice.record}`) ? { everHadBranch: true } : {}),
      turns: [...work.get(`${slice.session_id} ${slice.record} ${slice.project_id}`)!].map(([gitBranch, assistantCalls]) => ({ ...(gitBranch ? { gitBranch } : {}), assistantCalls })),
    })
  }
  let known = true
  const report = buildBranchSpendReport([...projects.values()] as unknown as ProjectSummary[], request.range, id => {
    // A folder that these days know only by a name has no origin, except of a folder of that name beside the program.
    known &&= origins.has(id) || !/[\\/]/.test(id) && !existsSync(id)
    return origins.get(id) ?? null
  })
  const foldersOf = foldersById(range)
  const placed = placeRows(q, range, report.projects, row => row.totalCost, row => foldersOf(row.id), true)
  if (!placed) return undefined
  report.projects = placed
  // Sums this close can stand in either order.
  const unclear = <T>(rows: T[], cost: (row: T) => number, calls: (row: T) => number) => rows.some((row, i) => i > 0 && close(cost(rows[i - 1]!), cost(row)) && calls(rows[i - 1]!) + calls(row) > 2)
  const level = report.projects.some(({ branches }) => unclear(branches, row => row.cost, row => row.calls) || branches.some(({ sessionRows, worktrees }) =>
      unclear(sessionRows, row => row.cost, row => row.calls) || unclear(worktrees, row => row.cost, () => 2)))
  return known && !level ? report : undefined
}
