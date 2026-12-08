import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

const runner = fileURLToPath(new URL('../scripts/release-acceptance/run.mjs', import.meta.url))
const STALE = 'last committed more than 14 days ago'

function gate(priceListAgeDays: number) {
  const dir = mkdtempSync(join(tmpdir(), 'codeburn-acceptance-'))
  try {
    const repo = join(dir, 'repo')
    mkdirSync(join(repo, 'src/data'), { recursive: true })
    const git = (args: string[], date = new Date()) => {
      const when = date.toISOString()
      const r = spawnSync('git', args, {
        cwd: repo,
        encoding: 'utf8',
        env: { ...process.env, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
      })
      expect(r.status, r.stderr).toBe(0)
    }
    git(['init', '-q'])
    writeFileSync(join(repo, 'src/data/litellm-snapshot.json'), '{}')
    git(['add', '.'])
    git(['commit', '-qm', 'prices'], new Date(Date.now() - priceListAgeDays * 86_400_000))
    writeFileSync(join(repo, 'package.json'), '{"version":"0.0.0"}')
    git(['add', '.'])
    git(['commit', '-qm', 'later'])
    return spawnSync(process.execPath, [runner, '--mode', 'preflight', '--output', join(dir, 'out')], { cwd: repo, encoding: 'utf8', timeout: 30_000 })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

it('fails the release gate when the bundled price list was last committed more than 14 days ago', () => {
  const stale = gate(15)
  expect(stale.status).toBe(1)
  expect(stale.stderr).toContain(STALE)
  expect(gate(13).stderr).not.toContain(STALE)
})
