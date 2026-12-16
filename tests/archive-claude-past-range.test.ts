import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { expect, it } from 'vitest'
import { buildArchive } from '../src/archive/build.js'
import { getConfigFilePath } from '../src/config.js'
import { toDateString } from '../src/daily-cache.js'
import { archive, archiveFixture, at, jsonl, prompt, reply } from './fixtures/archive.js'

const file = archiveFixture()

async function served(enabled: boolean, queries: string[][]) {
  const config = getConfigFilePath()
  mkdirSync(dirname(config), { recursive: true })
  writeFileSync(config, JSON.stringify({ experimentalArchiveRead: enabled }))
  const env = { ...process.env }
  if (!enabled) env.CODEBURN_CACHE_DIR = join(env.HOME!, 'normal')
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'serve', '--stdio'], { env })
  const exit = once(child, 'exit')
  let log = ''
  child.stderr.on('data', chunk => { log += chunk })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const next = async () => {
    const line = await lines.next()
    expect(line.done, log).toBe(false)
    return JSON.parse(line.value!)
  }
  const outputs: { current: Record<string, unknown> }[] = []
  try {
    expect(await next()).toMatchObject({ ready: true })
    for (const [index, args] of queries.entries()) {
      child.stdin.write(jsonl({ id: index + 1, args: ['status', '--format', 'menubar-json', '--no-optimize', '--no-timeline', ...args] }))
      let frame
      do { frame = await next() } while ('progress' in frame)
      expect(frame, log).toMatchObject({ ok: true, id: index + 1 })
      outputs.push(JSON.parse(frame.output))
    }
  } finally {
    child.stdin.end()
    expect((await exit)[0], log).toBe(0)
  }
  return outputs
}

it('answers a past Claude day or range with a turn running into today like the session path', async () => {
  const edit = { type: 'tool_use', name: 'Edit', id: 'e1', input: { file_path: '/w/a.ts', old_string: 'a', new_string: 'b' } }
  writeFileSync(file(), jsonl(
    prompt('early', at(1, 10)), reply('early', 20, at(1, 10, 1)),
    prompt('late', at(1, 23, 58)), reply('late', 30, at(0, 0, 2), [edit]),
  ))
  expect((await buildArchive()).complete).toBe(true)
  const yesterday = toDateString(new Date(at(1, 12)))
  const queries = [
    ['--provider', 'claude', '--day', yesterday],
    ['--provider', 'claude', '--from', toDateString(new Date(at(5, 12))), '--to', yesterday],
  ]
  const normal = await served(false, queries)
  const read = await served(true, queries)
  for (const [index, payload] of read.entries()) {
    expect(payload.current.topActivities, queries[index]!.join(' ')).toEqual(normal[index]!.current.topActivities)
    expect(payload.current.cost, queries[index]!.join(' ')).toBe(normal[index]!.current.cost)
  }
  // A --from/--to range never reaches the archive; only the past day is declined as a past range.
  expect(archive('shadow').read.fallbacksByReason).toMatchObject({ 'past-range': 1, 'normal-path': 1 })
}, 120_000)
