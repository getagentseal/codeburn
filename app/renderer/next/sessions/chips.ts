import { filterChips } from '../../components/FilterChips'
import { shortenProjectPath } from '../../lib/format'
import { type BranchFilter, filterChipKey, type InvestigationFilters, type SessionFilter, withoutFilterValue } from '../../lib/investigation'
import { placeNames } from '../compare/days'
import { longDay } from '../text'

type Chip = { id: string; name: string; remove: () => void }

export const pullName = (url: string) => url.replace(/^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+).*$/, '$1/$2#$3')

/** What the list is limited to by a click on another page. */
export function chosenChips(filters: InvestigationFilters, onFilters: (filters: InvestigationFilters) => void, toolName: (id: string) => string, workName: (key: string) => string): Chip[] {
  const places = placeNames(filters.projects, shortenProjectPath)
  return filterChips(filters).map(({ dimension, value }) => {
    const text = typeof value === 'string' ? value : ''
    const name = dimension === 'branches' ? `${shortenProjectPath((value as BranchFilter).project, 1)}, ${(value as BranchFilter).branch}`
      : dimension === 'sessions' ? `${toolName((value as SessionFilter).provider)}, ${(value as SessionFilter).sessionId.slice(0, 8)}`
        : dimension === 'days' ? longDay(text)
          : dimension === 'providers' ? toolName(text)
            : dimension === 'projects' ? places.get(text)!
              : dimension === 'categories' ? workName(text)
                : dimension === 'prs' ? pullName(text) : text
    return { id: `${dimension}\0${filterChipKey(dimension, value)}`, name, remove: () => onFilters(withoutFilterValue(filters, dimension, value)) }
  })
}
