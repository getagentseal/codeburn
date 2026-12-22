// Cursor became Grok Build on 2026-11-30. Each reader keeps its own id in the
// saved data, prices and plans; everything shown to a person is one tool.
const GROK_BUILD_READERS: readonly string[] = ['grok', 'cursor', 'cursor-agent']

/** The tool a provider id is shown and filtered as. */
export function toolOf(provider: string): string {
  return GROK_BUILD_READERS.includes(provider) ? 'grok' : provider
}

/** The provider ids whose usage a `--provider` filter covers. */
export function readersOf(provider: string): readonly string[] {
  return provider === 'grok' ? GROK_BUILD_READERS : [provider]
}
