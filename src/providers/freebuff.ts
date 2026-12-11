import type { Provider } from './types.js'
import { createManicodeProvider } from './codebuff.js'

// Freebuff (https://github.com/CodebuffAI/freebuff) is the free tier of the
// Codebuff CLI. It writes to the same ~/.config/manicode folders, so the
// shared reader in codebuff.ts does the work; a chat counts as Freebuff when
// its root agent is a free-tier one (`base2-free*` / `base3-free*`). Its usage
// is recorded with tokens and $0 cost, never as money spent.
export function createFreebuffProvider(baseDir?: string): Provider {
  return createManicodeProvider('freebuff', baseDir)
}

export const freebuff = createFreebuffProvider()
