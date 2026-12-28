import { acquireCacheRefreshLock } from '../cache-refresh-lock.js'
import { join } from 'node:path'
import { settings } from './sync.js'
import { getSharingDir } from './store.js'
import { readAnalysis, analyze } from './analysis.js'
import type { Connection } from './sync-types.js'
export function due(c: Connection, now: number) {
  return c.direction === 'receive' && c.enabled && !c.paused && (!c.saved || now - c.saved >= 240000)
}
export function historyDue(c: Connection, now: number) {
  return c.direction === 'receive' && c.enabled && !c.paused && (!c.fullSaved || now - c.fullSaved >= 840000)
}
export async function background(dir = getSharingDir(), now = Date.now()) {
  const peers = await settings(dir)
  const refreshed = []
  for (const peer of peers.filter((p) => historyDue(p, now))) {
    const state = (await settings(dir, peer.id, true)).find((c) => c.id === peer.id && c.direction === 'receive')
    refreshed.push({ saved: state?.saved, error: state?.error })
  }
  return refreshed
}
export async function maintain(dir = getSharingDir(), now = Date.now()) {
  const peers = await settings(dir)
  const completed = []
  for (const kind of ['archive', 'git'] as const) {
    if (!peers.some((c) => c.enabled && !c.paused && c.categories.includes(kind))) continue
    const lock = await acquireCacheRefreshLock({ cacheDir: join(dir, 'sync-v1'), lockFile: kind + '-maintenance.lock', waitMs: 100 })
    if (lock.outcome !== 'acquired') continue
    try {
      const days = await readAnalysis([kind], dir)
      const checked = days[0]?.rows[0]?.checked
      if (checked && now - Date.parse(checked) < 86400000) continue
      if ((await settings(dir)).some((c) => c.enabled && !c.paused && c.categories.includes(kind)))
        completed.push(await analyze(kind, dir))
    } finally {
      await lock.handle.release()
    }
  }
  return completed
}

// A foreground supervisor for receivers without a desktop window. Each job
// gets an isolated CLI process so Git scans cannot block the next quick tick.
export async function watch() {
  const { spawn } = await import('node:child_process')
  const running = new Map<string, import('node:child_process').ChildProcess>()
  const run = (action: string) => {
    if (running.has(action)) return
    const child = spawn(process.execPath, [process.argv[1], 'device-sync', action], { stdio: ['ignore', 'ignore', 'inherit'] })
    running.set(action, child)
    child.once('error', () => process.stderr.write('Could not start sync job: ' + action + '\n'))
    child.once('close', () => running.delete(action))
  }
  const tick = () => {
    run('refresh')
    run('background')
  }
  const timer = setInterval(tick, 300000)
  const scans = setInterval(() => run('maintain'), 3600000)
  await new Promise<void>((resolve) => {
    const stop = () => {
      clearInterval(timer)
      clearInterval(scans)
      for (const child of running.values()) child.kill()
      process.off('SIGINT', stop)
      process.off('SIGTERM', stop)
      resolve()
    }
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
    tick()
    run('maintain')
  })
}
