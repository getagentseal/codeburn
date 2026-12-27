/// What this terminal can show, and what was chosen before: the color set, and dollars or tokens.

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { release } from 'node:os'
import { join } from 'node:path'
import chalk from 'chalk'
import { getConfigDir } from '../../config.js'
import { type Characters, FULL_CHARACTERS, PLAIN_CHARACTERS } from '../draw/screen.js'
import { type ColorDepth, type Look, THEMES, type ThemeId } from '../draw/theme.js'
import { PANELS, type State } from '../state.js'

type Env = Record<string, string | undefined>

export function colorDepth(env: Env = process.env, level: number = chalk.level): ColorDepth {
  if (env['NO_COLOR']) return 'none'
  return (['none', '16', '256', 'full'] as const)[level] ?? 'none'
}

/// The first Windows 11 that opens every command line in Windows Terminal. It does not set WT_SESSION in those it opens itself.
const TERMINAL_BY_DEFAULT = 22621

/// Windows Terminal and the common editors draw everything; the old console and other languages than UTF-8 do not.
export function characters(env: Env = process.env, platform: string = process.platform, version: string = release()): Characters {
  if (platform === 'win32') return env['WT_SESSION'] || env['TERM_PROGRAM'] || env['ConEmuANSI'] || Number(version.split('.')[2]) >= TERMINAL_BY_DEFAULT ? FULL_CHARACTERS : PLAIN_CHARACTERS
  const language = env['LC_ALL'] || env['LC_CTYPE'] || env['LANG'] || ''
  return env['TERM'] === 'linux' || (language !== '' && !/utf-?8/i.test(language)) ? PLAIN_CHARACTERS : FULL_CHARACTERS
}

/// Some terminals say in a variable whether they are light, as "text;background" in their own 16 colors.
export function lookFromEnv(env: Env = process.env): Look | null {
  const back = env['COLORFGBG']?.split(';').at(-1)
  if (!back || !/^\d+$/.test(back)) return null
  return Number(back) === 7 || Number(back) === 15 ? 'light' : 'dark'
}

const settingsPath = (): string => join(getConfigDir(), 'terminal.json')

export type Choices = Pick<State, 'theme' | 'unit' | 'hidden'>

export async function savedChoices(): Promise<Choices> {
  try {
    const { theme, unit, hidden } = JSON.parse(await readFile(settingsPath(), 'utf8')) as { theme?: string; unit?: string; hidden?: unknown }
    return { theme: theme && Object.hasOwn(THEMES, theme) ? theme as ThemeId : 'ember', unit: unit === 'tokens' ? 'tokens' : 'cost', hidden: Array.isArray(hidden) ? PANELS.filter(panel => hidden.includes(panel)) : [] }
  } catch { /* nothing chosen yet */ }
  return { theme: 'ember', unit: 'cost', hidden: [] }
}

export async function saveChoices({ theme, unit, hidden }: Choices): Promise<void> {
  await mkdir(getConfigDir(), { recursive: true })
  await writeFile(settingsPath(), `${JSON.stringify({ theme, unit, hidden }, null, 2)}\n`)
}
