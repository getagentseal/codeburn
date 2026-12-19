import { mkdirSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { expect, it } from 'vitest'
import { buildArchive } from '../src/archive/build.js'
import { loadPricing } from '../src/models.js'
import { correlationCounts } from '../src/parser.js'
import { prAttributionsBuiltCount } from '../src/usage-aggregator.js'
import { archiveFixture, at, codexRollout, jsonl, prompt, reply } from './fixtures/archive.js'
import { payloadPair, shapes, type Period } from './helpers/menubar-equality.js'

const file = archiveFixture()
const pr = (n: number) => `https://github.com/example/demo/pull/${n}`

function said(session: string, uuid: string, text: string, time: string, cwd: string) {
  return { ...prompt(uuid, time), sessionId: session, cwd, message: { role: 'user', content: text } }
}
function answered(session: string, id: string, time: string, cwd: string, content: unknown[] = []) {
  return { ...reply(id, 20, time, content), sessionId: session, cwd }
}
const link = (session: string, n: number, time: string) => ({ type: 'pr-link', sessionId: session, prUrl: pr(n), timestamp: time })
const bash = (id: string, command: string) => ({ type: 'tool_use', name: 'Bash', id, input: { command } })
const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString()

/// Sources written before today, so the archive keeps them as settled slices.
function settle(...paths: string[]) {
  for (const path of paths) utimesSync(path, new Date(at(1, 20)), new Date(at(1, 20)))
}

function repo(name: string) {
  const path = join(process.env.HOME!, 'work', name)
  mkdirSync(join(path, '.git'), { recursive: true })
  return path
}

type Prs = { rows: Array<{ url: string; sessions: number; cost: number }> } | undefined
async function read(period: Period = 'week') {
  const { expected, actual } = await payloadPair(shapes.all, period)
  expect(actual, period).toEqual(expected)
  return (expected as { current: { pullRequests?: Prs } }).current.pullRequests
}

/// What the next read rebuilt: full correlations and attributions, and sessions matched alone.
async function counted(period: Period = 'week') {
  const [correlation, attribution] = [correlationCounts(), prAttributionsBuiltCount()]
  const prs = await read(period)
  const after = correlationCounts()
  return { prs, correlated: after.built - correlation.built, alone: after.matchedAlone - correlation.matchedAlone, attributed: prAttributionsBuiltCount() - attribution }
}

/// A PR-linked session with a child agent and a folder-near neighbour, all settled.
function settledPrWork() {
  const work = repo('repo')
  const lead = file('lead')
  writeFileSync(lead, jsonl(
    said('lead', 'a', 'open the pull request', at(2, 9), work), answered('lead', 'a1', at(2, 9, 1), work),
    link('lead', 7, at(2, 9, 2)),
    answered('lead', 'a2', at(2, 9, 3), work, [{ type: 'tool_use', name: 'Agent', id: 'toolu_k', input: { prompt: 'check' } }]),
  ))
  const kid = join(dirname(lead), 'lead', 'subagents', 'agent-kid.jsonl')
  mkdirSync(dirname(kid), { recursive: true })
  writeFileSync(kid, jsonl(
    { ...said('lead', 'k', 'check the tests', at(2, 11), work), isSidechain: true, agentId: 'kid' },
    { ...answered('lead', 'k1', at(2, 11, 1), work, [bash('t1', 'git push origin fix/x')]), isSidechain: true, agentId: 'kid' },
  ))
  writeFileSync(file('nearby'), jsonl(said('nearby', 'n', 'tidy the docs', at(2, 14), work), answered('nearby', 'n1', at(2, 14, 1), work)))
  settle(lead, kid, file('nearby'))
  return work
}

it('keeps both PR results over a today append they cannot read, matching only the new session alone', async () => {
  await loadPricing()
  settledPrWork()
  expect((await buildArchive()).complete).toBe(true)
  const first = await counted()
  expect(first.prs?.rows.map(row => [row.url, row.sessions])).toEqual([[pr(7), 2]])
  expect(await counted()).toMatchObject({ correlated: 0, attributed: 0, alone: 0 })

  const other = repo('other')
  writeFileSync(file('today'), jsonl(said('today', 't', 'something unrelated', minutesAgo(3), other), answered('today', 't1', minutesAgo(2), other)))
  expect((await buildArchive()).complete).toBe(true)
  expect(await counted()).toMatchObject({ correlated: 0, attributed: 0, alone: 1 })
})

it('recomputes when a PR link today re-attributes a settled session folder-near it across midnight', async () => {
  await loadPricing()
  const work = repo('late')
  writeFileSync(file('older'), jsonl(said('older', 'o', 'prepare the change', at(1, 23, 40), work), answered('older', 'o1', at(1, 23, 58), work)))
  settle(file('older'))
  expect((await buildArchive()).complete).toBe(true)
  expect((await counted()).prs).toBeUndefined()

  // Just after midnight, but never after now: in the first minutes of a day 00:20 has not happened yet.
  const midnight = Date.parse(at(0, 0))
  const start = Math.min(Date.parse(at(0, 0, 20)), midnight + (Date.now() - midnight) / 2)
  const step = Math.min(60_000, (Date.now() - start) / 4)
  const after = (n: number) => new Date(start + n * step).toISOString()
  writeFileSync(file('fresh'), jsonl(said('fresh', 'f', 'open it', after(0), work), answered('fresh', 'f1', after(1), work), link('fresh', 13, after(2))))
  expect((await buildArchive()).complete).toBe(true)
  const week = await counted()
  expect(week).toMatchObject({ correlated: 1, attributed: 1 })
  expect(week.prs?.rows.map(row => [row.url, row.sessions])).toEqual([[pr(13), 2]])
  await read('today')
})

it('recomputes when a PR opened today on a branch an older session pushed re-points that spend', async () => {
  await loadPricing()
  const work = repo('push')
  const lead = file('lead')
  writeFileSync(lead, jsonl(
    said('lead', 'a', 'start the fix', at(3, 9), work), answered('lead', 'a1', at(3, 9, 1), work), link('lead', 7, at(3, 9, 2)),
    said('lead', 'b', 'push the branch', at(3, 10), work), answered('lead', 'b1', at(3, 10, 1), work, [bash('p1', 'git push -u origin fix/y')]),
  ))
  settle(lead)
  expect((await buildArchive()).complete).toBe(true)
  expect((await counted()).prs?.rows.map(row => row.url)).toEqual([pr(7)])

  writeFileSync(file('opener'), jsonl(
    said('opener', 'o', 'open a PR for fix/y', minutesAgo(5), work),
    answered('opener', 'o1', minutesAgo(4), work, [bash('c1', 'gh pr create --head fix/y --title y')]),
    link('opener', 9, minutesAgo(4)),
  ))
  expect((await buildArchive()).complete).toBe(true)
  const after = await counted()
  expect(after).toMatchObject({ correlated: 1, attributed: 1 })
  expect(after.prs?.rows.map(row => row.url).sort()).toEqual([pr(7), pr(9)])
  expect(after.prs?.rows.find(row => row.url === pr(9))?.sessions).toBe(2)
})

it('recomputes when a session written today reuses the id of a settled PR-linked session', async () => {
  await loadPricing()
  const work = repo('twin')
  writeFileSync(file('twin'), jsonl(said('twin', 'a', 'start', at(3, 9), work), answered('twin', 'a1', at(3, 9, 1), work), link('twin', 8, at(3, 9, 2))))
  settle(file('twin'))
  expect((await buildArchive()).complete).toBe(true)
  await counted()
  const copy = join(process.env.CLAUDE_CONFIG_DIR!, 'projects', 'copy', 'twin.jsonl')
  mkdirSync(dirname(copy), { recursive: true })
  writeFileSync(copy, jsonl(said('twin', 'c', 'other half', minutesAgo(3), repo('elsewhere')), answered('twin', 'c1', minutesAgo(2), repo('elsewhere'))))
  expect((await buildArchive()).complete).toBe(true)
  expect(await counted()).toMatchObject({ correlated: 1, attributed: 1 })
})

it('recomputes while an anchor parent\'s child is still being written, and keeps both once it settles', async () => {
  await loadPricing()
  const work = repo('anchor')
  const lead = file('anchor')
  writeFileSync(lead, jsonl(
    said('anchor', 'a', 'review in a sub agent', at(10, 9), work), link('anchor', 11, at(10, 9, 1)),
    answered('anchor', 'a1', at(10, 9, 2), work, [{ type: 'tool_use', name: 'Agent', id: 'toolu_s1', input: { prompt: 'check' } }]),
    { ...prompt('r', at(10, 9, 3)), sessionId: 'anchor', cwd: work, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_s1', content: 'started' }] }, toolUseResult: { status: 'async_launched', agentId: 'late' } },
  ))
  settle(lead)
  const kid = join(dirname(lead), 'anchor', 'subagents', 'agent-late.jsonl')
  mkdirSync(dirname(kid), { recursive: true })
  writeFileSync(kid, jsonl(
    { ...said('anchor', 'k', 'check', at(1, 9), work), isSidechain: true, agentId: 'late' },
    { ...answered('anchor', 'k1', at(1, 9, 1), work), isSidechain: true, agentId: 'late' },
  ))
  expect((await buildArchive()).complete).toBe(true)
  for (const period of ['week', 'month'] as const) {
    const hot = await counted(period)
    expect(hot).toMatchObject({ correlated: 1, attributed: 1 })
    expect(hot.prs?.rows.map(row => row.url)).toEqual([pr(11)])
  }
  settle(kid)
  // Costlier than the child, so no two activities tie on cost.
  writeFileSync(file('noise'), jsonl(said('noise', 'z', 'unrelated', minutesAgo(1), repo('noise')), { ...reply('z1', 90, minutesAgo(1)), sessionId: 'noise', cwd: repo('noise') }))
  expect((await buildArchive()).complete).toBe(true)
  await counted('week')
  expect(await counted('week')).toMatchObject({ correlated: 0, attributed: 0, alone: 1 })
})

it('matches a tool session written after its PR turn settled against the kept launches, and recomputes when it anchors a folder', async () => {
  await loadPricing()
  const work = repo('launch')
  const review = join(process.env.HOME!, 'work', 'review')
  const launch = 'Review pull requests seven and eight against the payments contract and list every breaking change in the public API.'
  const lead = file('lead')
  writeFileSync(lead, jsonl(
    said('lead', 'a', 'open both pull requests', at(1, 10), work), answered('lead', 'a1', at(1, 10, 1), work),
    link('lead', 7, at(1, 10, 2)), link('lead', 8, at(1, 10, 2)),
    said('lead', 'b', 'hand the review to codex', at(1, 10, 10), work),
    answered('lead', 'b1', at(1, 10, 11), work, [bash('t1', `codex exec "${launch}"`)]),
  ))
  settle(lead)
  expect((await buildArchive()).complete).toBe(true)
  await counted()
  // Two PRs: linked by its prompt, but no folder anchor, so the kept correlation holds.
  codexRollout('two', at(1, 10, 12), review, launch)
  const two = await counted()
  expect(two).toMatchObject({ correlated: 0, alone: 1 })
  expect(two.prs?.rows.find(row => row.url === pr(7))?.sessions).toBe(2)
  // One PR: the review becomes a folder anchor, so correlation runs again.
  const single = 'Review pull request nine against the payments contract and list every breaking change in the public API surface now.'
  const solo = file('solo')
  writeFileSync(solo, jsonl(
    said('solo', 'sa', 'open the pull request', at(1, 14), work), answered('solo', 'sa1', at(1, 14, 1), work), link('solo', 9, at(1, 14, 2)),
    said('solo', 'sb', 'hand the review to codex', at(1, 14, 10), work),
    answered('solo', 'sb1', at(1, 14, 11), work, [bash('t2', `codex exec "${single}"`)]),
  ))
  settle(solo)
  expect((await buildArchive()).complete).toBe(true)
  await counted()
  codexRollout('one', at(1, 14, 12), review, single)
  expect(await counted()).toMatchObject({ correlated: 1, alone: 0 })
})
