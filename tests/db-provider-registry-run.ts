// Disposable worker for the mixed registry fixture. Run through the test, which
// gives the reference and the writer separate caches and the same input paths.
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { mock } from 'node:test'
import { comparePayload } from '../scripts/db-parity-compare.js'

const [mode, dir] = process.argv.slice(2)
assert(dir && (mode === 'reference' || mode === 'writer'))
assert((mode === 'writer') === Boolean(process.env.CODEBURN_DB_PATH))
mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-01T12:00:00Z') })
let requests = 0
globalThis.fetch = async () => {
  requests++
  throw new Error('Offline registry fixture')
}
// Hold the fixtures outside discovery before startup. Then introduce each
// provider's complete inputs to an already-running writer under the same paths
// the independent reference saw. The surrounding directories can pre-exist.
const manifest: Record<string, string[]> = JSON.parse(readFileSync(join(dir, 'inputs.json'), 'utf8'))
function moveInputs(paths: string[], from: string, to: string) {
  for (const path of paths) {
    mkdirSync(dirname(join(to, path)), { recursive: true })
    renameSync(join(from, path), join(to, path))
  }
}
const root = process.env.HOME!
const staged = join(dir, 'staged')
if (mode === 'writer') moveInputs(Object.values(manifest).flat(), root, staged)
const { getAllProviders, allProviderNames } = await import('../src/providers/index.js')
assert.equal((await getAllProviders()).length, allProviderNames().length)
const localProviders = allProviderNames().filter(name => name !== 'vercel-gateway')
const { parseAllSessions, clearSessionCache } = await import('../src/parser.js')
const { loadDailyCache } = await import('../src/daily-cache.js')
const { hydrateDailyCacheFromNormalizedProjects } = await import('../src/usage-aggregator.js')
const { report } = await import('./db-provider-roundtrip.js')
const { previewReport } = await import('../src/db/snapshot.js')
const { refreshUsageDatabase } = await import('../src/db/refresh.js')
if (mode === 'writer') {
  const { acquireWorkerLock } = await import('../src/db/worker-lock.js')
  assert(acquireWorkerLock(process.env.CODEBURN_DB_PATH!))
}
const { closeDbWriter } = await import('../src/db/connection.js')
const { forgetInputs } = await import('./db-forget-inputs.js')

async function compare(scope: string) {
  const projects = await parseAllSessions(undefined, scope, { includeAggregateOnly: scope !== 'all' })
  assert(projects.some(p => p.sessions.length > 0), 'Empty provider report for ' + scope)
  const actual = JSON.parse(JSON.stringify(report(projects, await loadDailyCache())))
  const target = join(dir, scope + '.json')
  if (mode === 'reference') writeFileSync(target, JSON.stringify(actual))
  else {
    const diff = comparePayload(JSON.parse(readFileSync(target, 'utf8')), actual)
    assert.equal(diff.different + diff.rounding, 0, scope + ' differs: ' + diff.examples.join(', '))
  }
}

if (mode === 'reference') {
  await hydrateDailyCacheFromNormalizedProjects(await parseAllSessions(undefined, 'all', { includeAggregateOnly: true }))
  for (const scope of ['all', ...localProviders]) {
    clearSessionCache()
    await compare(scope)
  }
} else {
  const worker: import('../src/db/refresh.js').WorkerBaseline = {}
  try {
    const empty = await refreshUsageDatabase(undefined, worker)
    assert.equal(empty.calls, 0)
    for (const [tool, paths] of Object.entries(manifest)) {
      assert(paths.length, 'Fixture did not introduce a source for ' + tool)
      moveInputs(paths, staged, root)
      await refreshUsageDatabase(undefined, worker)
    }
    for (const scope of ['all', ...localProviders]) await previewReport(() => compare(scope))
    const compared: string[] = []
    for (const tool of localProviders) {
      forgetInputs()
      assert.equal((await refreshUsageDatabase(undefined, worker)).pass, 'all')
      await previewReport(() => compare(tool))
      await previewReport(() => compare('all'))
      compared.push(tool)
    }
    const { database } = await import('../src/db/connection.js')
    const db = database()
    const committed = () => db.prepare("SELECT value FROM state WHERE key='snapshot:generation'").get()?.value
    const generation = committed()
    const before = requests
    process.env.AI_GATEWAY_API_KEY = 'synthetic'
    await assert.rejects(() => refreshUsageDatabase(undefined, worker), /original reader/)
    await assert.rejects(() => previewReport(() => compare('all')), /No complete SQLite snapshot/)
    assert.equal(requests, before)
    assert.equal(committed(), generation)
    console.log(JSON.stringify(compared))
  } finally { closeDbWriter() }
}
