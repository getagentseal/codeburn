// Env vars that change what a provider discovers or how its sessions parse.
// computeEnvFingerprint hashes exactly these to decide when a provider's cache
// section is stale; a var read by the provider but missing here means changing
// it serves the old section silently, reporting nothing from the new root.
// One read in src/providers/ is deliberately absent: CODEBURN_VERBOSE
// (sqlite-session-parser.ts:276) only changes logging verbosity, never parsed
// output.
//
// Copilot is deliberately NOT declared here. Declaring any CODEBURN_COPILOT_*
// var would change its fingerprint, and on a fingerprint change
// getOrCreateProviderSection (src/parser.ts:2650) keeps only the cached
// entries whose source path no longer exists — but copilot's OTel discovery
// returns one source per DB file ({ path: dbPath }, src/providers/copilot.ts:1935)
// and that DB keeps existing, so its cached entry would be dropped and
// re-parsed, destroying conversations Copilot has since pruned from the DB
// that only the cache still holds (see DURABLE_PROVIDER_NAMES in session-cache.ts). Do not
// "complete" the map for copilot until the durable carry-forward learns to
// merge instead of drop.
//
// CODEBURN_COPILOT_SESSION_STORE_DB is covered by that ruling too, and needs
// no exception: repointing it cannot serve stale data. Copilot's
// rollup-vs-store reconciliation runs at SERVE time over the cached serve set
// (parseProviderSources), never against a discovery-time snapshot, so a
// repointed path is simply a new source parsed on sight while the old path's
// cached rows persist as durable orphans contributing exactly what they
// always did. There is no cross-file dependency for the fingerprint to catch,
// so declaring it would buy nothing and cost the durable-history loss above.
//
// CODEBURN_WSL (src/wsl.ts) is also deliberately absent, for claude and codex
// alike. It is a live read policy, not parsed content: active roots add paths;
// stopped roots retain historical WSL rows without touching their UNC share;
// and active-root deletions are reconciled explicitly by src/parser.ts.
// `off` disables discovery/UNC access while leaving that retained history
// readable. Hashing the policy here would instead discard the rows that make a
// shutdown/restart cycle lossless and force a full 9P re-parse after re-enable.
export const PROVIDER_ENV_VARS: Record<string, string[]> = {
  amp: ['AMP_DATA_DIR'],
  claude: ['CLAUDE_CONFIG_DIRS', 'CLAUDE_CONFIG_DIR', 'CODEBURN_DESKTOP_SESSIONS_DIR', 'APPDATA', 'LOCALAPPDATA'],
  'cline-cli': ['CLINE_SESSION_DATA_DIR', 'CLINE_DATA_DIR', 'CLINE_DIR'],
  codebuff: ['CODEBUFF_DATA_DIR'],
  codewhale: ['CODEWHALE_HOME'],
  'command-code': ['CODEBURN_COMMANDCODE_DIR'],
  codex: ['CODEX_HOME'],
  hermes: ['HERMES_HOME', 'LOCALAPPDATA'],
  'lingtai-tui': ['LINGTAI_HOME', 'LINGTAI_TUI_HOME', 'LINGTAI_TUI_GLOBAL_DIR'],
  droid: ['FACTORY_DIR'],
  dsh: ['DSH_HOME'],
  cursor: ['CODEBURN_CURSOR_MAX_BUBBLES', 'APPDATA', 'XDG_CONFIG_HOME'],
  // XDG_DATA_HOME is stale here (cursor-agent never reads it) but deliberately
  // kept: removing it would force a re-parse to fix nothing.
  'cursor-agent': ['XDG_DATA_HOME'],
  'open-design': ['CODEBURN_OPEN_DESIGN_DIR', 'APPDATA'],
  openclaude: ['CODEBURN_OPENCLAUDE_DIR'],
  opencode: ['XDG_DATA_HOME', 'OPENCODE_DATA_DIR', 'OPENCODE_DB_PREFIX'],
  goose: ['XDG_DATA_HOME', 'GOOSE_PATH_ROOT'],
  grok: ['GROK_HOME'],
  grokbot: ['CODEBURN_GROKBOT_DIR', 'APPDATA'],
  crush: ['XDG_DATA_HOME', 'CRUSH_GLOBAL_DATA', 'LOCALAPPDATA'],
  warp: ['WARP_DB_PATH', 'XDG_STATE_HOME', 'LOCALAPPDATA'],
  antigravity: ['APPDATA', 'CODEBURN_CACHE_DIR'],
  'kilo-code': ['XDG_DATA_HOME'],
  kimi: ['KIMI_SHARE_DIR', 'KIMI_MODEL_NAME'],
  kiro: ['KIRO_HOME'],
  'mistral-vibe': ['VIBE_HOME'],
  mux: ['MUX_ROOT', 'CODEBURN_MUX_DIR'],
  qwen: ['QWEN_DATA_DIR'],
  qwenpaw: ['QWENPAW_WORKING_DIR', 'COPAW_WORKING_DIR', 'QWENPAW_TOKEN_USAGE_FILE'],
  'ibm-bob': ['XDG_CONFIG_HOME', 'APPDATA'],
  quickdesk: ['QUICKWORK_HOME'],
  kimicode: ['KIMI_CODE_HOME'],
  pi: ['PI_CODING_AGENT_DIR', 'PI_CODING_AGENT_SESSION_DIR'],
  zerostack: ['ZS_DATA_DIR', 'XDG_DATA_HOME'],
  // The gateway credential is a deliberate user override and MUST move the
  // fingerprint: a read-only refresh (the refresh-lock fallback) serves the
  // cached report straight from the section (parser.ts:2875 seeds servedSources
  // before the network re-fetch at parser.ts:2888, which only runs when
  // !readOnly), so an undeclared credential would keep serving the previous
  // account's usage after a swap — the exact #920 defect.
  'vercel-gateway': ['AI_GATEWAY_API_KEY', 'VERCEL_OIDC_TOKEN'],
}
