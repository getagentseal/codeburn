import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execFile, spawn } from 'child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { promisify } from 'util'
import { noonTz } from './fixtures/clock.js'

const CLI = join(__dirname, '..', 'src', 'cli.ts')
let home = ''
let env: NodeJS.ProcessEnv = {}
let d1 = ''
let d2 = ''

async function writeSession(configDir: string, id: string, at: number): Promise<void> {
  const dir = join(configDir, 'projects', 'acct-proj')
  await mkdir(dir, { recursive: true })
  const ts = (s: number): string => new Date(at + s * 1000).toISOString()
  await writeFile(join(dir, `${id}.jsonl`), [
    JSON.stringify({ type: 'user', sessionId: id, timestamp: ts(0), cwd: '/tmp/acct-proj', message: { role: 'user', content: 'go' } }),
    JSON.stringify({ type: 'assistant', sessionId: id, timestamp: ts(5), cwd: '/tmp/acct-proj', message: { id: `m-${id}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 2000, output_tokens: 300 } } }),
  ].join('\n') + '\n')
}

function status(extra: string[]): string[] {
  return ['status', '--format', 'menubar-json', '--provider', 'all', '--no-optimize', ...extra]
}

const identities = (output: string): unknown => (JSON.parse(output) as { current: { identities?: unknown } }).current.identities

async function oneShot(args: string[]): Promise<string> {
  return (await promisify(execFile)(process.execPath, ['--import', 'tsx', CLI, ...args], { env, maxBuffer: 64 * 1024 * 1024 })).stdout
}

async function served(sequence: string[][]): Promise<string[]> {
  const child = spawn(process.execPath, ['--import', 'tsx', CLI, 'serve', '--stdio'], { stdio: ['pipe', 'pipe', 'ignore'], env })
  const answers: string[] = []
  let buffer = ''
  try {
    await new Promise<void>((resolve, reject) => {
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
          if (!msg['ok']) return reject(new Error(String(msg['error'])))
          answers.push(msg['output'] as string)
          if (answers.length === sequence.length) return resolve()
          child.stdin!.write(JSON.stringify({ id: answers.length, args: sequence[answers.length] }) + '\n')
        }
      })
      child.stdin!.write(JSON.stringify({ id: 0, args: sequence[0] }) + '\n')
    })
  } finally {
    child.kill('SIGKILL')
  }
  return answers
}

describe('a multi-day pick splits spend by Claude account as the matching range does', () => {
  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), 'codeburn-days-identity-'))
    const configDir = join(home, '.claude')
    const tz = noonTz()
    env = {
      ...process.env,
      HOME: home, USERPROFILE: home, TZ: tz,
      CLAUDE_CONFIG_DIR: configDir,
      CODEBURN_CACHE_DIR: join(home, '.cache', 'codeburn'),
      CODEBURN_PRICING_SNAPSHOT_ONLY: '1', CODEBURN_CURSOR_SYNC: '0', CODEBURN_FX_NO_FETCH: '1',
    }
    const now = Date.now()
    const localDay = (ms: number): string => new Date(ms).toLocaleDateString('en-CA', { timeZone: tz })
    d1 = localDay(now - 24 * 3600_000)
    d2 = localDay(now)
    await writeSession(configDir, 'work-yesterday', now - 26 * 3600_000)
    await writeSession(configDir, 'home-today', now - 2 * 3600_000)
    await mkdir(join(home, '.config', 'codeburn'), { recursive: true })
    await writeFile(join(home, '.config', 'codeburn', 'config.json'), JSON.stringify({ currency: { code: 'USD' } }))
    await writeFile(join(home, '.config', 'codeburn', 'identity-log.v1.json'), JSON.stringify({
      version: 1,
      labels: {},
      entries: [
        { accountHash: 'aaaaaaaaaaaa', label: 'Work', observedAt: new Date(now - 72 * 3600_000).toISOString(), configDir },
        { accountHash: 'bbbbbbbbbbbb', label: 'Home', observedAt: new Date(now - 14 * 3600_000).toISOString(), configDir },
      ],
    }))
  }, 60_000)

  afterAll(async () => {
    if (home) await rm(home, { recursive: true, force: true })
  })

  it('one-shot and after a lean overview in a serve child', async () => {
    const range = identities(await oneShot(status(['--from', d1, '--to', d2])))
    expect((range as Array<{ label: string }>).map(r => r.label).sort()).toEqual(['Home', 'Work'])
    expect(identities(await oneShot(status(['--days', `${d1},${d2}`])))).toEqual(range)
    const [, days] = await served([
      ['status', '--format', 'menubar-json', '--period', 'today', '--no-timeline', '--no-optimize', '--no-pull-requests'],
      status(['--days', `${d1},${d2}`]),
    ])
    expect(identities(days!)).toEqual(range)
  }, 120_000)
})
