import { mkdirSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { buildArchive } from '../src/archive/build.js'
import { getDateRange } from '../src/cli-date.js'
import { loadPricing } from '../src/models.js'
import { withArchiveRead } from '../src/parser.js'
import { buildMenubarPayloadForRange } from '../src/usage-aggregator.js'
import { archiveFixture, jsonl, prompt, reply } from './fixtures/archive.js'
import { configShape, payloadPair } from './helpers/menubar-equality.js'

const file = archiveFixture()
const options = { optimize: false, timeline: false, pullRequests: false }

function at(daysAgo: number, hour: number, minute = 0) {
  const date = new Date()
  date.setDate(date.getDate() - daysAgo)
  date.setHours(hour, minute, 0, 0)
  return date.toISOString()
}

function rounded(value: unknown): unknown {
  if (typeof value === 'number') return Number.isInteger(value) ? value : Number(value.toPrecision(12))
  if (Array.isArray(value)) return value.map(rounded)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'generated' && key !== 'liveSessions')
      .map(([key, inner]) => [key, rounded(inner)]))
  }
  return value
}

type Options = Parameters<typeof buildMenubarPayloadForRange>[1]
async function payloads(info: ReturnType<typeof getDateRange>, extra: Options) {
  await loadPricing()
  expect((await buildArchive()).complete).toBe(true)
  const opts = { ...options, ...extra }
  const expected = await buildMenubarPayloadForRange(info, opts)
  const actual = await withArchiveRead(() => buildMenubarPayloadForRange(info, opts), true)
  if ('reason' in actual) throw new Error(actual.reason)
  return { expected: rounded(expected), actual: rounded(actual.value) }
}

const line = (entry: Record<string, unknown>, cwd: string) => ({ ...entry, cwd })
const said = (uuid: string, text: string, time: string, cwd: string) =>
  line({ ...prompt(uuid, time), message: { role: 'user', content: text } }, cwd)

it('places provider-all project rows by the folders the period holds', async () => {
  const app = join(process.env.HOME!, 'work', 'app')
  const other = join(process.env.HOME!, 'work', 'other')
  for (const dir of [join(app, 'sub'), join(other, '.git')]) mkdirSync(dir, { recursive: true })
  writeFileSync(file(), jsonl(
    said('a', 'first here', at(12, 10), other), line(reply('a1', 8, at(12, 10, 1)), other),
    said('b', 'into app', at(5, 10), app), line(reply('b1', 9, at(5, 10, 1)), app),
    said('c', 'into sub', at(0, 0, 10), join(app, 'sub')), line(reply('c1', 10, at(0, 0, 11)), join(app, 'sub')),
  ))
  const { expected, actual } = await payloads(getDateRange('week'), { provider: 'all' })
  expect(actual).toEqual(expected)
})

it('sums the edit turns of a model two providers report', async () => {
  const app = join(process.env.HOME!, 'work', 'app')
  mkdirSync(app, { recursive: true })
  const edit = (id: string) => ({ type: 'tool_use', name: 'Edit', id, input: { file_path: join(app, 'one.ts'), old_string: 'a', new_string: 'b' } })
  const turns = (tag: string, daysAgo: number, output: number) => [
    said(tag + 'a', 'change it', at(daysAgo, 10), app), line(reply(tag + 'a1', output, at(daysAgo, 10, 1), [edit(tag + 'e1')]), app),
    said(tag + 'b', 'and this', at(daysAgo, 11), app), line(reply(tag + 'b1', output, at(daysAgo, 11, 1), [edit(tag + 'e2')]), app),
  ]
  writeFileSync(file(), jsonl(...turns('c', 2, 10)))
  const fork = join(process.env.HOME!, '.openclaude', 'projects', 'sample', 'fork.jsonl')
  mkdirSync(dirname(fork), { recursive: true })
  writeFileSync(fork, jsonl(...turns('o', 3, 400)))
  const { expected, actual } = await payloads(getDateRange('week'), { provider: 'all' })
  expect((expected as { current: { modelEfficiency: unknown[] } }).current.modelEfficiency).toHaveLength(1)
  expect(actual).toEqual(expected)
})

function configSessions() {
  const app = join(process.env.HOME!, 'work', 'app')
  mkdirSync(app, { recursive: true })
  writeFileSync(file(), jsonl(
    said('a', 'start', at(3, 10), app), line(reply('a1', 10, at(3, 10, 1)), app),
    said('b', 'go on', at(2, 10), app), line(reply('b1', 30, at(2, 10, 1)), app),
  ))
  writeFileSync(file('second'), jsonl(said('c', 'more', at(1, 10), app), line(reply('c1', 20, at(1, 10, 1)), app)))
  const second = join(process.env.HOME!, 'logs2')
  const lab = join(second, 'projects', 'lab')
  mkdirSync(lab, { recursive: true })
  writeFileSync(join(lab, 'lab.jsonl'), jsonl(said('d', 'elsewhere', at(2, 12), app), line(reply('d1', 50, at(2, 12, 1)), app)))
  vi.stubEnv('CLAUDE_CONFIG_DIRS', [process.env.CLAUDE_CONFIG_DIR!, second].join(delimiter))
}

it('totals providers of a Claude config from sessions summed by day facts', async () => {
  configSessions()
  await loadPricing()
  expect((await buildArchive()).complete).toBe(true)
  const { expected, actual } = await payloadPair(configShape(process.env.CLAUDE_CONFIG_DIR!), 'week')
  const providers = (payload: unknown) => {
    const { providers, providerDetails } = (payload as { current: { providers: unknown; providerDetails: unknown } }).current
    return { providers, providerDetails }
  }
  expect(providers(expected).providers).toEqual({ claude: expect.any(Number) })
  expect(providers(actual)).toEqual(providers(expected))
})

it('answers a stale Claude config id like the session path', async () => {
  configSessions()
  await loadPricing()
  expect((await buildArchive()).complete).toBe(true)
  const { expected, actual } = await payloadPair(['--provider', 'all', '--claude-config-source', 'claude-config:0000000000000000', '--no-optimize', '--no-timeline'], 'week')
  expect(actual).toEqual(expected)
})
