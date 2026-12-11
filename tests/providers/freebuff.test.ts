import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, mkdir, writeFile, rm } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'

import { createCodebuffProvider, isFreebuffAgent } from '../../src/providers/codebuff.js'
import { createFreebuffProvider } from '../../src/providers/freebuff.js'
import type { ParsedProviderCall, Provider } from '../../src/providers/types.js'

let tmpDir: string

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'freebuff-test-'))
})

afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true })
})

function runState(agentType: string, cwd = '/Users/test/myproject') {
  return { sessionState: { projectContext: { cwd }, mainAgentState: { agentType } } }
}

function aiMessage(id: string, extra: Record<string, unknown> = {}) {
  return { id, variant: 'ai', content: '', timestamp: '2026-12-01T10:00:30.000Z', ...extra }
}

const usage = { inputTokens: 1200, outputTokens: 300, cacheReadInputTokens: 800 }

async function writeChat(chatId: string, messages: unknown[], state?: unknown): Promise<string> {
  const chatDir = join(tmpDir, 'projects', 'myproject', 'chats', chatId)
  await mkdir(chatDir, { recursive: true })
  await writeFile(join(chatDir, 'chat-messages.json'), JSON.stringify(messages))
  if (state !== undefined) await writeFile(join(chatDir, 'run-state.json'), JSON.stringify(state))
  return chatDir
}

async function collect(provider: Provider): Promise<ParsedProviderCall[]> {
  const calls: ParsedProviderCall[] = []
  const seen = new Set<string>()
  for (const source of await provider.discoverSessions()) {
    for await (const call of provider.createSessionParser(source, seen).parse()) calls.push(call)
  }
  return calls
}

describe('isFreebuffAgent', () => {
  it('matches free-tier root agents, with or without publisher and version', () => {
    expect(isFreebuffAgent('base2-free')).toBe(true)
    expect(isFreebuffAgent('base2-free-deepseek')).toBe(true)
    expect(isFreebuffAgent('base3-free-catalog')).toBe(true)
    expect(isFreebuffAgent('codebuff/base2-free-glm@0.0.12')).toBe(true)
  })

  it('does not match paid agents or other publishers', () => {
    expect(isFreebuffAgent('base2')).toBe(false)
    expect(isFreebuffAgent('base2-max')).toBe(false)
    expect(isFreebuffAgent('base2-freestyle')).toBe(false)
    expect(isFreebuffAgent('someone/base2-free')).toBe(false)
    expect(isFreebuffAgent(undefined)).toBe(false)
  })
})

describe('freebuff provider', () => {
  it('takes free-tier chats and leaves paid ones to codebuff', async () => {
    await writeChat('2026-12-01T10-00-00.000Z', [aiMessage('a', { credits: 50, metadata: { usage } })], runState('base2-free-deepseek'))
    await writeChat('2026-12-01T11-00-00.000Z', [aiMessage('b', { credits: 50 })], runState('base2'))

    const free = await createFreebuffProvider(tmpDir).discoverSessions()
    const paid = await createCodebuffProvider(tmpDir).discoverSessions()

    expect(free).toHaveLength(1)
    expect(free[0]!.provider).toBe('freebuff')
    expect(free[0]!.path).toContain('2026-12-01T10-00-00.000Z')
    expect(paid).toHaveLength(1)
    expect(paid[0]!.provider).toBe('codebuff')
    expect(paid[0]!.path).toContain('2026-12-01T11-00-00.000Z')
  })

  it('keeps tokens and records $0 plan-covered usage instead of credit dollars', async () => {
    await writeChat(
      '2026-12-01T10-00-00.000Z',
      [{ id: 'u', variant: 'user', content: 'fix the bug' }, aiMessage('a', { credits: 50, metadata: { model: 'deepseek/deepseek-v4', usage } })],
      runState('base2-free-deepseek'),
    )

    const calls = await collect(createFreebuffProvider(tmpDir))

    expect(calls).toHaveLength(1)
    const call = calls[0]!
    expect(call.provider).toBe('freebuff')
    expect(call.model).toBe('deepseek/deepseek-v4')
    expect(call.inputTokens).toBe(1200)
    expect(call.outputTokens).toBe(300)
    expect(call.cacheReadInputTokens).toBe(800)
    expect(call.costUSD).toBe(0)
    expect(call.costFromBilling).toBe(true)
    expect(call.billing).toBe('subscription')
    expect(call.userMessage).toBe('fix the bug')
    expect(call.deduplicationKey.startsWith('freebuff:')).toBe(true)
  })

  it('falls back to a freebuff model name when the chat records none', async () => {
    await writeChat('2026-12-01T10-00-00.000Z', [aiMessage('a', { credits: 5 })], runState('base2-free-glm'))
    const calls = await collect(createFreebuffProvider(tmpDir))
    expect(calls[0]!.model).toBe('freebuff')
  })

  it('shows as Freebuff', () => {
    expect(createFreebuffProvider(tmpDir).displayName).toBe('Freebuff')
  })
})
