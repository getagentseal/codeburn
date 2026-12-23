import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMenubarSettler, SERVE_PROGRESSIVE_ENV } from '../src/serve.js'

const MiB = 1024 * 1024
const poll = ['status', '--format', 'menubar-json', '--provider', 'all', '--period', 'today', '--no-optimize']

describe('settling the full-answer menubar child', () => {
  afterEach(() => { vi.unstubAllEnvs() })

  it('settles the first answer without opting in to partial results, then only on substantial growth', () => {
    vi.stubEnv(SERVE_PROGRESSIVE_ENV, undefined)
    const schedule = vi.fn()
    let heap = 300 * MiB
    const settle = createMenubarSettler(schedule, () => heap)

    settle(poll)
    expect(schedule).toHaveBeenCalledTimes(1)
    for (const mb of [100, 300, 400, 555]) {
      heap = mb * MiB
      settle(poll)
    }
    expect(schedule).toHaveBeenCalledTimes(1)

    heap = 556 * MiB
    settle(['status', '--format=menubar-json', '--day', '2026-05-01'])
    settle(poll)
    expect(schedule).toHaveBeenCalledTimes(2)
  })

  it('leaves other formats and the progressive client on their own paths', () => {
    const schedule = vi.fn()
    const settle = createMenubarSettler(schedule)
    vi.stubEnv(SERVE_PROGRESSIVE_ENV, '0')
    settle(['status', '--format', 'json'])
    settle(['status'])
    settle(['report', '--format', 'json'])
    expect(schedule).not.toHaveBeenCalled()
    vi.stubEnv(SERVE_PROGRESSIVE_ENV, '1')
    settle(poll)
    expect(schedule).not.toHaveBeenCalled()
    vi.stubEnv(SERVE_PROGRESSIVE_ENV, '0')
    settle(poll)
    expect(schedule).toHaveBeenCalledOnce()
  })

  it('starts one clean-up from the real server, however many answers ask for it', async () => {
    const child = spawn(process.execPath, ['--import', 'tsx', join(__dirname, 'fixtures', 'serve-menubar-settle.ts')], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...process.env, [SERVE_PROGRESSIVE_ENV]: '' },
    })
    try {
      const timersSeen: number[] = []
      for await (const line of createInterface({ input: child.stdout })) {
        const message = JSON.parse(line) as { id?: number; output?: string }
        if (message.output !== undefined) timersSeen.push(Number(message.output))
        else if (!line.includes('"ready"')) continue
        const period = ['today', 'week', 'month'][timersSeen.length]
        if (!period) break
        child.stdin.write(JSON.stringify({ id: timersSeen.length + 1, args: ['status', '--format', 'menubar-json', '--period', period] }) + '\n')
      }
      // Each answer counts the timers started before it.
      expect(timersSeen).toEqual([0, 1, 1])
    } finally {
      child.kill('SIGKILL')
    }
  }, 30_000)
})
