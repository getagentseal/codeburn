import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

/// A child has no terminal in a test, so it is told that it has one.
const TERMINAL = `data:text/javascript,${encodeURIComponent(`
  const define = (target, key, value) => Object.defineProperty(target, key, { configurable: true, value })
  define(process.stdin, 'isTTY', true)
  define(process.stdout, 'isTTY', true)
  define(process.stdout, 'columns', 120)
  define(process.stdout, 'rows', 40)
  if (typeof process.stdin.setRawMode !== 'function') define(process.stdin, 'setRawMode', () => process.stdin)
`)}`
/// A word that only one of the two shows.
const SCREENS = { new: 'Breakdown', previous: 'This Month' } as const

let home = '', child: ChildProcess | undefined

afterEach(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    const ended = new Promise(resolve => child!.once('exit', resolve))
    child.kill('SIGKILL')
    await ended
  }
  await rm(home, { recursive: true, force: true, maxRetries: 5 })
})

async function firstScreen(args: string[], env: NodeJS.ProcessEnv = {}): Promise<keyof typeof SCREENS> {
  home = await mkdtemp(join(tmpdir(), 'codeburn-screens-'))
  child = spawn(process.execPath, ['--import', 'tsx', '--import', TERMINAL, join(process.cwd(), 'src', 'cli.ts'), ...args], {
    env: {
      ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), CODEBURN_CACHE_DIR: join(home, 'cache'),
      CODEBURN_DESKTOP_SESSIONS_DIR: join(home, 'desktop-sessions'), INK_SCREEN_READER: '', TERM: 'xterm-256color', CI: '', ...env,
    },
  })
  let output = ''
  return new Promise((resolve, reject) => {
    const look = (chunk: Buffer): void => {
      output += chunk.toString()
      // The key of a page is underlined inside its name.
      const text = output.replace(/\x1b\[[\d;?]*[a-zA-Z]/g, '')
      const shown = (Object.keys(SCREENS) as Array<keyof typeof SCREENS>).find(name => text.includes(SCREENS[name]))
      if (shown) resolve(shown)
    }
    child!.stdout!.on('data', look)
    child!.stderr!.on('data', look)
    child!.once('exit', code => reject(new Error(`ended with ${code}: ${output.slice(-1000)}`)))
  })
}

describe('what codeburn opens at a terminal', () => {
  it.each([[[]], [['today']], [['month']], [['report', '--period', 'week']]])('the new screens with %j', async args => {
    expect(await firstScreen(args)).toBe('new')
  }, 30_000)

  it.each([[['--classic']], [['today', '--classic']], [['month', '--classic']]])('the previous dashboard with %j', async args => {
    expect(await firstScreen(args)).toBe('previous')
  }, 30_000)

  it.each([{ INK_SCREEN_READER: 'true' }, { TERM: 'dumb' }])('the previous dashboard with %j', async env => {
    expect(await firstScreen([], env)).toBe('previous')
  }, 30_000)
})
