import { expect, it } from 'vitest'
import { messageOf, mayRead } from '../../src/sharing/sync-text.js'
import { presets } from '../../src/sharing/sync-types.js'

const timestamp = '2026-04-04T10:00:00Z'
it('makes texts a separate grant requiring summaries', () => {
  expect(mayRead(presets.advanced)).toBe(false)
  expect(mayRead(['prompts', 'replies'])).toBe(false)
  expect(mayRead(presets.complete)).toBe(true)
})
it('excludes tool data, hidden reasoning and disabled roles', () => {
  const line = JSON.stringify({
    timestamp,
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [
        { type: 'thinking', text: 'private' },
        { type: 'text', text: 'visible' },
        { type: 'tool_use', text: 'private' },
      ],
    },
  })
  expect(messageOf(line, 'claude', ['prompts'])).toBeNull()
  expect(messageOf(line, 'claude', ['replies'])?.text).toBe('visible')
})
it('only reads visible Codex messages', () => {
  const line = (text: string, role = 'user') =>
    JSON.stringify({ timestamp, type: 'response_item', payload: { type: 'message', role, content: [{ type: 'input_text', text }] } })
  expect(messageOf(line('hello'), 'codex', ['prompts'])?.text).toBe('hello')
  expect(messageOf(line('hello'), 'codex', ['replies'])).toBeNull()
  expect(messageOf(line('private', 'system'), 'codex', presets.complete)).toBeNull()
  expect(messageOf(line('# AGENTS.md instructions'), 'codex', presets.complete)).toBeNull()
})
