import type { SQLInputValue, SQLOutputValue, StatementSync } from 'node:sqlite'

const reading = new Set<StatementSync>()

/** The rows of a statement, one at a time. Node 22.15 throws away a statement nothing holds although its rows are still
 * being read ("statement has been finalized"), and a name in the function that reads them does not always hold it. */
export function* each(statement: StatementSync, ...values: Array<SQLInputValue | Record<string, SQLInputValue>>): Generator<Record<string, SQLOutputValue>, void> {
  reading.add(statement)
  try { yield* statement.iterate(...values as SQLInputValue[]) } finally { reading.delete(statement) }
}
