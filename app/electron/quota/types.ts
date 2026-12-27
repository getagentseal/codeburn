export type QuotaWindow = {
  label: string
  /** The label without its figures, set only where the label carries some. */
  name?: string
  percent: number
  resetsAt: string | null
  /** How long the limit counts before it starts again, where the service says. */
  windowSeconds?: number
}

export const FIVE_HOURS = 5 * 3600
export const WEEK = 7 * 86_400

export type QuotaProvider = {
  provider: 'claude' | 'codex' | 'gemini' | 'copilot' | 'antigravity' | 'kimi' | 'zcode' | 'grokbot'
  /** `keychainUnchecked` is darwin-only and distinct from `disconnected`: no
   *  credential file was found and the keychain has NOT been looked at yet
   *  (a keychain read raises a one-time macOS dialog, so only a user-initiated
   *  forced refresh does one). It means "we do not know", not "logged out". */
  connection: 'connected' | 'disconnected' | 'keychainUnchecked' | 'accessDenied' | 'loading' | 'stale' | 'transientFailure' | 'terminalFailure'
  primary: QuotaWindow | null
  details: QuotaWindow[]
  planLabel: string | null
  footerLines: string[]
  /** Set when the provider is in a 429 backoff window (rate limited by the
   *  upstream quota endpoint), so the UI can say so honestly instead of the
   *  generic "waiting" copy. */
  rateLimited?: boolean
  /** Set when the failure is an authentication expiry the user can fix by
   *  (re)connecting — a 401/403 from the quota endpoint or an expired token —
   *  as opposed to a genuinely terminal state (retired tier, no allowance). The
   *  UI shows the Connect affordance only when this is set. On `disconnected`:
   *  the tool itself said it is signed out, so an earlier reading is not kept. */
  connectable?: boolean
  /** When the service gave these numbers, which outlive a reading that fails. */
  readAt?: number
  /** A part of the answer did not arrive, so it is not in the limit history. */
  partial?: true
}

export type ProviderName = QuotaProvider['provider']

