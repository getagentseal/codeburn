// The usage of an old Antigravity conversation comes from its own service. The worker asks again once the service runs.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const service = vi.hoisted(() => ({ runs: false, asked: 0 }))
vi.mock('../src/providers/antigravity.js', async original => ({ ...await original<object>(), antigravityAnswers: async () => { service.asked++; return service.runs } }))
import { closeDbWriter, database } from '../src/db/connection.js'
import { allowWriting } from '../src/db/home.js'
import { NOT_SEEN } from '../src/db/input-check.js'
import { askAgain } from '../src/db/unanswered.js'

let home: string
let noMore: () => void
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'codeburn-unanswered-'))
  vi.stubEnv('CODEBURN_DB_PATH', join(home, 'usage.sqlite'))
  Object.assign(service, { runs: false, asked: 0 })
  noMore = allowWriting(() => true)
})
afterEach(() => { closeDbWriter(); noMore(); vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }) })

it('asks once for the same empty conversations, and only while the service runs', async () => {
  const db = database()
  const known = () => db.prepare("SELECT value FROM state WHERE key = 'input-tool:antigravity'").get()?.['value']
  const conversation = (path: string) => db.prepare("INSERT INTO sources(provider_id, path, first_seen, last_seen) VALUES ((SELECT id FROM providers WHERE name = 'antigravity'), ?, 1, 1)").run(path)
  expect(await askAgain(db, () => true)).toBe(false)
  db.exec("INSERT INTO providers(name, display_name) VALUES ('antigravity', 'Antigravity'); INSERT INTO state(key, value) VALUES ('input-tool:antigravity', 'as it was')")
  conversation('/made-up/list.db')
  expect(await askAgain(db, () => true)).toBe(false)
  expect(service.asked).toBe(0)

  conversation('/made-up/one.pb')
  expect(await askAgain(db, () => true)).toBe(false)
  expect(service.asked).toBe(1)
  service.runs = true
  // An update began while the service was asked.
  expect(await askAgain(db, () => false)).toBe(false)
  expect(known()).toBe('as it was')
  expect(await askAgain(db, () => true)).toBe(true)
  expect(known()).toBe(NOT_SEEN)
  expect(await askAgain(db, () => true)).toBe(false)
  conversation('/made-up/two.pb')
  expect(await askAgain(db, () => true)).toBe(true)
})

it('asks again when the mark could not be written', async () => {
  const db = database()
  db.exec(`INSERT INTO providers(name, display_name) VALUES ('antigravity', 'Antigravity');
    INSERT INTO sources(provider_id, path, first_seen, last_seen) SELECT id, '/made-up/one.pb', 1, 1 FROM providers`)
  service.runs = true
  // A full disk says so at the write.
  db.exec(`CREATE TEMP TRIGGER full BEFORE INSERT ON main.state BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END`)
  await expect(askAgain(db, () => true)).rejects.toThrow('full')
  db.exec('DROP TRIGGER full')
  expect(await askAgain(db, () => true)).toBe(true)
  expect(db.prepare("SELECT value FROM state WHERE key = 'input-tool:antigravity'").get()?.['value']).toBe(NOT_SEEN)
})
