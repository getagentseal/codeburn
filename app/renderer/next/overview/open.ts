import { branchFilters, categoryFilters, modelFilters, projectFilters, unionFilters, type InvestigationFilters } from '../../lib/investigation'
import type { OverviewBlock } from '../../lib/types'
import type { Section } from '../../pages'
import type { SettingsPane } from '../../sections/Settings'
import type { SplitBy } from './story'

/** Where the parts of the page lead. Undefined where this window has no such place. */
export type Ways = {
  sessions: (filters: InvestigationFilters, sessionId?: string) => void
  day: (day: string) => void
  tool?: (id: string) => void
  project?: (project: { name: string; path: string; label: string }) => void
  account?: (id: string) => void
  go: (section: Section, pane?: SettingsPane) => void
}

/** What a click on a name does: a tool or project filters the page, anything else
 *  opens its sessions. */
export function wayTo(by: SplitBy, row: OverviewBlock['splits'][SplitBy]['rows'][number] | undefined, ways: Ways): { open: () => void; filters: boolean } | undefined {
  // A name that is gone in these days would open an empty list.
  if (!row || row.name === null || !(row.cost > 0 || row.tokens)) return undefined
  const { name } = row
  const key = row.key ?? name
  const sessions = (filters: InvestigationFilters) => ({ open: () => ways.sessions(filters), filters: false })
  if (by === 'model') return sessions(modelFilters([name]))
  if (by === 'work') return sessions(categoryFilters(key))
  if (by === 'branch') return row.folders?.length ? sessions(row.folders.map(folder => branchFilters(folder, name)).reduce(unionFilters)) : undefined
  if (by === 'tool') return ways.tool && { open: () => ways.tool!(key), filters: true }
  if (!ways.project) return sessions(projectFilters(key))
  return key.startsWith('/') || key.startsWith('@') || /^[a-zA-Z]:/.test(key) ? { open: () => ways.project!({ name, path: key, label: name }), filters: true } : undefined
}
