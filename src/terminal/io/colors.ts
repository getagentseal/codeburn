/// What this terminal can show, and the color set chosen before.

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import chalk from 'chalk'
import { getConfigDir } from '../../config.js'
import { type Characters, FULL_CHARACTERS, PLAIN_CHARACTERS } from '../draw/screen.js'
import { type ColorDepth, type Look, THEMES, type ThemeId } from '../draw/theme.js'

type Env = Record<string, string | undefined>

export function colorDepth(env: Env = process.env, level: number = chalk.level): ColorDepth {
  if (env['NO_COLOR']) return 'none'
  return (['none', '16', '256', 'full'] as const)[level] ?? 'none'
}

/// Windows Terminal and the common editors draw everything; the old console and other languages than UTF-8 do not.
export function characters(env: Env = process.env, platform: string = process.platform): Characters {
  if (platform === 'win32') return env['WT_SESSION'] || env['TERM_PROGRAM'] || env['ConEmuANSI'] ? FULL_CHARACTERS : PLAIN_CHARACTERS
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

export async function savedTheme(): Promise<ThemeId> {
  try {
    const { theme } = JSON.parse(await readFile(settingsPath(), 'utf8')) as { theme?: string }
    if (theme && Object.hasOwn(THEMES, theme)) return theme as ThemeId
  } catch { /* nothing chosen yet */ }
  return 'ember'
}

export async function saveTheme(theme: ThemeId): Promise<void> {
  await mkdir(getConfigDir(), { recursive: true })
  await writeFile(settingsPath(), `${JSON.stringify({ theme }, null, 2)}\n`)
}
