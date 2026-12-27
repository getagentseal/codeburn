import { type ChildProcess, spawn } from 'child_process'
import { EventEmitter, once } from 'events'
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { createInterface } from 'readline'
import { setTimeout as sleep } from 'timers/promises'
import { afterEach, beforeEach } from 'vitest'

import { noonTz } from './clock.js'

export const ROOT = join(__dirname, '..', '..')
const CLI = join(ROOT, 'src', 'cli.ts')
// Absolute, because the shared reader starts in another folder.
export const TSX = import.meta.resolve('tsx')
export const IS_WINDOWS = process.platform === 'win32'
export const TODAY = ['status', '--format', 'menubar-json', '--period', 'today', '--no-optimize']
export const LIFETIME = ['sessions', '--format', 'json', '--period', 'lifetime']
export const HOLDING = { CODEBURN_SERVE_HOLD: '1' }

export type Frame = { id?: number; ok?: boolean; output?: string; error?: string; generation?: { n: number }; ready?: boolean; pid?: number; history?: { from: number | null; isFirstTime: boolean } }

/// Made new for every test.
export const made = { home: '', session: '', env: {} as NodeJS.ProcessEnv }
const apps: App[] = []
/// Readers that a test started without an app. They are ended with it.
export const readersByHand: number[] = []

/// Like the desktop app does it: a group of its own, so that all of it can be ended at once.
export const codeburn = (args: string[], extra: NodeJS.ProcessEnv = {}, cwd?: string): ChildProcess =>
  spawn(process.execPath, ['--import', TSX, CLI, ...args], { stdio: ['pipe', 'pipe', 'ignore'], env: { ...made.env, ...extra }, cwd, detached: !IS_WINDOWS })

/// What a reader says, line by line.
export class Frames {
  readonly frames: Frame[] = []
  private readonly news = new EventEmitter<{ frame: [] }>()

  constructor(input: NodeJS.ReadableStream) {
    createInterface({ input }).on('error', () => {}).on('line', line => { this.frames.push(JSON.parse(line) as Frame); this.news.emit('frame') })
  }

  async until(isIt: (frame: Frame) => boolean): Promise<Frame> {
    for (;;) {
      const found = this.frames.find(isIt)
      if (found) return found
      await once(this.news, 'frame')
    }
  }

  async reader(): Promise<number> { return (await this.until(({ ready }) => ready === true)).pid! }
  /// Read back to 1970, in whatever time zone.
  whole(): Promise<Frame> { return this.until(({ history }) => typeof history?.from === 'number' && history.from < 2 * 86_400_000) }
  async answer(to: number): Promise<Frame> {
    const frame = await this.until(({ id, ok }) => id === to && ok !== undefined)
    if (!frame.ok) throw new Error(frame.error)
    return frame
  }
}

/// An app that started its `codeburn serve --stdio`.
export class App extends Frames {
  readonly ended: Promise<number | null>

  constructor(extra: NodeJS.ProcessEnv = {}, cwd?: string, readonly child = codeburn(['serve', '--stdio'], extra, cwd)) {
    super(child.stdout!)
    this.ended = new Promise(resolve => child.on('exit', resolve))
    child.stdin!.on('error', () => {})
    apps.push(this)
  }

  send(id: number, args: string[]): void { this.child.stdin!.write(`${JSON.stringify({ id, args })}\n`) }

  async ask(id: number, args: string[]): Promise<string> {
    this.send(id, args)
    return (await this.answer(id)).output!
  }

  close(): Promise<number | null> { this.child.stdin!.end(); return this.ended }
}

export const isAlive = (pid: number): boolean => { try { process.kill(pid, 0); return true } catch { return false } }
export const callsIn = (output: string): number => (JSON.parse(output) as { current: { calls: number } }).current.calls

export async function gone(pid: number): Promise<void> {
  while (isAlive(pid)) await sleep(50)
}

export const reply = (n: number): string => `${JSON.stringify({
  type: 'assistant', sessionId: 'one', cwd: '/work/one', timestamp: new Date(Date.now() - 60_000 + n).toISOString(),
  message: { id: `m${n}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1000, output_tokens: 100 } },
})}\n`

export function withMadeUpHistory(): void {
  beforeEach(async () => {
    // The path of a socket must be short, and macOS has a long temporary folder.
    const home = await mkdtemp(join(IS_WINDOWS ? tmpdir() : '/tmp', 'cb-'))
    const folder = join(home, '.claude', 'projects', 'one')
    made.home = home
    made.env = {
      ...process.env, HOME: home, USERPROFILE: home, TZ: noonTz(), CLAUDE_CONFIG_DIR: join(home, '.claude'), CODEBURN_CACHE_DIR: join(home, 'cache'),
      CODEBURN_PRICING_SNAPSHOT_ONLY: '1', CODEBURN_CURSOR_SYNC: '0', CODEBURN_FX_NO_FETCH: '1',
    }
    made.session = join(folder, 'one.jsonl')
    await mkdir(folder, { recursive: true })
    await writeFile(made.session, reply(1) + reply(2))
  })

  afterEach(async () => {
    const readers = new Set(apps.flatMap(({ frames }) => frames.flatMap(({ ready, pid }) => ready && pid ? [pid] : [])))
    for (const { child } of apps.splice(0)) child.kill('SIGKILL')
    for (const pid of readersByHand.splice(0)) {
      try { process.kill(pid, 'SIGKILL') } catch { /* ended already */ }
      readers.add(pid)
    }
    for (const pid of readers) await gone(pid)
    // Windows lets go of a folder a moment after the last program in it has ended.
    await rm(made.home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  })
}
