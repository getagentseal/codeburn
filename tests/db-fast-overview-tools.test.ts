// The Overview of a home with a sample of every tool, from the stored sums and from the logs.
import { copyFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { allProviderNames } from '../src/providers/index.js'
import { buildHome } from './db-provider-samples.js'
import { alike, claude, world, type Server } from './db-route-world.js'

const tools = allProviderNames().filter(name => name !== 'vercel-gateway')
// Three names of Grok Build. Each has usage here, and the day tables have no single row for the three, so those go to the logs.
const several = ['grok', 'cursor', 'cursor-agent']
let w: ReturnType<typeof world>
let mine: Server
let logs: Server

async function begin(settings?: (home: string) => unknown) {
  w = world()
  if (settings) w.config(settings(w.home))
  const env: Record<string, string> = {}
  for (const tool of tools) Object.assign(env, await buildHome(tool, w.home))
  // Antigravity's usage lies in the cache folder, and the old way has one of its own.
  mkdirSync(join(w.home, 'cache-of-the-old-way'))
  copyFileSync(join(w.home, 'cache', 'antigravity-statusline.jsonl'), join(w.home, 'cache-of-the-old-way', 'antigravity-statusline.jsonl'))
  w.refresh(env)
  w.note()
  mine = w.server(env)
  logs = w.logs(env)
}
afterEach(async () => {
  // Closed in good order, the old way first finishes what it has put off, and that takes longer than the test.
  for (const { pid } of [mine, logs]) process.kill(pid, 'SIGKILL')
  await w.end()
}, 30_000)

/** Sessions active in the same millisecond come in any order, also when the logs are asked twice. Nobody reads the shares of the cost in order. */
function settled(output: string) {
  const payload = JSON.parse(output)
  payload.liveSessions.sessions.sort((a: { id: string; lastActivityAt: string }, b: typeof a) => (a.lastActivityAt + a.id).localeCompare(b.lastActivityAt + b.id))
  if (payload.current.costBasis) payload.current.costBasis = Object.fromEntries(Object.entries(payload.current.costBasis).sort())
  return payload
}

const ranges = [['--period', 'lifetime'], ['--period', '30days'], ['--period', 'today'], ['--from', '2026-09-20', '--to', '2026-09-21']]
async function compare(asked: string[]) {
  for (const range of ranges) {
    for (const provider of asked) {
      const args = ['status', '--format', 'menubar-json', ...range, '--provider', provider, '--no-optimize', '--no-timeline', '--no-pull-requests']
      const [answer, old] = [await mine.ask(args), await logs.ask(args)]
      expect([answer.source, answer.reason], args.join(' ')).toEqual(several.includes(provider) ? ['logs', 'question'] : ['database', undefined])
      alike(settled(answer.output), settled(old.output), args.join(' '))
    }
  }
}

it('says of every tool what the logs say', async () => {
  await begin()
  await compare(['all', ...tools])
}, 240_000)

it('says what the logs say under settings that change prices, names and folders', async () => {
  await begin(home => {
    const second = join(home, 'work-claude')
    claude(home, 'other', [
      { id: 'o1', at: '2026-09-21T10:00:00.000Z', edit: true }, { id: 'o2', at: '2026-09-22T10:00:00.000Z', model: 'claude-opus-4-6', cwd: '/work/lib' }, { id: 'o3', at: '2026-09-22T10:05:00.000Z', model: 'own-model' },
    ], '/work/app')
    mkdirSync(join(second, 'projects', '-work-app'), { recursive: true })
    copyFileSync(join(home, '.claude', 'projects', '-work-app', 'other.jsonl'), join(second, 'projects', '-work-app', 'second.jsonl'))
    return {
      currency: { code: 'EUR' }, claudeConfigDirs: [join(home, '.claude'), second], claudeConfigLabels: { [second]: 'Work' },
      modelAliases: { 'own-model': 'claude-haiku-4-5' }, priceOverrides: { 'claude-opus-4-6': { input: 7, output: 30 } }, discounts: { 'claude-sonnet-4-5': 20 },
      localModelSavings: { 'qwen3-coder': 'gpt-4o' }, flatRateModels: ['gpt-5'], proxyPaths: ['/work/lib'], projectLinks: { '/work/lib': 'github.com/some/lib' },
      budget: { daily: 5, monthly: 100 }, plans: { claude: { id: 'claude-max', monthlyUsd: 200, resetDay: 15 } },
    }
  })
  await compare(['all', 'claude', 'codex', 'copilot'])
}, 120_000)
