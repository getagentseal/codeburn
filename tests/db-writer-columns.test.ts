import { createRequire } from 'node:module'

import { expect, it } from 'vitest'

import { DB_TABLES } from '../src/db-schema.js'
import { CALL_COLUMNS, TOOL_COLUMNS } from '../src/db-writer.js'

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')

// These rows are bound by place, so a column the writer does not name would stay empty without an error.
it('writes every column of a call and of a tool step, but for the ones nothing fills yet', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(DB_TABLES)
    const columns = (table: string) => db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all().map(row => String(row['name'])).sort()
    expect([...CALL_COLUMNS, 'id', 'weight', 'in_progress', 'tokens_estimated', 'price_key'].sort()).toEqual(columns('calls'))
    expect([...TOOL_COLUMNS, 'id', 'call_id', 'native_id'].sort()).toEqual(columns('tool_calls'))
  } finally { db.close() }
})
