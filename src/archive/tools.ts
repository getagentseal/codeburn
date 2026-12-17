/// Tools whose status reads come from the archive. Every way in reads this one
/// set; a tool joins only once the equality runner proves its payloads.
export const ARCHIVED_TOOLS = new Set<string>([
  'claude', 'antigravity', 'copilot',
  'amp', 'command-code', 'mux', 'omp', 'openclaude', 'pi', 'qwen', 'zerostack',
  'cline', 'cline-cli', 'codebuff', 'codewhale', 'droid', 'dsh', 'ibm-bob', 'open-design',
  'gemini', 'grok', 'kimi', 'kiro', 'lingtai-tui', 'mistral-vibe',
  'crush', 'forge', 'goose', 'kilo-code', 'opencode', 'openclaw', 'zcode', 'zed',
  'devin', 'hermes', 'warp',
  'kimicode', 'quickdesk',
  'cursor', 'cursor-agent', 'grokbot',
  'codex',
])

/// Tools a notebook read reads live, as the old way does on every read: the Vercel AI Gateway report is a
/// network fetch with nothing on disk to store, so the read runs the same fetch and the notebook keeps none of it.
export const LIVE_TOOLS: ReadonlySet<string> = new Set(['vercel-gateway'])

/// Whether a provider filter reads from the archive: 'all' does, for the tools in the set and the live ones.
export function readsArchive(provider: string | undefined): boolean {
  return !provider || provider === 'all' || ARCHIVED_TOOLS.has(provider) || LIVE_TOOLS.has(provider)
}
