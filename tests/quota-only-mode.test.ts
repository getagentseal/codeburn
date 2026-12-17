import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ArchiveOnlyError } from '../src/archive/only.js'
import { collectQuota } from '../src/quota/index.js'
import type { QuotaProvider } from '../src/quota/types.js'

const live: QuotaProvider = { provider: 'claude', connection: 'connected', planLabel: 'Pro', footerLines: [], primary: null, details: [] }

describe('quota in notebook-only', () => {
  beforeEach(() => {
    const home = mkdtempSync(join(tmpdir(), 'codeburn-quota-only-'))
    vi.stubEnv('HOME', home)
    vi.stubEnv('USERPROFILE', home)
    vi.stubEnv('CODEBURN_CACHE_DIR', join(home, 'cache'))
    const dirs = [join(home, 'one'), join(home, 'two')]
    for (const dir of dirs) mkdirSync(dir, { recursive: true })
    vi.stubEnv('CLAUDE_CONFIG_DIRS', dirs.join(delimiter))
    return () => vi.unstubAllEnvs()
  })

  it('never answers profile rows without today when the notebook cannot answer', async () => {
    await expect(collectQuota({
      readers: [], claudeProfileDetail: 'full', claudeProfileReader: async () => live,
      claudeToday: async () => { throw new ArchiveOnlyError('desktop-ledger') },
    })).rejects.toBeInstanceOf(ArchiveOnlyError)
  })
})
