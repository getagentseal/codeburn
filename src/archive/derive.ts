import type { DatabaseSync } from 'node:sqlite'
import { factTables, type FactTable } from './schema.js'

// Only an empty provider can assign ownership in one pass over discovery order.
export class DiscoveryClaims {
  private remaining = 64 * 1024 * 1024
  private readonly owners = Object.fromEntries(factTables.map(table => [table, new Set<string>()]))
  private readonly sourceCalls = new Map<string, number>()

  startSource() {
    this.sourceCalls.clear()
  }

  replace(group: string) {
    const counted = this.sourceCalls.get(group)
    if (counted) this.owners.calls.delete(group)
    return counted !== undefined
  }

  claim(table: FactTable, id: string | null) {
    if (id === null) return 1
    // Allow two bytes per code unit and overhead for both hash tables.
    this.remaining -= 2 * id.length + 128
    const owners = this.owners[table]
    const counted = Number(!owners.has(id))
    owners.add(id)
    if (table === 'calls' && !this.sourceCalls.has(id)) this.sourceCalls.set(id, counted)
    return counted
  }

  get exhausted() {
    return this.remaining <= 0
  }
}

function identity(table: FactTable) {
  return table === 'calls' ? 'group_id' : 'event_id'
}

/// With `insertTriggers` false the caller records its own inserts (`InsertLog`): a row trigger on an insert costs
/// several times the insert.
export function trackChanges(db: DatabaseSync, insertTriggers = true) {
  db.exec(`
    CREATE TEMP TABLE prior_frames AS SELECT max(id) AS last FROM frames;
    CREATE TEMP TABLE replaced_groups (
      source_id INTEGER, group_id TEXT, PRIMARY KEY (source_id, group_id)
    ) WITHOUT ROWID;
    CREATE TEMP TRIGGER stream_replaced AFTER DELETE ON calls
    WHEN OLD.group_id IS NOT NULL AND OLD.frame_id <= (SELECT last FROM prior_frames) BEGIN
      INSERT OR IGNORE INTO replaced_groups VALUES (OLD.source_id, OLD.group_id);
    END;
    CREATE TEMP TABLE changed_owners (id INTEGER PRIMARY KEY);
    CREATE TEMP TRIGGER owner_changed AFTER UPDATE OF counted ON calls BEGIN
      INSERT OR IGNORE INTO changed_owners VALUES (NEW.source_id);
      -- A losing copy also names its winner, even if its own count stayed zero.
      INSERT OR IGNORE INTO changed_owners
        SELECT source_id FROM calls WHERE provider=NEW.provider AND group_id=NEW.group_id
          AND NEW.frame_id <= (SELECT last FROM prior_frames);
    END;
    CREATE TEMP TABLE changed_days (provider TEXT, date TEXT, PRIMARY KEY (provider, date)) WITHOUT ROWID;
    CREATE TEMP TABLE changed_events (
      kind TEXT, provider TEXT, event_id TEXT,
      PRIMARY KEY (kind, provider, event_id)
    ) WITHOUT ROWID;
    ${factTables.map(table => (insertTriggers ? ['INSERT', 'DELETE'] : ['DELETE']).map(operation => {
      const row = operation === 'INSERT' ? 'NEW' : 'OLD'
      const id = `${row}.${identity(table)}`
      return `
        CREATE TEMP TRIGGER ${table}_${operation} AFTER ${operation} ON ${table}
        WHEN ${id} IS NOT NULL
        BEGIN
          INSERT OR IGNORE INTO changed_events (kind, provider, event_id) VALUES ('${table}', ${row}.provider, ${id});
        END;`
    }).join('')).join('')}
    ${insertTriggers ? `CREATE TEMP TRIGGER call_added AFTER INSERT ON calls WHEN NEW.date IS NOT NULL BEGIN
      INSERT OR IGNORE INTO changed_days (provider, date) VALUES (NEW.provider, NEW.date);
    END;` : ''}
    CREATE TEMP TRIGGER call_removed AFTER DELETE ON calls WHEN OLD.date IS NOT NULL BEGIN
      INSERT OR IGNORE INTO changed_days (provider, date) VALUES (OLD.provider, OLD.date);
    END;
    CREATE TEMP TRIGGER call_moved AFTER UPDATE OF counted ON calls WHEN NEW.date IS NOT NULL BEGIN
      INSERT OR IGNORE INTO changed_days (provider, date) VALUES (NEW.provider, NEW.date);
    END;
  `)
}

/** Ranks every copy of the identities in question by discovery order; the first copy counts. */
export function ownershipSql(table: FactTable, fresh: boolean, reordered: boolean) {
  const key = identity(table)
  // On the first build the default is correct for every unique ID. On
  // reorder even untouched files can trade ownership.
  const affected = `
    SELECT provider, ${key} FROM ${table}
    WHERE ${key} IS NOT NULL AND ($provider IS NULL OR provider=$provider)
    GROUP BY provider, ${key} HAVING count(*) > 1`
  // A step's changed identities are few: start from them, or the planner scans the provider's rows.
  const from = reordered ? `${table} f JOIN sources s ON f.source_id=s.id
      WHERE f.${key} IS NOT NULL AND ($provider IS NULL OR f.provider=$provider)`
    : fresh ? `${table} f JOIN sources s ON f.source_id=s.id WHERE (f.provider, f.${key}) IN (${affected})`
    : `changed_events c CROSS JOIN ${table} f ON f.provider=c.provider AND f.${key}=c.event_id
      JOIN sources s ON f.source_id=s.id WHERE c.kind=$kind AND ($provider IS NULL OR c.provider=$provider)`
  return `
    WITH ownership AS (
      SELECT f.rowid AS id, rank() OVER (
        PARTITION BY f.provider, f.${key}
        ORDER BY s.ordinal, s.id, f.frame_id, f.position${table === 'calls' ? '' : ', f.rowid'}
      ) = 1 AS winner
      FROM ${from}
    )
    UPDATE ${table} SET counted = winner FROM ownership
    WHERE ${table}.rowid = ownership.id AND counted <> winner;
  `
}

export function derive(db: DatabaseSync, fresh: boolean, reordered = false, provider?: string): number {
  for (const table of factTables) {
    const statement = db.prepare(ownershipSql(table, fresh, reordered))
    statement.run(fresh || reordered ? { provider: provider ?? null } : { provider: provider ?? null, kind: table })
  }
  return updateDays(db, fresh, provider)
}

export function updateDays(db: DatabaseSync, fresh: boolean, provider?: string) {
  if (!fresh) db.prepare('DELETE FROM days WHERE (provider, date) IN (SELECT provider, date FROM changed_days) AND ($provider IS NULL OR provider=$provider)').run({ provider: provider ?? null })
  const result = db.prepare(`
    INSERT INTO days (provider, date, calls, cost, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens)
    SELECT provider, date, sum(weight), sum(cost), total(input_tokens), total(output_tokens),
           total(cache_read_tokens), total(cache_write_tokens)
    FROM calls WHERE counted = 1 AND ($provider IS NULL OR provider=$provider)
      AND ${fresh ? 'date IS NOT NULL' : '(provider, date) IN (SELECT provider, date FROM changed_days)'} GROUP BY date, provider
  `).run({ provider: provider ?? null })
  return Number(result.changes)
}
