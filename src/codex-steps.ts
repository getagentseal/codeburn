// What a Codex rollout records about how one tool step ended, read from the
// step's output text or its completed item. Numbers and fixed labels only:
// output text, error text and file contents are never kept.

import { fileURLToPath } from 'url'

import { redact } from './secret-mask.js'
import { BASH_COMMAND_CAP, FILE_PATH_CAP, type CallFailure } from './types.js'

export type CodexOutputOutcome = {
  exitCode?: number
  /// A command still running when its output was written, under this id; a
  /// later `write_stdin` output on the same id says how it ended.
  running?: string
  stopped?: 'interrupted' | 'canceled'
  parseFailed?: true
}

const EXITED = /(?:^|\n)Process exited with code (-?\d+)/
const RUNNING = /(?:^|\n)Process running with session ID (\d+)/
const EXIT_LINE = /(?:^|\n)Exit code: (-?\d+)/

/// How a tool step ended, from the start of its output. The status lines come
/// before `Output:`, so only that header is read: the command's own output can
/// say anything. `metadataExitCode` is the exit code of a JSON-shaped output
/// (`{"output":...,"metadata":{"exit_code":N}}`), read by the caller.
export function codexOutputOutcome(head: string, metadataExitCode?: number): CodexOutputOutcome {
  if (head.startsWith('aborted by user')) return { stopped: 'interrupted' }
  if (head.startsWith('aborted before dispatch')) return { stopped: 'canceled' }
  if (head.startsWith('failed to parse function')) return { parseFailed: true }
  if (metadataExitCode !== undefined) return { exitCode: metadataExitCode }
  if (head.startsWith('{"output"')) {
    try {
      const code = (JSON.parse(head) as { metadata?: { exit_code?: unknown } }).metadata?.exit_code
      return typeof code === 'number' && Number.isInteger(code) ? { exitCode: code } : {}
    } catch {
      return {}
    }
  }
  // Only a command tool's own wrapper has the header; any other text may
  // mention an exit code.
  const cut = head.indexOf('\nOutput:')
  if (cut === -1) return {}
  const header = head.slice(0, cut)
  const exited = EXITED.exec(header) ?? EXIT_LINE.exec(header)
  if (exited) return { exitCode: Number(exited[1]) }
  const running = RUNNING.exec(header)
  return running ? { running: running[1] } : {}
}

/// The shell command an item's argv runs: the script after a `-c`/`-lc` flag,
/// else the words joined.
export function codexArgvCommand(command: unknown): string | undefined {
  if (typeof command === 'string') return command ? command.slice(0, BASH_COMMAND_CAP) : undefined
  if (!Array.isArray(command) || !command.every(part => typeof part === 'string')) return undefined
  const words = command as string[]
  const flag = words.findIndex(word => word === '-c' || word === '-lc')
  const text = flag !== -1 && flag === words.length - 2 ? words[flag + 1]! : words.join(' ')
  return text ? text.slice(0, BASH_COMMAND_CAP) : undefined
}

/// A command folder as a path; items record it as a `file:` URI.
export function codexFolderPath(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value) return undefined
  let path = value
  if (value.startsWith('file:')) {
    try {
      path = fileURLToPath(value)
    } catch {
      return undefined
    }
  }
  return path.slice(0, FILE_PATH_CAP)
}

function contentLines(content: unknown): number {
  if (typeof content !== 'string' || content === '') return 0
  const lines = content.split('\n').length
  return content.endsWith('\n') ? lines - 1 : lines
}

const HUNK = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/

/// A diff's `+`/`-` lines. A hunk header gives how many old and new lines the
/// hunk holds, so every line in it counts whatever follows its marker (`--- `
/// is a removed `-- ` line there); outside a hunk `---`/`+++` lines name
/// files. A bare `@@` with no lengths runs until the next file header pair.
function diffLines(diff: unknown): { added: number; removed: number } {
  let added = 0
  let removed = 0
  if (typeof diff !== 'string') return { added, removed }
  const lines = diff.split('\n')
  let oldLeft = 0
  let newLeft = 0
  let open = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (oldLeft > 0 || newLeft > 0) {
      if (line.startsWith('\\')) continue
      if (line.startsWith('+')) { added++; newLeft-- }
      else if (line.startsWith('-')) { removed++; oldLeft-- }
      else { oldLeft--; newLeft-- }
      continue
    }
    const hunk = HUNK.exec(line)
    if (hunk) { oldLeft = Number(hunk[1] ?? 1); newLeft = Number(hunk[2] ?? 1); open = false; continue }
    if (line.startsWith('@@')) { open = true; continue }
    if (line.startsWith('diff --git ')) { open = false; continue }
    if (line.startsWith('--- ') && lines[i + 1]?.startsWith('+++ ') && lines[i + 2]?.startsWith('@@')) { open = false; i++; continue }
    if (!open && (line.startsWith('--- ') || line.startsWith('+++ '))) continue
    if (line.startsWith('+')) added++
    else if (line.startsWith('-')) removed++
  }
  return { added, removed }
}

export type CodexFileChangeLines = { added: number; removed: number; newFiles: number }

/// Lines a file-change item changed: a diff's `+`/`-` lines, every line of a
/// new file as added and of a deleted file as removed.
export function codexFileChangeLines(changes: unknown): CodexFileChangeLines {
  const total = { added: 0, removed: 0, newFiles: 0 }
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) return total
  for (const change of Object.values(changes as Record<string, unknown>)) {
    if (!change || typeof change !== 'object') continue
    const c = change as Record<string, unknown>
    if (c['type'] === 'add') {
      total.added += contentLines(c['content'])
      total.newFiles++
    } else if (c['type'] === 'delete') {
      total.removed += contentLines(c['content'])
    } else {
      const lines = diffLines(c['unified_diff'])
      total.added += lines.added
      total.removed += lines.removed
    }
  }
  return total
}

/// A recorded duration in ms: a number of ms, `{secs, nanos}` or a `"1.5s"` text.
export function codexDurationMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
  if (value && typeof value === 'object') {
    const { secs, nanos } = value as Record<string, unknown>
    if (typeof secs === 'number' && typeof nanos === 'number' && Number.isFinite(secs) && Number.isFinite(nanos) && secs >= 0 && nanos >= 0) {
      return secs * 1000 + nanos / 1e6
    }
  }
  if (typeof value === 'string') {
    const match = /^(\d+(?:\.\d+)?)(ms|s)?$/.exec(value.trim())
    if (match) return Number(match[1]) * (match[2] === 's' ? 1000 : 1)
  }
  return undefined
}

const PROMPT_TITLE_CHARS = 80

/// A short title cut from a prompt: secrets masked over the whole text, in its
/// own lines and again once flattened, before the cut (a cut inside a token
/// would hide it from the mask), at most 80 characters ending at a word with an ellipsis when cut.
export function codexPromptTitle(prompt: string): string | undefined {
  const flat = redact(redact(prompt).replace(/\s+/g, ' ').trim())
  if (!flat) return undefined
  if (flat.length <= PROMPT_TITLE_CHARS) return flat
  const room = flat.slice(0, PROMPT_TITLE_CHARS)
  const space = room.lastIndexOf(' ')
  const kept = (space > 0 ? room.slice(0, space) : room.slice(0, PROMPT_TITLE_CHARS - 1)).trimEnd()
  return redact(`${kept}…`)
}

const QUOTA_ERRORS = new Set([
  'usage_limit_exceeded', 'rate_limit_exceeded', 'session_budget_exceeded',
  'api_key_spend_limit_exceeded', 'project_spend_limit_exceeded',
  'organization_spend_limit_exceeded', 'gateway_spend_limit_exceeded',
])
const UNAVAILABLE_ERRORS = new Set(['server_overloaded', 'flex_unavailable', 'policy_capacity_unavailable', 'model_not_found'])
// Errors Codex records on a task without failing it.
const NOT_FAILURES = new Set(['thread_rollback_failed', 'active_turn_not_steerable'])

/// What a task's terminal error says about its call: a usage or spend limit is
/// quota, a model the service could not serve is unavailable, any other error
/// is an API error. `codex_error_info` is a name, or an object keyed by one.
export function codexErrorFailure(error: unknown): CallFailure | undefined {
  if (!error || typeof error !== 'object') return undefined
  const info = (error as Record<string, unknown>)['codex_error_info']
  const kind = typeof info === 'string' ? info
    : info && typeof info === 'object' && !Array.isArray(info) ? Object.keys(info)[0] : undefined
  if (kind && NOT_FAILURES.has(kind)) return undefined
  if (kind && QUOTA_ERRORS.has(kind)) return 'quota'
  if (kind && UNAVAILABLE_ERRORS.has(kind)) return 'unavailable'
  return 'API error'
}
