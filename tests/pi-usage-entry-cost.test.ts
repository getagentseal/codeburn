import { expect, it } from 'vitest'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPiProvider } from '../src/providers/pi.js'
import { parseProviderSources } from '../src/parser.js'
import { CACHE_VERSION } from '../src/session-cache.js'

it('reports the cost Pi recorded for a usage entry, not one priced from its tokens', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi-usage-entry-'))
  try {
    const dir = join(root, '--w-app--')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'session.jsonl'), [
      { type: 'session', version: 3, id: 's1', cwd: '/w/app', timestamp: '2026-04-14T10:00:00Z' },
      { type: 'usage', id: 'e1', timestamp: '2026-04-14T10:01:00Z', kind: 'cache_warm', provider: 'corp', model: 'unlisted-model',
        usage: { input: 0, output: 0, cacheRead: 50000, cacheWrite: 0, cost: { total: 0.25 } } },
    ].map(line => JSON.stringify(line)).join('\n') + '\n')

    const sources = await createPiProvider(root).discoverSessions()
    const projects = await parseProviderSources('pi', sources, new Set(), { version: CACHE_VERSION, providers: {} })
    expect(projects.map(project => [project.totalApiCalls, project.totalCostUSD])).toEqual([[1, 0.25]])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
