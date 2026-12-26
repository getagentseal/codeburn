/// The tools the popover has a tab for.

import { t } from './i18n'
import { isTight } from './limits'
import type { MenubarPayload } from './payload'
import { tabSummary, type QuotaState } from './quota'

export const ALL_TOOLS = 'all'

type Detail = NonNullable<MenubarPayload['current']['providerDetails']>[number]

/// Some tools report that they were used, but not how much.
export const isActive = (tool: Detail): boolean => tool.hasUsage ?? (tool.cost > 0 || (tool.calls ?? 0) > 0)

export type Tool = { id: string; name: string; cost: number; estimatedCost?: number }

/// All first, then the tools with usage in this period, the dearest first. A tool near a limit
/// is always there: it is what colors the flame in the tray. With a tool chosen All stays, as the
/// way back from a period without that tool.
export function toolsOf(payload: MenubarPayload | null, selected: string, quota: QuotaState): Tool[] {
  if (!payload) return []
  const tools = (payload.current.providerDetails ?? [])
    .filter(tool => {
      const summary = tabSummary(quota, tool.id)
      return isActive(tool) || tool.id === selected || (summary && isTight(summary, quota.fetchedAt))
    })
    .map(tool => ({ id: tool.id, name: tool.label, cost: tool.cost, estimatedCost: tool.estimatedCostUSD }))
    .sort((a, b) => b.cost - a.cost || a.name.localeCompare(b.name))
  return tools.length === 0 && selected === ALL_TOOLS ? [] : [{ id: ALL_TOOLS, name: t('All'), cost: payload.current.cost }, ...tools]
}
