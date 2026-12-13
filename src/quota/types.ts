export type QuotaWindow = {
  label: string
  percent: number
  resetsAt: string | null
}

export type QuotaProvider = {
  provider: 'claude' | 'codex' | 'gemini' | 'copilot' | 'antigravity' | 'kimi' | 'cursor' | 'zai' | 'zcode' | 'grok' | 'grokbot' | 'clinepass' | 'devin' | 'commandcode'
  connection: 'connected' | 'disconnected' | 'accessDenied' | 'loading' | 'stale' | 'transientFailure' | 'terminalFailure'
  primary: QuotaWindow | null
  details: QuotaWindow[]
  planLabel: string | null
  footerLines: string[]
  /** Set when the provider is in a 429 backoff window (rate limited by the
   *  upstream quota endpoint), so the UI can say so honestly instead of the
   *  generic "waiting" copy. */
  rateLimited?: boolean
  /** The server turned down a login that has not expired. */
  unauthorized?: boolean
  /** The stored login is past its expiry, so only signing in again can clear
   *  the failure; waiting out a backoff never will. */
  loginExpired?: boolean
  /** Facts that belong in `codeburn quota` output, not only in a hover card:
   *  a `footerLines` entry is a detail panel row, a note is printed under the
   *  provider's windows in the table and carried in `--format json`. */
  notes?: string[]
  /** Why there is no reading, where the connection state alone cannot say it. */
  reason?: 'appNotRunning' | 'unreadableAnswer' | 'requestRefused' | 'unavailable'
  /** Set on an Antigravity reading from the CLI; a live local-server row has none. */
  source?: 'cli' | 'local'
}

export type ProviderName = QuotaProvider['provider']

/** A saved login that is there but does not parse. Not an answer from the tool, so never "could not understand". */
export class DamagedLogin extends Error {}

// Footers whose line already tells the person what to do; `codeburn quota` prints those as they are.
// Tagged where the reader writes the line, and kept off the array itself so equality checks are unchanged.
const stepFooters = new WeakSet<string[]>()

export function stepFooter(lines: string[]): string[] {
  stepFooters.add(lines)
  return lines
}

export function footerHasStep(lines: string[]): boolean {
  return stepFooters.has(lines)
}

