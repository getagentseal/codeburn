import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Provider, SessionSource } from '../../src/providers/types.js'

// A made-up tool for tests: one JSONL per session under ~/.synthetic, one call per line.
export type SyntheticCall = {
  id: string; session: string; timestamp: string; model: string; prompt: string
  input: number; output: number; cacheRead?: number; tools?: string[]; cwd?: string
}

export const syntheticRoot = () => join(process.env.HOME!, '.synthetic')

export const synthetic: Provider = {
  name: 'synthetic',
  displayName: 'Synthetic',
  modelDisplayName: model => model,
  toolDisplayName: tool => tool,
  async discoverSessions(): Promise<SessionSource[]> {
    let names: string[]
    try { names = readdirSync(syntheticRoot()).filter(name => name.endsWith('.jsonl')).sort() } catch { return [] }
    return names.map(name => ({ path: join(syntheticRoot(), name), project: 'synthetic-app', provider: 'synthetic' }))
  },
  createSessionParser(source, seenKeys) {
    return {
      async *parse() {
        for (const line of readFileSync(source.path, 'utf8').split('\n')) {
          if (!line.trim()) continue
          const call = JSON.parse(line) as SyntheticCall
          const key = `synthetic:${call.id}`
          if (seenKeys.has(key)) continue
          seenKeys.add(key)
          yield {
            provider: 'synthetic', model: call.model,
            inputTokens: call.input, outputTokens: call.output, cacheCreationInputTokens: 0,
            cacheReadInputTokens: call.cacheRead ?? 0, cachedInputTokens: call.cacheRead ?? 0,
            reasoningTokens: 0, webSearchRequests: 0, costUSD: 0,
            tools: call.tools ?? [], bashCommands: [], timestamp: call.timestamp, speed: 'standard',
            deduplicationKey: key, userMessage: call.prompt, sessionId: call.session,
            ...(call.cwd ? { workingDirectory: call.cwd, projectPath: call.cwd } : {}),
          }
        }
      },
    }
  },
}
