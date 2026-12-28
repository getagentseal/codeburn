import { createHash } from 'node:crypto'
import { readSessionLines } from '../fs-utils.js'
import { redact } from '../secret-mask.js'
import type { Category, Message } from './sync-types.js'

export const sessionKey = (provider: string, id: string) =>
  createHash('sha256')
    .update(JSON.stringify([provider, id]))
    .digest('hex')
export function mayRead(keys: readonly Category[]) {
  return keys.includes('sessions') && (keys.includes('prompts') || keys.includes('replies'))
}

// Read only visible text blocks. Never include a system message, reasoning, tool data or an attachment.
export function messageOf(line: string, provider: 'claude' | 'codex', keys: readonly Category[]): Message | null {
  let event
  try {
    event = JSON.parse(line)
  } catch {
    return null
  }
  if (!event || event.isMeta || event.isCompactSummary || event.isSidechain) return null
  const codex = provider === 'codex'
  const message = codex ? event.payload : event.message
  if (
    codex
      ? event.type !== 'response_item' || message?.type !== 'message'
      : !['user', 'assistant'].includes(event.type) || event.type !== message?.role
  )
    return null
  const role = message.role
  if (role !== 'user' && role !== 'assistant') return null
  if (!keys.includes(role === 'user' ? 'prompts' : 'replies')) return null
  const type = codex ? (role === 'user' ? 'input_text' : 'output_text') : 'text'
  const content = message.content
  const body =
    typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content
            .filter((b) => b?.type === type && typeof b.text === 'string')
            .map((b) => b.text)
            .join('\n')
        : ''
  if (
    !body.trim() ||
    /^\s*(<environment_context>|<system-reminder>|<permissions instructions>|<INSTRUCTIONS>|# AGENTS\.md instructions|<local-command-|<command-name>)/i.test(
      body,
    )
  )
    return null
  const time = Date.parse(event.timestamp)
  if (!Number.isFinite(time)) return null
  return { role, at: new Date(time).toISOString(), text: redact(body) }
}

type Source = { provider: 'claude' | 'codex'; path: string }
let index: { until: number; files: Map<string, Source> } | undefined
export async function sources() {
  if (index && index.until > Date.now()) return index.files
  const { listSyncSessions } = await import('../context-tree.js')
  const { listCodexSessionRefs } = await import('../context-tree-codex.js')
  const files = new Map<string, Source>()
  for (const provider of ['claude', 'codex'] as const) {
    const refs = provider === 'claude' ? await listSyncSessions() : await listCodexSessionRefs()
    for (const ref of refs) {
      const id = sessionKey(provider, ref.sessionId)
      if (!files.has(id)) files.set(id, { provider, path: ref.filePath })
    }
  }
  index = { until: Date.now() + 60000, files }
  return files
}

// A single user message may itself be larger than an IPC or network frame.
export async function* fragments(file: Source, keys: Category[]) {
  for await (const line of readSessionLines(file.path, undefined, { maxBytes: Number.MAX_SAFE_INTEGER })) {
    const message = messageOf(line, file.provider, keys)
    if (!message) continue
    let start = 0
    while (start < message.text.length) {
      let end = Math.min(start + 48000, message.text.length)
      if (end < message.text.length && /[\uD800-\uDBFF]/.test(message.text[end - 1])) end--
      yield { ...message, text: message.text.slice(start, end), ...(start ? { continued: true } : {}) }
      start = end
    }
  }
}
