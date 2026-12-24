import type { DatabaseSync } from 'node:sqlite'
import { folderNameOriginKey, isTemporaryProjectPath, linkedOriginKey, projectOriginKey } from '../git-origin.js'

type Origins = { own_origin: string | null; folder_origin: string | null }

/** A repository can move or change origin without any usage rows changing.
 * Refresh path metadata even on a complete session-cache hit. */
export function indexReportOrigins(db: DatabaseSync) {
  const put = db.prepare(`INSERT INTO path_origins(path,linked_origin,own_origin,folder_origin,temporary)
    VALUES(?,?,?,?,?) ON CONFLICT(path) DO UPDATE SET linked_origin=excluded.linked_origin,
      own_origin=excluded.own_origin,folder_origin=excluded.folder_origin,temporary=excluded.temporary
    WHERE linked_origin IS NOT excluded.linked_origin OR own_origin IS NOT excluded.own_origin
      OR folder_origin IS NOT excluded.folder_origin OR temporary IS NOT excluded.temporary`)
  for (const path of reportPaths(db)) put.run(path, ...pathOrigins(path))
}

/** Every folder a report can name. */
export function reportPaths(db: DatabaseSync): string[] {
  return db
    .prepare(
      `SELECT path FROM report_projects UNION SELECT path FROM saved_day_projects WHERE path IS NOT NULL
    UNION SELECT path FROM saved_whole_day_projects WHERE path IS NOT NULL`,
    )
    .all()
    .map(({ path }) => String(path))
}

export function pathOrigins(path: string): [string | null, string | null, string | null, number] {
  return [linkedOriginKey(path), projectOriginKey(path), folderNameOriginKey(path), Number(isTemporaryProjectPath(path))]
}

export function originLookup(db: DatabaseSync) {
  const select = db.prepare('SELECT own_origin,folder_origin FROM path_origins WHERE path=?')
  const memo = new Map<string, Origins>()
  return (path: string, field: keyof Origins): string | null => {
    let row = memo.get(path)
    if (!row) {
      row = (select.get(path) as Origins | undefined) ?? { own_origin: null, folder_origin: null }
      memo.set(path, row)
    }
    return row[field]
  }
}
