import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { createInterface } from 'node:readline'
import { expect } from 'vitest'
import { getConfigFilePath } from '../../src/config.js'

export const menubarArgs = (period = 'all') =>
  ['status', '--format', 'menubar-json', '--period', period, '--provider', 'all', '--no-timeline', '--no-optimize']

export function configure(settings: Record<string, unknown>) {
  const path = getConfigFilePath()
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(settings))
}

/// A serve helper the way the menu bar runs one, answering one request at a time.
export async function startServe(env: NodeJS.ProcessEnv = {}) {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'serve', '--stdio'], { env: { ...process.env, ...env } })
  const exit = once(child, 'exit')
  let log = ''
  child.stderr.on('data', chunk => { log += chunk })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const next = async () => {
    const line = await lines.next()
    expect(line.done, log).toBe(false)
    return JSON.parse(line.value!) as Record<string, unknown>
  }
  expect(await next()).toMatchObject({ ready: true })
  let id = 0
  return {
    pid: child.pid!,
    log: () => log,
    async request(args = menubarArgs()) {
      const started = performance.now()
      child.stdin.write(JSON.stringify({ id: ++id, args }) + '\n')
      let frame
      do { frame = await next() } while ('progress' in frame)
      expect(frame, log).toMatchObject({ ok: true, id })
      return { output: JSON.parse(String(frame.output)) as { current: Record<string, unknown> }, ms: performance.now() - started }
    },
    async close() {
      child.stdin.end()
      const [code] = await exit
      expect(code, log).toBe(0)
    },
  }
}
