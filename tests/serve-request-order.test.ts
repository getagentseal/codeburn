import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execFile, spawn, type ChildProcess } from 'child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { promisify } from 'util'
import { noonTz } from './fixtures/clock.js'

const CLI = join(__dirname, '..', 'src', 'cli.ts')
const R = 'https://github.com/o/r/pull/'

let home = ''
let env: NodeJS.ProcessEnv = {}

// A parent session on PR 7 spawns sub-agents whose descriptions name other PRs;
// each such run belongs to the PR its description names, which only the
// sub-agent's side file says.
async function writeHistory(): Promise<void> {
  const parent = '11111111-1111-4111-8111-111111111111'
  const cwd = '/tmp/order-proj'
  const dir = join(home, '.claude', 'projects', 'order-proj')
  const sub = join(dir, parent, 'subagents')
  await mkdir(sub, { recursive: true })
  const base = Date.now() - 2 * 3600_000
  const at = (s: number): string => new Date(base + s * 1000).toISOString()
  const line = (o: Record<string, unknown>): string => JSON.stringify({ sessionId: parent, cwd, gitBranch: 'feat', ...o })
  const lines = [
    line({ type: 'user', timestamp: at(0), message: { role: 'user', content: 'ship it' } }),
    line({ type: 'pr-link', timestamp: at(1), prUrl: `${R}7` }),
    line({ type: 'assistant', timestamp: at(2), message: { id: 'p0', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 2000, output_tokens: 300 } } }),
  ]
  const agents = [['Review PR #9', 'gh pr diff 9'], ['Fix review comments on PR #7', 'git push origin feat'], ['Check PR #12 tests', 'gh pr checks 12']]
  for (const [i, [description, command]] of agents.entries()) {
    const agent = `a00000000000000${i}`
    const spawnId = `toolu_spawn_${i}`
    const t = 10 + i * 60
    lines.push(
      line({ type: 'assistant', timestamp: at(t), message: { id: `s${i}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'tool_use', id: spawnId, name: 'Agent', input: {} }], usage: { input_tokens: 10, output_tokens: 5 } } }),
      line({ type: 'user', timestamp: at(t + 50), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: spawnId, content: 'done' }] }, toolUseResult: { status: 'completed', agentId: agent, content: 'done' } }),
    )
    await writeFile(join(sub, `agent-${agent}.jsonl`), [
      line({ type: 'user', isSidechain: true, agentId: agent, timestamp: at(t + 2), message: { role: 'user', content: description } }),
      line({ type: 'assistant', isSidechain: true, agentId: agent, timestamp: at(t + 5), message: { id: `c${i}`, type: 'message', role: 'assistant', model: 'claude-opus-4-8', content: [{ type: 'tool_use', id: `b${i}`, name: 'Bash', input: { command } }], usage: { input_tokens: 3000, output_tokens: 400 } } }),
    ].join('\n') + '\n')
    await writeFile(join(sub, `agent-${agent}.meta.json`), JSON.stringify({ agentType: 'general-purpose', description }))
  }
  await writeFile(join(dir, `${parent}.jsonl`), lines.join('\n') + '\n')
}

const STATUS = ['status', '--format', 'menubar-json']
const REQUESTS: Record<string, string[]> = {
  lean: [...STATUS, '--period', 'today', '--no-timeline', '--no-optimize', '--no-pull-requests'],
  full: [...STATUS, '--period', 'today', '--no-timeline', '--no-optimize'],
  timeline: [...STATUS, '--period', 'today', '--no-optimize'],
  optimize: [...STATUS, '--period', 'today', '--no-timeline'],
  menubar: [...STATUS, '--provider', 'all', '--period', 'today', '--no-optimize'],
  claude: [...STATUS, '--provider', 'claude', '--period', 'today', '--no-optimize'],
  week: [...STATUS, '--period', 'week', '--no-timeline', '--no-optimize'],
  sessions: ['sessions', '--format', 'json', '--period', 'today'],
}

// Clock fields, and the empty timeline buckets that grow with the clock.
function comparable(output: string): unknown {
  return JSON.parse(output, (key, value) => {
    if (key === 'generated' || key === 'liveSessions') return undefined
    if (key === 'points' && Array.isArray(value)) return value.filter((p: { cost?: number; tokens?: number }) => p.cost || p.tokens)
    return value
  })
}

async function alone(args: string[]): Promise<unknown> {
  const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', CLI, ...args], { env, maxBuffer: 64 * 1024 * 1024 })
  return comparable(stdout)
}

function startServe(): { ask: (args: string[]) => Promise<string>; stop: () => void } {
  const child: ChildProcess = spawn(process.execPath, ['--import', 'tsx', CLI, 'serve', '--stdio'], { stdio: ['pipe', 'pipe', 'ignore'], env })
  const waiters = new Map<number, (msg: Record<string, unknown>) => void>()
  let buffer = ''
  let next = 0
  child.stdout!.setEncoding('utf8')
  child.stdout!.on('data', (chunk: string) => {
    buffer += chunk
    let idx: number
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim()
      buffer = buffer.slice(idx + 1)
      let msg: Record<string, unknown>
      try { msg = JSON.parse(line) } catch { continue }
      if (!('ok' in msg)) continue
      waiters.get(msg['id'] as number)?.(msg)
    }
  })
  const ask = (args: string[]): Promise<string> => new Promise((resolve, reject) => {
    const id = next++
    waiters.set(id, msg => msg['ok'] ? resolve(msg['output'] as string) : reject(new Error(String(msg['error']))))
    child.stdin!.write(JSON.stringify({ id, args }) + '\n')
  })
  return { ask, stop: () => child.kill('SIGKILL') }
}

describe('a served answer does not depend on the requests before it', () => {
  const expected: Record<string, unknown> = {}

  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), 'codeburn-serve-order-'))
    env = {
      ...process.env,
      HOME: home, USERPROFILE: home, TZ: noonTz(),
      CLAUDE_CONFIG_DIR: join(home, '.claude'),
      CODEBURN_CACHE_DIR: join(home, '.cache', 'codeburn'),
      CODEBURN_PRICING_SNAPSHOT_ONLY: '1', CODEBURN_CURSOR_SYNC: '0', CODEBURN_FX_NO_FETCH: '1',
    }
    await mkdir(join(home, '.config', 'codeburn'), { recursive: true })
    await writeFile(join(home, '.config', 'codeburn', 'config.json'), JSON.stringify({ currency: { code: 'USD' } }))
    await writeHistory()
    for (const [name, args] of Object.entries(REQUESTS)) expected[name] = await alone(args)
  }, 180_000)

  afterAll(async () => {
    if (home) await rm(home, { recursive: true, force: true })
  })

  it('lists the same pull requests for today after the lean overview as when asked alone', async () => {
    const rows = (v: unknown): string[] => ((v as { current: { pullRequests?: { rows: Array<{ label: string }> } } }).current.pullRequests?.rows ?? []).map(r => r.label).sort()
    expect(rows(expected['full'])).toEqual(['o/r#12', 'o/r#7', 'o/r#9'])
    const serve = startServe()
    try {
      await serve.ask(REQUESTS['lean']!)
      expect(rows(comparable(await serve.ask(REQUESTS['full']!)))).toEqual(['o/r#12', 'o/r#7', 'o/r#9'])
    } finally {
      serve.stop()
    }
  }, 60_000)

  it('answers every request after every other one as it does alone', async () => {
    const names = Object.keys(REQUESTS)
    // Every ordered pair sits next to each other once, and the run as a whole
    // covers longer histories in both directions.
    const sequence = names.flatMap(a => names.filter(b => b !== a).flatMap(b => [a, b]))
    const serve = startServe()
    const wrong: string[] = []
    try {
      for (const [i, name] of sequence.entries()) {
        const got = comparable(await serve.ask(REQUESTS[name]!))
        if (JSON.stringify(got) !== JSON.stringify(expected[name])) wrong.push(`${sequence[i - 1] ?? '(first)'} then ${name}`)
      }
    } finally {
      serve.stop()
    }
    expect(wrong).toEqual([])
  }, 300_000)
})
