// Readers for what a Codex code-mode `exec` script and an `apply_patch` call
// do. A code-mode script is a JS program that calls `tools.<name>(...)`; the
// names say whether it ran a shell command, patched a file, called an MCP tool
// or updated the plan.

/// One `tools.<name>(` call found in the code of a script, in source order.
/// Text inside strings, template text and comments is skipped, so a command
/// line or a patch that mentions `tools.apply_patch(` is not a call.
export function codeModeToolCalls(source: string): string[] {
  const names: string[] = []
  // Each frame is code (with its own brace depth, so a `}` can close a
  // template substitution) or the text part of a template literal.
  const stack: Array<{ template: boolean; depth: number }> = [{ template: false, depth: 0 }]
  const call = /tools\s*\.\s*([A-Za-z_$][\w$]*)\s*\(/y
  let i = 0
  const n = source.length
  while (i < n) {
    const top = stack[stack.length - 1]!
    const ch = source[i]
    if (top.template) {
      if (ch === '\\') { i += 2; continue }
      if (ch === '`') { stack.pop(); i++; continue }
      if (ch === '$' && source[i + 1] === '{') { stack.push({ template: false, depth: 0 }); i += 2; continue }
      i++
      continue
    }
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
    if (ch === '"' || ch === "'") {
      i++
      while (i < n && source[i] !== ch && source[i] !== '\n') i += source[i] === '\\' ? 2 : 1
      i++
      continue
    }
    if (ch === '`') { stack.push({ template: true, depth: 0 }); i++; continue }
    if (ch === '{') { top.depth++; i++; continue }
    if (ch === '}') {
      if (top.depth === 0 && stack.length > 1) stack.pop()
      else top.depth--
      i++
      continue
    }
    if (ch === 't' && !/[\w$.]/.test(source[i - 1] ?? '')) {
      call.lastIndex = i
      const m = call.exec(source)
      if (m) {
        names.push(m[1]!)
        i = call.lastIndex
        continue
      }
    }
    i++
  }
  return names
}

// A header ends at a newline, at a `\n` escape (the patch sits in a JS string)
// or at a quote that closes the string.
const PATCH_FILE = /\*\*\* (?:Update|Add|Delete) File: ([^\r\n"'`]+?)\s*(?=\\[nrt]|[\r\n"'`]|$)/g

/// The files a patch names, in order, each once.
export function patchFilePaths(text: string): string[] {
  const files: string[] = []
  for (const m of text.matchAll(PATCH_FILE)) {
    const file = m[1]!.trim()
    if (file && !files.includes(file)) files.push(file)
  }
  return files
}

/// The files each of a script's `count` apply_patch calls edits. One call
/// takes every header in the script. Several calls take one `*** Begin Patch`
/// block each, in order; when the blocks do not line up with the calls, none
/// of them gets a file from the script.
export function scriptPatchFiles(source: string, count: number): string[][] {
  if (count === 1) return [patchFilePaths(source)]
  const blocks = source.split('*** Begin Patch').slice(1)
  if (blocks.length !== count) return Array.from({ length: count }, () => [])
  return blocks.map(patchFilePaths)
}

// Blocks Codex adds to a user message on its own: session context, agent
// instructions, notices from helpers, aborted-turn markers, automation
// heartbeats and image placeholders. A message made only of these is not a
// prompt the user typed.
const WRAPPER_BLOCK = /^\s*(?:<\/?(?:environment_context|user_instructions|subagent_notification|turn_aborted|recommended_plugins|heartbeat|task-notification|codex_internal_context|in-app-browser-context|command-name|command-message|command-args|local-command-stdout|local-command-caveat|image)(?=[\s>/])|# AGENTS\.md instructions)/

export function isCodexWrapperText(text: string): boolean {
  return WRAPPER_BLOCK.test(text)
}

/// What the user typed in a user-role message: its text blocks without the
/// wrapper blocks, or '' when every block is a wrapper.
export function codexPromptText(blocks: string[]): string {
  return blocks.filter(text => text && !WRAPPER_BLOCK.test(text)).join(' ')
}
