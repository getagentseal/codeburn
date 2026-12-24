import type { DatabaseSync } from 'node:sqlite'
import pkg from '../../package.json' with { type: 'json' }
import { APP_VERSION_KEY } from '../db-schema.js'

/** The file belongs to the newest CodeBurn that took it for writing. Two versions on one machine (the desktop app
 * and the command update apart) would each rewrite it their own way. The older one leaves it alone and reads the logs. */
export class NewerOwnerError extends Error {
  constructor(readonly owner?: string) {
    super(`The database belongs to ${owner ? `CodeBurn ${owner}` : 'a newer CodeBurn'}. CodeBurn ${pkg.version} leaves it as it is and reads the logs.`)
    this.name = 'NewerOwnerError'
  }
}

const NUMBER = /^\d+$/

function compareParts(a: string[], b: string[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const [x, y] = [a[i], b[i]]
    if (x === y) continue
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1
    if (NUMBER.test(x) && NUMBER.test(y)) {
      if (Number(x) !== Number(y)) return Number(x) - Number(y)
    } else if (NUMBER.test(x) !== NUMBER.test(y)) return NUMBER.test(x) ? -1 : 1
    else return x < y ? -1 : 1
  }
  return 0
}

function partsOf(version: string) {
  const [, core, build] = /^([^-+]*)(?:-([^+]*))?/.exec(version)!
  return { core: core!.split('.'), build: build?.split('.') }
}

/** Above 0 when `a` is newer. The order of semver: 0.9.30-rc.3, 0.9.30-rc.10, 0.9.30. */
export function compareAppVersions(a: string, b: string): number {
  const [x, y] = [partsOf(a), partsOf(b)]
  const core = compareParts(x.core, y.core)
  if (core || !x.build || !y.build) return core || Number(!x.build) - Number(!y.build)
  return compareParts(x.build, y.build)
}

export function ownerOf(db: DatabaseSync): string | undefined {
  try {
    return db.prepare('SELECT value FROM state WHERE key = ?').get(APP_VERSION_KEY)?.['value'] as string | undefined
  } catch (error) {
    if (/no such (table|column)/.test(String(error))) return undefined
    throw error
  }
}

export function assertOwner(db: DatabaseSync): void {
  const owner = ownerOf(db)
  if (owner !== undefined && compareAppVersions(owner, pkg.version) > 0) throw new NewerOwnerError(owner)
}

/** In the transaction that opens the file for writing, after assertOwner. */
export function takeOwnership(db: DatabaseSync): void {
  db.prepare(`INSERT INTO state(key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE value IS NOT excluded.value`).run(APP_VERSION_KEY, pkg.version)
}
