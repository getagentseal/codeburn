import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, vi } from 'vitest'
import { archivePath } from '../src/archive/database.js'
import { statusTables } from '../src/archive/schema.js'
import { archive, archiveFixture, jsonl, prompt, reply } from './fixtures/archive.js'

const file = archiveFixture()
const build = () => archive('build', '--provider', 'claude')

function logs() {
  for (let n = 0; n < 12; n++) {
    const at = (minute: number) => `2026-04-${String(1 + n).padStart(2, '0')}T09:${String(minute).padStart(2, '0')}:00Z`
    const lines = []
    for (let turn = 0; turn < 3; turn++) {
      lines.push({ ...prompt(`p${n}-${turn}`, at(turn * 10)), sessionId: `s${n}`, cwd: `/work/project-${n % 3}` })
      lines.push({ ...reply(`m${n}-${turn}`, 40 + turn, at(turn * 10 + 1), [{ type: 'tool_use', id: `t${n}-${turn}`, name: 'Read', input: { file_path: '/w/a.ts' } }]), sessionId: `s${n}` })
      lines.push({ type: 'user', sessionId: `s${n}`, timestamp: at(turn * 10 + 2), uuid: `r${n}-${turn}`, toolUseResult: { type: 'text' },
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${n}-${turn}`, content: 'line\n'.repeat(400) }] } })
    }
    writeFileSync(file(`log-${n}`), jsonl(...lines))
  }
}

function status() {
  const db = new DatabaseSync(archivePath(), { readOnly: true })
  try {
    return Object.fromEntries(statusTables.map(table => [table, db.prepare(`SELECT * FROM ${table} ORDER BY 1, 2, 3`).all()]))
  } finally {
    db.close()
  }
}

it('workers read a build of many logs back into the same status as the main thread does', () => {
  vi.stubEnv('CODEBURN_TZ', 'UTC')
  logs()
  const timings = join(process.env.HOME!, 'timings.jsonl')
  vi.stubEnv('CODEBURN_ARCHIVE_TIMINGS', timings)
  build()
  const pooled = status()
  expect(readFileSync(timings, 'utf8')).toContain('"thread":"worker","name":"worker.statusInputs"')

  vi.stubEnv('CODEBURN_CACHE_DIR', join(process.env.HOME!, 'cache-main'))
  vi.stubEnv('CODEBURN_ARCHIVE_STATUS_WORKERS', '0')
  build()
  const main = status()
  expect(pooled.status_sources).toHaveLength(12)
  expect(pooled).toEqual(main)
  expect(Object.values(archive('verify')).every(n => n === 0)).toBe(true)
})
