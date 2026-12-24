// The programs that stay open in a real install: no CODEBURN_DB_PATH, a home of their own.
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { expect } from 'vitest'

export const residentEnv = (home: string) => ({
  PATH: process.env.PATH ?? '', TMPDIR: process.env.TMPDIR ?? '', HOME: home, USERPROFILE: home, TZ: 'UTC', CODEBURN_CACHE_DIR: join(home, 'cache'),
  CODEBURN_PRICING_SNAPSHOT_ONLY: '1', CODEBURN_TELEMETRY: '0', GIT_CONFIG_NOSYSTEM: '1',
})
export const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

function resident(home: string, args: string[], hear: (line: any) => void, more: Record<string, string> = {}, program = 'src/cli.ts') {
  const child = spawn(process.execPath, ['--import', 'tsx', program, 'db', ...args], { env: { ...residentEnv(home), ...more }, stdio: ['pipe', 'pipe', 'pipe'] })
  let text = ''
  let error = ''
  child.stdout.setEncoding('utf8').on('data', chunk => {
    text += chunk
    const lines = text.split('\n')
    text = lines.pop()!
    for (const line of lines) hear(JSON.parse(line))
  })
  child.stderr.setEncoding('utf8').on('data', chunk => { error += chunk })
  return {
    child,
    /** `said`: what it may have written beside its lines. */
    async stop(said = /^$/) {
      child.kill('SIGTERM')
      if (child.exitCode === null && child.signalCode === null) await new Promise(resolve => child.once('close', resolve))
      expect(error).toMatch(said)
    },
  }
}

/** A worker, and the updates it reports. */
export function worker(home: string, safetyMs: number, more?: Record<string, string>, program?: string) {
  const done: string[] = []
  const at = { busy: false, pending: false }
  const events: Array<Record<string, any>> = []
  const { child, stop } = resident(home, ['watch', '--safety-ms', String(safetyMs)], event => {
    events.push(event)
    at.busy = event.event === 'refreshing'
    if (event.event === 'ready') at.pending = event.pending
    if (event.event === 'ready' && event.pass !== 'none' || event.event === 'retry') done.push(event.event === 'retry' ? 'retry' : event.pass)
  }, more, program)
  let seen = 0
  return {
    at,
    events,
    child,
    /** The updates since the last question that changed something, once the first is there, nothing waits and no other follows. */
    async updates() {
      const until = Date.now() + 60_000
      while (done.length === seen && Date.now() < until) await wait(50)
      for (let n = -1; (n !== done.length || at.pending) && Date.now() < until;) { n = done.length; await wait(1200) }
      const news = done.slice(seen)
      seen = done.length
      return news
    },
    stop,
  }
}

/** A reader that answers one question after another from the database. */
export function reader(home: string) {
  const waiting = new Map<number, (answer: { ok: boolean; output?: string; error?: string }) => void>()
  let n = 0
  const { child, stop } = resident(home, ['serve', '--stdio'], answer => { waiting.get(answer.id)?.(answer); waiting.delete(answer.id) })
  return {
    ask: (args: string[]) => new Promise<{ ok: boolean; output?: string; error?: string }>(resolve => {
      waiting.set(++n, resolve)
      child.stdin.write(JSON.stringify({ id: n, args }) + '\n')
    }),
    stop,
  }
}
