// Readers for what a Codex code-mode `exec` script and an `apply_patch` call
// do. A code-mode script is a JS program that calls `tools.<name>(...)`; the
// names say whether it ran a shell command, patched a file, called an MCP tool
// or updated the plan.
//
// Counts come from the script's text, not from running it: a call inside a
// loop counts once, and a call behind a branch that never ran still counts.

// The model writes these scripts and patches, so real ones stay far below
// this; anything past it is not read.
const SCAN_CAP = 4 * 1024 * 1024

// `tools.name(`, `tools?.name(`, `tools['name'](` and `tools?.["name"](`, read
// from the first character after `tools` and its spaces. The spaces are
// skipped by hand: a pattern that took them too backtracked over the whole
// run for each way to split it.
const TOOL_CALL = /(?:\??\.\s*([A-Za-z_$][\w$]*)|(?:\?\.\s*)?\[\s*(['"])([A-Za-z_$][\w$]*)\2\s*\])\s*(?:\?\.\s*)?\(/y
const SPACES = /\s*/y
const WORD = /[A-Za-z_$][\w$]*/y
const NUMBER = /[0-9][\w.]*/y
const REGEX_FLAGS = /[a-z]*/y
// After these a `/` opens a regex literal; after anything else it divides.
const REGEX_AFTER_PUNCT = new Set(['(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '~', '^'])
const REGEX_AFTER_WORD = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await'])

/// The value of a JS string literal or template text from its source form.
function cookJs(raw: string): string {
  if (!raw.includes('\\')) return raw
  return raw.replace(/\\(u\{[0-9a-fA-F]{1,6}\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|\r\n|[\s\S])/g, (_, esc: string) => {
    switch (esc[0]) {
      case 'n': return '\n'
      case 'r': return '\r'
      case 't': return '\t'
      case 'b': return '\b'
      case 'f': return '\f'
      case 'v': return '\v'
      case '0': return esc.length === 1 ? '\0' : esc
      case '\r': case '\n': case ' ': case ' ': return ''
      case 'x': return String.fromCharCode(parseInt(esc.slice(1), 16))
      case 'u': {
        const code = parseInt(esc[1] === '{' ? esc.slice(2, -1) : esc.slice(1), 16)
        return code <= 0x10ffff ? String.fromCodePoint(code) : esc
      }
      default: return esc
    }
  })
}

/// The `tools.<name>(` calls in a script's code, in source order, and the
/// text of its string literals and template text. Strings, template text,
/// regex literals and comments are not code, so a command line or a patch
/// that mentions `tools.apply_patch(` is not a call.
export function scanCodeModeScript(script: string): { calls: string[]; texts: string[] } {
  const source = script.length > SCAN_CAP ? script.slice(0, SCAN_CAP) : script
  const calls: string[] = []
  const texts: string[] = []
  // Each frame is code (with its own brace depth, so a `}` can close a
  // template substitution) or the text part of a template literal.
  const stack: Array<{ template: boolean; depth: number }> = [{ template: false, depth: 0 }]
  let templateStart = 0
  // The last token in code, to tell a regex literal from a division.
  let prevPunct: string | undefined
  let prevWord: string | undefined
  const n = source.length
  let i = 0
  while (i < n) {
    const top = stack[stack.length - 1]!
    const ch = source[i]!
    if (top.template) {
      if (ch === '\\') { i += 2; continue }
      if (ch === '`') {
        texts.push(cookJs(source.slice(templateStart, i)))
        stack.pop()
        prevPunct = ')'; prevWord = undefined
        i++
        continue
      }
      if (ch === '$' && source[i + 1] === '{') {
        texts.push(cookJs(source.slice(templateStart, i)))
        stack.push({ template: false, depth: 0 })
        prevPunct = '{'; prevWord = undefined
        i += 2
        continue
      }
      i++
      continue
    }
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') { i++; continue }
    if (ch === '/' && source[i + 1] === '/') {
      const end = source.indexOf('\n', i)
      i = end === -1 ? n : end + 1
      continue
    }
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2)
      i = end === -1 ? n : end + 2
      continue
    }
    if (ch === '/' && (prevWord !== undefined ? REGEX_AFTER_WORD.has(prevWord) : prevPunct === undefined || REGEX_AFTER_PUNCT.has(prevPunct))) {
      let j = i + 1
      let inClass = false
      while (j < n && source[j] !== '\n') {
        const c = source[j]
        if (c === '\\') { j += 2; continue }
        if (c === '[') inClass = true
        else if (c === ']') inClass = false
        else if (c === '/' && !inClass) break
        j++
      }
      if (source[j] === '/') {
        REGEX_FLAGS.lastIndex = j + 1
        REGEX_FLAGS.exec(source)
        i = REGEX_FLAGS.lastIndex
        prevPunct = ')'; prevWord = undefined
        continue
      }
    }
    if (ch === '"' || ch === "'") {
      let j = i + 1
      while (j < n && source[j] !== ch && source[j] !== '\n') j += source[j] === '\\' ? 2 : 1
      texts.push(cookJs(source.slice(i + 1, Math.min(j, n))))
      i = j + 1
      prevPunct = ')'; prevWord = undefined
      continue
    }
    if (ch === '`') {
      stack.push({ template: true, depth: 0 })
      templateStart = i + 1
      i++
      continue
    }
    if (ch === '{') { top.depth++; prevPunct = '{'; prevWord = undefined; i++; continue }
    if (ch === '}') {
      i++
      if (top.depth === 0 && stack.length > 1) {
        stack.pop()
        templateStart = i
        continue
      }
      top.depth--
      prevPunct = '}'; prevWord = undefined
      continue
    }
    WORD.lastIndex = i
    const word = WORD.exec(source)
    if (word) {
      if (word[0] === 'tools' && source[i - 1] !== '.') {
        SPACES.lastIndex = WORD.lastIndex
        SPACES.exec(source)
        TOOL_CALL.lastIndex = SPACES.lastIndex
        const m = TOOL_CALL.exec(source)
        if (m) {
          calls.push((m[1] ?? m[3])!)
          i = TOOL_CALL.lastIndex
          prevPunct = '('; prevWord = undefined
          continue
        }
      }
      i = WORD.lastIndex
      prevWord = word[0]; prevPunct = undefined
      continue
    }
    NUMBER.lastIndex = i
    if (NUMBER.exec(source)) {
      i = NUMBER.lastIndex
      prevPunct = ')'; prevWord = undefined
      continue
    }
    prevPunct = ch; prevWord = undefined
    i++
  }
  return { calls, texts }
}

export function codeModeToolCalls(source: string): string[] {
  return scanCodeModeScript(source).calls
}

const PATCH_HEADERS = ['*** Update File: ', '*** Add File: ', '*** Delete File: ']

/// The files a raw patch names, in order, each once. The text is taken as
/// written, so a Windows path keeps its backslashes.
export function patchFilePaths(text: string): string[] {
  const files: string[] = []
  const source = text.length > SCAN_CAP ? text.slice(0, SCAN_CAP) : text
  if (!source.includes('*** ')) return files
  for (const line of source.split('\n')) {
    if (!line.startsWith('*** ')) continue
    const header = PATCH_HEADERS.find(prefix => line.startsWith(prefix))
    if (!header) continue
    const file = line.slice(header.length).trim()
    if (file && !files.includes(file)) files.push(file)
  }
  return files
}

/// The files each of a script's `count` apply_patch calls edits, read from
/// the values of its string literals and template text. Only a header inside
/// a `*** Begin Patch` block counts, up to its `*** End Patch`: apply_patch
/// takes nothing else, so a note or a command that quotes a header names no
/// edit. One call takes every block in the script. Several calls take one
/// block each, in order; when the blocks do not line up with the calls, none
/// of them gets a file from the script.
export function scriptPatchFiles(source: string, count: number): string[][] {
  const text = scanCodeModeScript(source).texts.join('\n')
  const blocks = text.split('*** Begin Patch').slice(1).map(block => {
    const end = block.indexOf('*** End Patch')
    return end === -1 ? block : block.slice(0, end)
  })
  if (count === 1) return [patchFilePaths(blocks.join('\n'))]
  if (blocks.length !== count) return Array.from({ length: count }, () => [])
  return blocks.map(patchFilePaths)
}

// Blocks Codex adds to a user message on its own: session context, agent and
// skill instructions, notices from helpers and the harness, aborted-turn
// markers, automation heartbeats, a `!` shell command with its output, hook
// and goal context, voice delegation, and image placeholders. A message made
// only of these is not a prompt the user typed. The tags are the ones the
// Codex binary writes, plus the slash-command blocks of transcripts carried
// over from other tools. A question reply
// (`<send_user_message_question_reply>`) is the user's own answer and stays.
const WRAPPER_TAGS = [
  'environment_context', 'user_instructions', 'subagent_notification', 'turn_aborted',
  'recommended_plugins', 'heartbeat', 'task-notification', 'codex_internal_context',
  'in-app-browser-context', 'command-name', 'command-message', 'command-args',
  'local-command-stdout', 'local-command-caveat', 'image', 'image_resize_notice',
  'user_shell_command', 'skill', 'user_action', 'plugin', 'model_switch',
  'context_window_reminder', 'current_time_reminder', 'current_time_unavailable',
  'user_verification_notice', 'startup_context', 'agent_message_board_notification',
  'skills_instructions', 'plugins_instructions', 'apps_instructions',
  'environments_instructions', 'collaboration_mode', 'realtime_conversation',
  'hook_prompt', 'goal_context', 'realtime_delegation', 'guardian_context_omission',
]
// Text Codex writes without a tag: older harness warnings, the summary that
// replaces history after a compaction, the catch-up prompt, and the sender
// block a reviewer gets.
const WRAPPER_PREFIXES = [
  'Warning: The maximum number of unified exec processes you can keep open is',
  'Warning: Your account was flagged for potentially high-risk cyber activity',
  'Another language model started to solve this problem and produced a summary of its thinking process.',
  'Write a brief catch-up for a user returning to this task.',
  '>>> SENDER USER MESSAGES START',
]
const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const WRAPPER_BLOCK = new RegExp([
  `^\\s*(?:<\\/?(?:${WRAPPER_TAGS.join('|')})(?=[\\s>/])|# AGENTS\\.md instructions)`,
  `^\\s*(?:${WRAPPER_PREFIXES.map(escapeRegExp).join('|')})`,
  // Additional context: `<external_KEY>` closed by `</external_KEY>` at the end.
  `^\\s*<external_([^>\\s]+)>[\\s\\S]*<\\/external_\\1>\\s*$`,
  `^\\s*Warning: apply_patch was requested via [\\s\\S]*Use the apply_patch tool instead of exec_command\\.\\s*$`,
].join('|'))

export function isCodexWrapperText(text: string): boolean {
  return WRAPPER_BLOCK.test(text)
}

/// What the user typed in a user-role message: its text blocks without the
/// wrapper blocks, or '' when every block is a wrapper.
export function codexPromptText(blocks: string[]): string {
  return blocks.filter(text => text && !WRAPPER_BLOCK.test(text)).join(' ')
}
