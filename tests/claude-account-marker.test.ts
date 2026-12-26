import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'

import { claudeAccount } from '../app/electron/quota/claude.js'
import { currentClaudeMarker } from '../src/claude-identity.js'

// The desktop app cannot import from src, so it works the marker out itself. A limit history filed under a
// different marker could never be matched to the account's name again.
it('the desktop app files a Claude account under the same marker as the CLI', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'claude-marker-'))
  try {
    await mkdir(dir, { recursive: true })
    const ids = { accountUuid: 'A1111111-2222-4333-8444-555555555555', organizationUuid: ' b1111111-2222-4333-8444-555555555555 ' }
    for (const oauthAccount of [ids, { accountUuid: ids.accountUuid }, { ...ids, organizationUuid: 'none' }, { organizationUuid: ids.organizationUuid }, null]) {
      await writeFile(join(dir, '.claude.json'), JSON.stringify({ oauthAccount }))
      const marker = await currentClaudeMarker(dir)
      expect(await claudeAccount(dir)).toBe(marker)
      expect(typeof marker).toBe(oauthAccount && 'accountUuid' in oauthAccount ? 'string' : 'undefined')
    }
  } finally { await rm(dir, { recursive: true, force: true }) }
})
