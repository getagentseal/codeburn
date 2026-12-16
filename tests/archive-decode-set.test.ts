import { mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { expect, it } from 'vitest'
import { buildArchive } from '../src/archive/build.js'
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
