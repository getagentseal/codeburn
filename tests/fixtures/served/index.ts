import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

// Writes one provider's logs under a fresh home and returns extra environment
// variables the provider reads its roots from.
export type ServedFixture = (home: string) => Record<string, string> | void

export function write(path: string, data: string | Buffer) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, data)
}

export const jsonl = (...rows: unknown[]) => rows.map(row => JSON.stringify(row) + '\n').join('')

export function run(env: Record<string, string>, ...args: string[]) {
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], {
    encoding: 'utf8', timeout: 60_000,
    env: { PATH: process.env.PATH ?? '', TMPDIR: process.env.TMPDIR ?? '', ...env },
  })
  if (result.status !== 0) throw new Error(`${args.join(' ')} failed: ${result.stderr}`)
  return JSON.parse(result.stdout)
}

export function isolated(home: string, extra: Record<string, string> = {}) {
  return {
    HOME: home, USERPROFILE: home, CODEBURN_CACHE_DIR: join(home, 'cache'),
    CODEBURN_PRICING_SNAPSHOT_ONLY: '1', CODEBURN_CURSOR_SYNC: '0', TZ: 'UTC', ...extra,
  }
}
