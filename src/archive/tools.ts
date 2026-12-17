/// Tools whose status reads come from the archive. Every way in reads this one
/// set; a tool joins only once the equality runner proves its payloads.
export const ARCHIVED_TOOLS = new Set<string>([
  'claude', 'antigravity', 'copilot',
  'amp', 'command-code', 'mux', 'omp', 'openclaude', 'pi', 'qwen', 'zerostack',
])

/// Whether a provider filter reads from the archive: 'all' does, for the tools in the set.
export function readsArchive(provider: string | undefined): boolean {
  return !provider || provider === 'all' || ARCHIVED_TOOLS.has(provider)
}
