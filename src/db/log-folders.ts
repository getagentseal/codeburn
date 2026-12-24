import { createHash } from 'node:crypto'
import { delimiter, isAbsolute } from 'node:path'
import { PROVIDER_ENV_VARS } from '../session-cache.js'

const { 'vercel-gateway': _keys, ...tools } = PROVIDER_ENV_VARS
const NAMES_FOLDER = /(_DIRS?|_HOME|_ROOT|_PATH|_DB|DATA)$/
const NAMES = [...new Set(Object.values(tools).flat())].sort()

/** One mark for the settings that say where the logs of all tools are. Two programs on one machine can have different ones: an editor
 * started from a terminal has its CODEX_HOME, the app started from the Dock has not. Copilot's and WSL's are left out of the marks of the
 * tools for the sake of the session cache (src/session-cache.ts), not because they name no folder. */
export function logFolders(): string {
  const more = Object.keys(process.env).filter(name => name.startsWith('CODEBURN_COPILOT_') || name === 'CODEBURN_WSL').sort()
  const values = [...NAMES, ...more].map(name => [name, process.env[name] ?? ''] as const)
  // A folder named from where the program was started is another one for a program started elsewhere.
  const fromHere = values.some(([name, value]) => NAMES_FOLDER.test(name) && value.split(delimiter).map(part => part.trim()).some(part => part && !isAbsolute(part) && !part.startsWith('~')))
  return createHash('sha256').update(JSON.stringify(fromHere ? [...values, ['', process.cwd()]] : values)).digest('hex')
}
