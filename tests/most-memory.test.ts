import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { totalmem, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'

const folder = mkdtempSync(join(tmpdir(), 'codeburn-memory-'))
const script = join(folder, 'start.mts')
writeFileSync(script, `
  import { getHeapStatistics } from 'node:v8'
  if (process.env.AS_APP) Object.defineProperty(process.versions, 'electron', { value: '43.0.0' })
  import { useMostMemory } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, '../src/most-memory.ts')).href)}
  useMostMemory()
  console.log(JSON.stringify({ limit: getHeapStatistics().heap_size_limit / 1024 ** 2, args: process.argv.slice(2), flags: process.execArgv.filter(flag => flag.includes('max')) }))
  process.exit(3)
`)
afterAll(() => rmSync(folder, { recursive: true, force: true }))

function start(settings: Record<string, string> = {}, options: string[] = []) {
  const { NODE_OPTIONS: _, ...env } = process.env
  const { stdout, stderr, status } = spawnSync(process.execPath, [...options, '--import', 'tsx', script, 'recap', 'a b'], { encoding: 'utf8', env: { ...env, ...settings } })
  return { ...JSON.parse(stdout) as { limit: number; args: string[]; flags: string[] }, stderr, status }
}

describe('useMostMemory', () => {
  it('starts the same command again with half of the memory of the computer', () => {
    const { limit, args, stderr, status } = start()
    expect(limit).toBeGreaterThanOrEqual(Math.floor(Math.min(totalmem(), process.constrainedMemory() || Infinity) / 2 / 1024 ** 2))
    expect({ args, stderr, status }).toEqual({ args: ['recap', 'a b'], stderr: '', status: 3 })
  })

  it.each(['--max-old-space-size=700', '--max_old_space_size=700'])('keeps a limit that somebody set for every Node: %s', option => {
    expect(start({ NODE_OPTIONS: option })).toMatchObject({ args: ['recap', 'a b'], flags: [] })
  })

  it.each(['--max-old-space-size=700', '--max-heap-size=700'])('keeps a limit that somebody set for this start: %s', option => {
    expect(start({}, [option])).toMatchObject({ args: ['recap', 'a b'], flags: [option] })
  })

  it('does not start the desktop app again', () => {
    expect(start({ AS_APP: '1' })).toMatchObject({ args: ['recap', 'a b'], flags: [] })
  })
})
