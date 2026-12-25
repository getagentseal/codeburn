/// The first start, before any coding tool was used on this computer.

import { allProviderNames, providerDisplayName } from '../../providers/index.js'
import { dot, panel } from '../draw/parts.js'
import type { Area } from '../draw/screen.js'
import { textWidth } from '../draw/text.js'
import { makerTone } from '../draw/theme.js'
import type { Context } from '../panels/context.js'
import { invitePlans } from '../panels/plans.js'

const LEAST_TOOLS = 5

export function welcomePage(ctx: Context, area: Area): number {
  const { screen, plans } = ctx, isNarrow = area.w < 58, h = Math.min(plans.length ? 4 : isNarrow ? 9 : 8, area.h), room = panel(screen, { ...area, h }, 'orange', { title: 'Welcome' })
  screen.put(room.x, room.y, screen.cut('Use a coding tool once, then come back.', room.w), 'ink')
  if (room.h > 1) screen.put(room.x, room.y + 1, screen.cut(isNarrow ? 'Not found? See codeburn doctor.' : 'Looked for yours and not found? See codeburn doctor.', room.w), 'sub')
  if (!plans.length && room.h > 4) invitePlans(ctx, { ...room, y: room.y + 3, h: room.h - 3 })
  if (area.h - h >= LEAST_TOOLS) knownTools(ctx, { ...area, y: area.y + h, h: area.h - h })
  return 0
}

/// Every tool CodeBurn can read, so that nobody has to guess whether theirs is one.
function knownTools({ screen }: Context, area: Area): void {
  const names = [...new Set(allProviderNames().map(providerDisplayName))].sort((a, b) => a.localeCompare(b)), column = Math.max(...names.map(textWidth)) + 4
  const across = Math.max(1, Math.floor((area.w - 2) / column)), down = Math.min(area.h - 2, Math.ceil(names.length / across)), shown = names.length > across * down ? across * down - 1 : names.length
  const room = panel(screen, { ...area, h: down + 2 }, 'teal', { title: `Reads ${names.length} tools` })
  names.slice(0, shown).forEach((name, i) => {
    const x = room.x + Math.floor(i / down) * column, y = room.y + i % down
    screen.put(dot(screen, x, y, makerTone(name)), y, name, 'ink')
  })
  if (shown < names.length) screen.put(room.x + Math.floor(shown / down) * column + (screen.theme.maker('ink') ? 2 : 0), room.y + shown % down, `${names.length - shown} more`, 'sub')
}
