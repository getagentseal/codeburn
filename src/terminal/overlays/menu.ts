/// The short menus: time, more pages, colors, tools, what the Overview shows and the two compared models.

import { getShortModelName } from '../../models.js'
import { comparedModels } from '../data/data.js'
import { panel } from '../draw/parts.js'
import { textWidth } from '../draw/text.js'
import { THEME_IDS, THEMES } from '../draw/theme.js'
import { type Context, nameOfPeriod, onlyTool, shownPeriod } from '../panels/context.js'
import { SPLIT_TITLES } from '../panels/splits.js'
import { measureTitle } from '../panels/work.js'
import { type Action, type MenuId, type PanelId, PANELS, PERIODS } from '../state.js'
import { coverPage } from './box.js'

export const MENU_LIST = 'menu'
type Choice = { name: string; action: Action; chosen: boolean; tip?: string; isFaint?: boolean }

const panelName = (id: PanelId): string => {
  switch (id) {
    case 'chart': return 'Cost over time'
    case 'plans': return 'Plans'
    case 'sessions': return 'Sessions'
    case 'project': case 'model': case 'work': case 'tool': return SPLIT_TITLES[id]
    default: return measureTitle(id)
  }
}

export function menuChoices(ctx: Context, menu: MenuId): Choice[] {
  const { state, data, screen } = ctx
  switch (menu) {
    case 'period': return [...(data.scope.custom ? ['custom' as const] : []), ...PERIODS].map(id => ({ name: nameOfPeriod(ctx, id), action: { do: 'period', period: id }, chosen: state.period === id }))
    case 'more': return (['optimize', 'compare'] as const).map(page => ({ name: page === 'optimize' ? 'Optimize' : 'Compare', action: { do: 'go', page }, chosen: state.page === page }))
    case 'theme': return screen.coarse
      ? [{ name: 'Color sets need a terminal with more colors', action: { do: 'close' }, chosen: false }]
      : THEME_IDS.map(id => ({ name: THEMES[id].name, action: { do: 'theme', theme: id }, chosen: state.theme === id }))
    case 'tool': {
      const { tool: chosen, ...rest } = state.filter, onSessions = state.page === 'sessions'
      const show = (tool?: string): Action => onSessions ? { do: 'filter', filter: tool ? { ...rest, tool } : rest, bucket: state.bucket } : { do: 'go', page: 'sessions', filter: tool ? { tool } : {} }
      const period = shownPeriod(ctx)
      // A session without a cost and without tokens is in no row of the split.
      const used = [...new Set([...period?.rows.tool ?? [], ...period?.sessionList.map(({ tool, toolKey }) => ({ name: tool, key: toolKey })) ?? []].flatMap(row => row.name && row.key && row.key !== data.scope.provider ? [row.name] : []))]
      return [
        { name: onlyTool(ctx) ?? 'All tools', action: show(), chosen: onSessions && !chosen },
        ...used.map(name => ({ name, action: show(name), chosen: chosen === name })),
        ...otherTools(ctx, used).map((name): Choice => ({ name, action: { do: 'go', page: 'sessions', period: 'lifetime', filter: { tool: name } }, chosen: false, tip: `${name}, not used in this time. Opens all of its sessions`, isFaint: true })),
      ]
    }
    case 'panels': return [
      ...PANELS.map((id): Choice => {
        const isHidden = state.hidden.includes(id), name = panelName(id)
        return { name, action: { do: 'hide', hidden: PANELS.filter(other => other === id ? !isHidden : state.hidden.includes(other)) }, chosen: !isHidden, tip: `${isHidden ? 'Show' : 'Hide'} ${name}`, isFaint: isHidden }
      }),
      { name: 'Show all', action: { do: 'hide', hidden: [] }, chosen: !state.hidden.length },
    ]
    case 'left': case 'right': {
      const pair = comparedModels(state, data), other = pair?.[menu === 'left' ? 1 : 0].model, own = pair?.[menu === 'left' ? 0 : 1].model
      return [...data.models ?? []].sort((a, b) => b.editTurns - a.editTurns).filter(model => model.model !== other).map(({ model }) => ({ name: getShortModelName(model), action: { do: 'compare', side: menu, model }, chosen: model === own }))
    }
  }
}

/// Tools used at another time. Until all of the past is read, the ones with files on this computer stand in for it.
function otherTools({ data }: Context, used: string[]): string[] {
  if (data.scope.provider !== 'all' || data.scope.custom) return []
  const { lifetime } = data.periods, periods = lifetime ? [lifetime] : Object.values(data.periods)
  const names = periods.flatMap(period => [...period.rows.tool.flatMap(row => row.name && row.key ? [row.name] : []), ...(lifetime ? [] : period.toolsFound.map(tool => tool.name))])
  return [...new Set(names)].filter(name => !used.includes(name)).sort((a, b) => a.localeCompare(b))
}

/// Where each menu hangs: below what opened it.
function place({ screen, state }: Context, menu: MenuId, w: number, h: number): { x: number; y: number } {
  const { width, height } = screen, top = height >= 30 ? 1 : 0
  switch (menu) {
    case 'period': return { x: width - w, y: 1 }
    case 'more': return { x: 38, y: 1 }
    case 'theme': case 'panels': return { x: width - w - 1, y: height - 1 - h }
    case 'tool': return state.page === 'sessions' ? { x: 32, y: 3 + top } : { x: width - w - 1, y: height - 1 - h }
    case 'left': return { x: Math.floor(width / 2) - 11 - w, y: 4 + top }
    case 'right': return { x: Math.floor(width / 2) + 11, y: 4 + top }
  }
}

export function menuBox(ctx: Context, menu: MenuId): void {
  const { screen, state } = ctx, choices = menuChoices(ctx, menu), w = Math.min(screen.width, Math.max(12, ...choices.map(choice => textWidth(choice.name))) + 7), h = Math.min(screen.height - 1, choices.length + 2)
  const wanted = place(ctx, menu, w, h), area = { x: Math.max(0, Math.min(wanted.x, screen.width - w)), y: Math.max(0, Math.min(wanted.y, screen.height - 1 - h)), w, h }
  coverPage(screen)
  screen.click(area, null, '', { glow: 'none' })
  const room = panel(screen, area, 'orange', { surface: 'chip' }), last = choices.length - room.h, top = Math.max(0, Math.min(state.scroll[MENU_LIST] ?? 0, last))
  choices.slice(top, top + room.h).forEach(({ name, action, chosen, tip, isFaint }, i) => {
    if (chosen) screen.put(room.x, room.y + i, screen.chars.dot, 'orange')
    screen.put(room.x + 2, room.y + i, screen.cut(name, room.w - 2), isFaint ? 'sub' : 'ink', { bold: chosen })
    screen.click({ x: area.x + 1, y: room.y + i, w: w - 2, h: 1 }, action, tip ?? name, { row: { list: MENU_LIST, id: String(top + i), chosen } })
  })
  screen.wheels.push({ ...area, list: MENU_LIST, top, last: Math.max(0, last), page: room.h, ids: choices.map((_, i) => String(i)) })
}
