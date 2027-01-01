import { describe, expect, it } from 'vitest'

import { PROVIDER_PARSE_VERSIONS } from '../src/session-cache.js'

describe('provider parse versions', () => {
  it('carry the bumps that re-parse cached sessions after pricing-rule fixes', () => {
    expect(PROVIDER_PARSE_VERSIONS['droid']).toContain('model-minor-version-v1')
    expect(PROVIDER_PARSE_VERSIONS['qwen']).toContain('cached-prompt-v1')
    expect(PROVIDER_PARSE_VERSIONS['qwen']).toContain('output-thoughts-v1')
    expect(PROVIDER_PARSE_VERSIONS['hermes']).toContain('ledger-v4')
    expect(PROVIDER_PARSE_VERSIONS['opencode']).toContain('code-mode-mcp-v1')
    expect(PROVIDER_PARSE_VERSIONS['kilo-code']).toContain('code-mode-mcp-v1')
    expect(PROVIDER_PARSE_VERSIONS['claude']).toContain('result-flags-edit-paths-v1')
    expect(PROVIDER_PARSE_VERSIONS['devin']).toContain('shell-commands-v1')
    expect(PROVIDER_PARSE_VERSIONS['gemini']).toContain('jsonl-updates-v1')
  })
})
