import { mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { buildArchive } from '../src/archive/build.js'
import { archivePath } from '../src/archive/database.js'
import { loadPricing } from '../src/models.js'
import { archiveFixture, at, codexRollout, jsonl, prompt, reply } from './fixtures/archive.js'
import { payloadPair, shapes } from './helpers/menubar-equality.js'

const file = archiveFixture()
const launch = 'Review pull request seven against the payments contract and list every breaking change in the public API surface.'

function said(session: string, uuid: string, text: string, time: string, cwd: string) {
  return { ...prompt(uuid, time), sessionId: session, cwd, message: { role: 'user', content: text } }
}
function answered(session: string, id: string, time: string, cwd: string, content: unknown[] = []) {
  return { ...reply(id, 20, time, content), sessionId: session, cwd }
}
const bash = (id: string, command: string) => ({ type: 'tool_use', name: 'Bash', id, input: { command } })

async function equalAll(settled: string[] = []) {
  // Sources untouched today keep their decoded turns between reads.
  for (const path of settled) utimesSync(path, new Date(at(1, 20)), new Date(at(1, 20)))
  expect((await buildArchive()).complete).toBe(true)
  for (const period of ['week', 'month', 'week', 'month'] as const) {
    const { expected, actual } = await payloadPair(shapes.all, period)
    expect(actual, period).toEqual(expected)
    expect((expected as { current: { pullRequests?: unknown } }).current.pullRequests, period).toBeTruthy()
  }
}

it('decodes every session PR attribution reads, so a turnless read links none and pays every PR like the session path', async () => {
  await loadPricing()
  const home = process.env.HOME!
  const repo = join(home, 'work', 'repo')
  const other = join(home, 'work', 'other')
  for (const dir of [join(repo, '.git'), join(other, '.git')]) mkdirSync(dir, { recursive: true })
  const lead = file('lead')
  writeFileSync(lead, jsonl(
    said('lead', 'a', 'open the pull request', at(2, 9), repo), answered('lead', 'a1', at(2, 9, 1), repo),
    { type: 'pr-link', sessionId: 'lead', prUrl: 'https://github.com/example/demo/pull/7', timestamp: at(2, 9, 2) },
    said('lead', 'b', 'hand the review to codex', at(2, 10), repo),
    answered('lead', 'b1', at(2, 10, 1), repo, [bash('t1', `codex exec "${launch}"`)]),
  ))
  // Launched by the PR turn above, matched by its prompt.
  codexRollout('review', at(2, 10, 5), other, launch)
  // Same folder within six hours, no link of its own.
  writeFileSync(file('nearby'), jsonl(said('nearby', 'n', 'tidy the docs', at(2, 14), repo), answered('nearby', 'n1', at(2, 14, 1), repo)))
  // A child agent of the linked session.
  const kid = join(dirname(lead), 'lead', 'subagents', 'agent-kid.jsonl')
  mkdirSync(dirname(kid), { recursive: true })
  writeFileSync(kid, jsonl(
    { ...said('lead', 'k', 'check the tests', at(2, 11), repo), isSidechain: true, agentId: 'kid' },
    { ...answered('lead', 'k1', at(2, 11, 1), repo), isSidechain: true, agentId: 'kid' },
  ))
  // A merge in an unlinked session elsewhere, days later.
  writeFileSync(file('merger'), jsonl(
    said('merger', 'm', 'merge it', at(0, 1), other), answered('merger', 'm1', at(0, 1, 1), other, [bash('t2', 'gh pr merge 7 --squash')]),
  ))
  writeFileSync(file('unrelated'), jsonl(said('unrelated', 'u', 'something else', at(5, 9), other), answered('unrelated', 'u1', at(5, 9, 1), other)))
  await equalAll([lead, file('nearby'), kid, file('unrelated')])
})

it('decodes both copies of a session id when one is in the PR set', async () => {
  await loadPricing()
  const home = process.env.HOME!
  const repo = join(home, 'work', 'repo')
  mkdirSync(join(repo, '.git'), { recursive: true })
  writeFileSync(file('twin'), jsonl(
    said('twin', 'a', 'start', at(3, 9), repo), answered('twin', 'a1', at(3, 9, 1), repo),
    { type: 'pr-link', sessionId: 'twin', prUrl: 'https://github.com/example/demo/pull/8', timestamp: at(3, 9, 2) },
  ))
  const copy = join(process.env.CLAUDE_CONFIG_DIR!, 'projects', 'copy', 'twin.jsonl')
  mkdirSync(dirname(copy), { recursive: true })
  writeFileSync(copy, jsonl(said('twin', 'c', 'other half', at(1, 9), repo), answered('twin', 'c1', at(1, 9, 1), repo)))
  await equalAll()
})

it('sums a moved session again when its folders regroup into the same first run and run count', async () => {
  await loadPricing()
  const repo = join(process.env.HOME!, 'work', 'repo')
  const [b, c] = [join(repo, 'b'), join(repo, 'c')]
  for (const dir of [join(repo, '.git'), join(b, '.git'), c]) mkdirSync(dir, { recursive: true })
  const moved = file('moved')
  writeFileSync(moved, jsonl(
    said('moved', 'a', 'start here', at(3, 9), repo), answered('moved', 'a1', at(3, 9, 1), repo),
    said('moved', 'b', 'now in b', at(3, 10), b), answered('moved', 'b1', at(3, 10, 1), b),
    said('moved', 'c', 'now in c', at(3, 11), c), { ...answered('moved', 'c1', at(3, 11, 1), c), message: { ...reply('c1', 90, at(3, 11, 1)).message } },
  ))
  utimesSync(moved, new Date(at(1, 20)), new Date(at(1, 20)))
  expect((await buildArchive()).complete).toBe(true)
  const week = async () => {
    const { expected, actual } = await payloadPair(shapes.claude, 'week')
    expect(actual).toEqual(expected)
  }
  await week()
  // b joins the repo and c becomes its own checkout: the repo's runs are again two, starting at the same run.
  rmSync(join(b, '.git'), { recursive: true })
  mkdirSync(join(c, '.git'))
  await week()
})

/// The decoded-source count of the last turnless read.
async function decodedIn(period: 'week' | 'month') {
  const lines: string[] = []
  const write = process.stderr.write.bind(process.stderr)
  const spy = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown, ...rest: unknown[]) => {
    if (typeof chunk === 'string' && chunk.includes('archive decode')) lines.push(chunk)
    return write(chunk as string, ...(rest as []))
  }) as typeof process.stderr.write)
  process.env['CODEBURN_VERBOSE'] = '1'
  try {
    const { expected, actual } = await payloadPair(shapes.all, period)
    expect(actual, period).toEqual(expected)
  } finally {
    delete process.env['CODEBURN_VERBOSE']
    spy.mockRestore()
  }
  return Number(/decoded=(\d+)/.exec(lines.at(-1) ?? '')?.[1])
}

it('decodes only the sessions folder correlation can link: no chain through a linked neighbour, none in a folder with two PRs', async () => {
  await loadPricing()
  const home = process.env.HOME!
  const [x, y] = [join(home, 'work', 'x'), join(home, 'work', 'y')]
  for (const dir of [join(x, '.git'), join(y, '.git')]) mkdirSync(dir, { recursive: true })
  const link = (session: string, n: number, time: string) => ({ type: 'pr-link', sessionId: session, prUrl: `https://github.com/example/demo/pull/${n}`, timestamp: time })
  writeFileSync(file('lead'), jsonl(said('lead', 'a', 'open it', at(2, 9), x), answered('lead', 'a1', at(2, 9, 1), x), link('lead', 7, at(2, 9, 2))))
  // Within six hours of the linked session: correlation links it.
  writeFileSync(file('near'), jsonl(said('near', 'n', 'docs', at(2, 14), x), answered('near', 'n1', at(2, 14, 1), x)))
  // Within six hours of `near` only: correlation never chains, so it stays unlinked.
  writeFileSync(file('far'), jsonl(said('far', 'f', 'later', at(2, 18), x), answered('far', 'f1', at(2, 18, 1), x)))
  // A folder with two PRs links nobody by folder.
  writeFileSync(file('eight'), jsonl(said('eight', 'e', 'pr eight', at(3, 9), y), answered('eight', 'e1', at(3, 9, 1), y), link('eight', 8, at(3, 9, 2))))
  writeFileSync(file('nine'), jsonl(said('nine', 'i', 'pr nine', at(3, 10), y), answered('nine', 'i1', at(3, 10, 1), y), link('nine', 9, at(3, 10, 2))))
  writeFileSync(file('between'), jsonl(said('between', 'b', 'tidy', at(3, 12), y), answered('between', 'b1', at(3, 12, 1), y)))
  expect((await buildArchive()).complete).toBe(true)
  // lead, near, eight, nine.
  expect(await decodedIn('week')).toBe(4)
})

it('links a session folder-near a PR turn that crosses midnight like the session path', async () => {
  await loadPricing()
  const repo = join(process.env.HOME!, 'work', 'late')
  mkdirSync(join(repo, '.git'), { recursive: true })
  writeFileSync(file('late'), jsonl(
    said('late', 'a', 'ship it', at(2, 23, 58), repo),
    { type: 'pr-link', sessionId: 'late', prUrl: 'https://github.com/example/demo/pull/12', timestamp: at(2, 23, 59) },
    answered('late', 'a1', at(1, 0, 2), repo),
  ))
  writeFileSync(file('morning'), jsonl(said('morning', 'm', 'follow up', at(1, 4), repo), answered('morning', 'm1', at(1, 4, 1), repo)))
  await equalAll()
})

it('folds the in-range child of a PR-linked parent whose own turns are all out of range', async () => {
  await loadPricing()
  const repo = join(process.env.HOME!, 'work', 'anchor')
  mkdirSync(join(repo, '.git'), { recursive: true })
  const lead = file('anchor')
  writeFileSync(lead, jsonl(
    said('anchor', 'a', 'review in a sub agent', at(10, 9), repo),
    { type: 'pr-link', sessionId: 'anchor', prUrl: 'https://github.com/example/demo/pull/11', timestamp: at(10, 9, 1) },
    answered('anchor', 'a1', at(10, 9, 2), repo, [{ type: 'tool_use', name: 'Agent', id: 'toolu_s1', input: { prompt: 'check' } }]),
    { ...prompt('r', at(10, 9, 3)), sessionId: 'anchor', cwd: repo, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_s1', content: 'started' }] }, toolUseResult: { status: 'async_launched', agentId: 'late' } },
  ))
  const kid = join(dirname(lead), 'anchor', 'subagents', 'agent-late.jsonl')
  mkdirSync(dirname(kid), { recursive: true })
  writeFileSync(kid, jsonl(
    { ...said('anchor', 'k', 'check', at(1, 9), repo), isSidechain: true, agentId: 'late' },
    { ...answered('anchor', 'k1', at(1, 9, 1), repo), isSidechain: true, agentId: 'late' },
  ))
  expect((await buildArchive()).complete).toBe(true)
  const { expected, actual } = await payloadPair(shapes.all, 'week')
  const prs = (expected as { current: { pullRequests?: { subagentSessions?: number; rows: Array<{ models: string[] }> } } }).current.pullRequests
  expect(prs?.subagentSessions).toBe(1)
  expect(prs?.rows[0]?.models.length).toBeGreaterThan(0)
  expect(actual).toEqual(expected)
})

function linkedWithChild() {
  const home = process.env.HOME!
  const [repo, other] = [join(home, 'work', 'repo'), join(home, 'work', 'other')]
  for (const dir of [join(repo, '.git'), join(other, '.git')]) mkdirSync(dir, { recursive: true })
  const lead = file('lead')
  writeFileSync(lead, jsonl(
    said('lead', 'a', 'open the pull request', at(2, 9), repo), answered('lead', 'a1', at(2, 9, 1), repo),
    { type: 'pr-link', sessionId: 'lead', prUrl: 'https://github.com/example/demo/pull/7', timestamp: at(2, 9, 2) },
    answered('lead', 'a2', at(2, 9, 3), repo, [{ type: 'tool_use', name: 'Agent', id: 'toolu_k', input: { prompt: 'check' } }]),
  ))
  const kid = join(dirname(lead), 'lead', 'subagents', 'agent-kid.jsonl')
  mkdirSync(dirname(kid), { recursive: true })
  writeFileSync(kid, jsonl(
    { ...said('lead', 'k', 'check the tests', at(2, 11), repo), isSidechain: true, agentId: 'kid' },
    { ...answered('lead', 'k1', at(2, 11, 1), repo, [bash('t1', 'git commit -m x && git push origin fix/x'), bash('t2', 'gh pr view 7')]), isSidechain: true, agentId: 'kid' },
    { ...said('lead', 'l', 'push again', at(2, 11, 5), repo), isSidechain: true, agentId: 'kid' },
    { ...answered('lead', 'l1', at(2, 11, 6), repo, [bash('t3', 'git push')]), isSidechain: true, agentId: 'kid' },
  ))
  writeFileSync(file('merger'), jsonl(
    said('merger', 'm', 'merge it', at(1, 1), other), answered('merger', 'm1', at(1, 1, 1), other, [bash('t4', 'gh pr merge 7 --squash')]),
  ))
}

it('folds child agents and reads pushes and merges of unlinked sessions from stored run signals, decoding only the linked session', async () => {
  await loadPricing()
  linkedWithChild()
  expect((await buildArchive()).complete).toBe(true)
  expect(await decodedIn('week')).toBe(1)
  expect(await decodedIn('month')).toBe(1)
})

it('decodes children and command sources whose runs were stored without PR signals', async () => {
  await loadPricing()
  linkedWithChild()
  expect((await buildArchive()).complete).toBe(true)
  const db = new DatabaseSync(archivePath())
  const update = db.prepare('UPDATE status_sessions SET facts=$facts WHERE date=$date AND source_id=$source AND first_turn=$first')
  for (const row of db.prepare('SELECT date, source_id, first_turn, facts FROM status_sessions').all()) {
    const part = JSON.parse(String(row.facts))
    if (!Array.isArray(part)) continue
    for (const run of part) delete run.facts.run.signals
    update.run({ facts: JSON.stringify(part), date: row.date as string, source: row.source_id as number, first: row.first_turn as number })
  }
  db.close()
  expect(await decodedIn('week')).toBe(3)
})
