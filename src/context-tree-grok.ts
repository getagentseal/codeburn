import { existsSync, readdirSync } from 'fs'
import { stat } from 'fs/promises'
import { homedir } from 'os'
import { basename, dirname, join } from 'path'

import { add, estimateTokens, IMAGE_TOKEN_FALLBACK, newAcc, snapshot, type Acc, type ContextTreeResult, type SessionRef, type TitledSessionRef } from './context-tree.js'
import { desktopHostRoots, HOST_SESSION_DB, hostMetaTitle, hostMetaWorkspace, hostSessionDirs, hostSessionLineage, readHostMessages, readHostMeta, readHostSession, writtenCall, type HostContext, type HostMessage } from './providers/agent-host-session.js'
import { grokSessionLineage, grokSummary, readGrokMessages, readGrokSessionDir } from './providers/grok-session-dir.js'
import { isSqliteAvailable } from './sqlite.js'

// What the app puts around a prompt (reminders, open files) opens with a tag of
// its own; the typed text is inside `<user_query>`.
const isAdded = (text: string) => /^\s*<\w+/.test(text) && !text.includes('<user_query>')

type Part = { type?: unknown; text?: unknown; result?: unknown; toolName?: unknown; args?: unknown }

function addMessage(accs: Acc[], { role, content, summary }: HostMessage): void {
  const parts: Part[] = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : []
  for (const acc of accs) {
    acc.messages += 1
    if (role === 'assistant') acc.assistantCount += 1
    if (role === 'user') acc.userCount += 1
    for (const part of parts) {
      const text = typeof part?.text === 'string' ? part.text : ''
      if (part?.type === 'tool-call') {
        const { tool, args } = writtenCall(part)
        const tokens = estimateTokens(tool) + estimateTokens(JSON.stringify(args))
        add(acc.toolCall, tokens)
        const byTool = acc.byTool.get(tool) ?? { count: 0, tokens: 0 }
        add(byTool, tokens)
        acc.byTool.set(tool, byTool)
      } else if (part?.type === 'tool-result') {
        add(acc.toolResult, estimateTokens(typeof part.result === 'string' ? part.result : JSON.stringify(part.result ?? '')))
      } else if (part?.type === 'image') {
        add(acc.userImage, IMAGE_TOKEN_FALLBACK)
      } else if (part?.type === 'reasoning') {
        // Most models hand over no text of it.
        if (text) add(acc.assistantReasoning, estimateTokens(text))
      } else if (text) {
        const stat = role === 'system' ? acc.system : role === 'assistant' ? acc.assistantText : summary ? acc.userCompactSummary : isAdded(text) ? acc.userMeta : acc.userText
        add(stat, estimateTokens(text))
      }
    }
  }
}

// The app counts each tool's definition on its own, which comes to a little more
// or less than all of them together: each is shown as its share of that.
function contextParts({ parts, tools }: HostContext): NonNullable<ContextTreeResult['parts']> {
  const sum = tools.reduce((total, tool) => total + tool.tokens, 0)
  return parts.filter(part => part.tokens > 0).map(part => ({
    label: part.label,
    tokens: part.tokens,
    ...(part.id === 'tools' && sum > 0
      ? { items: [...tools].sort((a, b) => b.tokens - a.tokens).map(tool => ({ label: tool.label, tokens: Math.round(tool.tokens * part.tokens / sum) })) }
      : {}),
  }))
}

export async function buildGrokContextTree(session: SessionRef): Promise<ContextTreeResult> {
  const dir = dirname(session.filePath)
  const fromCli = basename(session.filePath) === CLI_SESSION
  const chat = fromCli ? readGrokSessionDir(dir)?.session : readHostSession(dir)
  if (!chat) throw new Error('it holds no messages yet')
  const full = newAcc()
  const live = newAcc()
  for (const message of fromCli ? readGrokMessages(dir) : readHostMessages(dir)) addMessage(message.live ? [full, live] : [full], message)
  const { context, turns } = chat
  return {
    session: { ...session, sessionId: chat.id },
    model: turns.filter(turn => turn.model).at(-1)?.model ?? 'unknown',
    compactions: chat.compactions,
    // The app's own count can pass the limit it reports; then the limit says nothing.
    reported: context.used > 0 ? { context: context.used, window: context.limit >= context.used ? context.limit : null } : null,
    ...(fromCli ? {} : { parts: contextParts(context) }),
    effective: snapshot(live),
    full: snapshot(full),
  }
}

const CLI_SESSION = 'updates.jsonl'

const dirsIn = (path: string): string[] => {
  try {
    return readdirSync(path, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => join(path, entry.name))
  } catch {
    return []
  }
}

// The CLI keeps a folder per session, or its chats in `agent-host`; the desktop
// app has folders of its own.
function chatDirs(): string[] {
  const grokHome = process.env['GROK_HOME'] ?? join(homedir(), '.grok')
  const sessions = dirsIn(join(grokHome, 'sessions')).flatMap(dirsIn).filter(dir => existsSync(join(dir, CLI_SESSION)))
  return isSqliteAvailable() ? [...sessions, ...hostSessionDirs([join(grokHome, 'agent-host'), ...desktopHostRoots()])] : sessions
}

async function chatRef(dir: string): Promise<TitledSessionRef | null> {
  const cli = await stat(join(dir, CLI_SESSION)).catch(() => null)
  if (cli) {
    const { title = '', workspace = '' } = grokSummary(dir)
    return {
      filePath: join(dir, CLI_SESSION), sessionId: basename(dir), project: basename(workspace), title,
      mtimeMs: cli.mtimeMs, sizeBytes: cli.size,
    }
  }
  const filePath = join(dir, HOST_SESSION_DB)
  const [db, log] = await Promise.all([filePath, `${filePath}-wal`].map(path => stat(path).catch(() => null)))
  if (!db) return null
  const meta = readHostMeta(dir)
  return {
    filePath, sessionId: basename(dir), project: basename(hostMetaWorkspace(meta) ?? ''), title: hostMetaTitle(meta) ?? '',
    mtimeMs: Math.max(db.mtimeMs, log?.mtimeMs ?? 0), sizeBytes: db.size,
  }
}

async function newestChats(dirs: string[]): Promise<TitledSessionRef[]> {
  const refs = await Promise.all(dirs.map(chatRef))
  return refs.filter(ref => ref !== null).sort((a, b) => b.mtimeMs - a.mtimeMs)
}

// A chat whose parent cannot be read right now is listed as one of its own.
function isHelper({ filePath }: SessionRef): boolean {
  try {
    return (basename(filePath) === CLI_SESSION ? grokSessionLineage(dirname(filePath)) : hostSessionLineage(dirname(filePath))) !== undefined
  } catch {
    return false
  }
}

/// The newest chats a person started; a helper's is found by its id.
export async function listRecentGrokSessions(limit = 15): Promise<TitledSessionRef[]> {
  const recent: TitledSessionRef[] = []
  for (const chat of await newestChats(chatDirs())) {
    if (recent.length === limit) break
    if (!isHelper(chat)) recent.push(chat)
  }
  return recent
}

export async function findGrokSession(idPrefix: string): Promise<TitledSessionRef | null> {
  const found = await newestChats(chatDirs().filter(dir => basename(dir).startsWith(idPrefix)))
  // A chat and its helpers, started together, can share the start of their ids.
  return found.find(chat => chat.sessionId === idPrefix) ?? found.find(chat => !isHelper(chat)) ?? found[0] ?? null
}
