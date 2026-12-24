import { CODEX_CACHE_VERSION } from '../codex-cache.js'
import { PROVIDER_ID_RULES, PROVIDER_PARSE_VERSIONS } from '../session-cache.js'

/** The reader that makes a tool's calls in this build, as the table parsers names it. */
export function parserOf(tool: string): { version: string; idRule: number } {
  const version = PROVIDER_PARSE_VERSIONS[tool] ?? 'base'
  return {
    // Codex has a second number, for the results its parser saves on its own.
    version: tool === 'codex' ? `${version}, results ${CODEX_CACHE_VERSION}` : version,
    idRule: PROVIDER_ID_RULES[tool] ?? 1,
  }
}
