import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'

it('gives every table a name for screen readers', () => {
  const files = (readdirSync(__dirname, { recursive: true }) as string[]).filter(file => file.endsWith('.tsx') && !file.endsWith('.test.tsx'))
  const tables = files.flatMap(file => (readFileSync(join(__dirname, file), 'utf8').match(/<table[^>]*>/g) ?? []).map(tag => `${file}: ${tag}`))
  expect(tables.length).toBeGreaterThan(10)
  expect(tables.filter(tag => !tag.includes('aria-label='))).toEqual([])
})
