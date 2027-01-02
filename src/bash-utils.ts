import { basename, isAbsolute, join, posix, win32 } from 'path'
import stripAnsi from 'strip-ansi'

import { COMMIT_ID, MAX_CALL_COMMITS, MAX_CALL_PRINTED, PRINTED_ID } from './types.js'

// Quoted or escaped text; an unclosed quote runs to the end. A backslash keeps a quote from
// closing its text, but not in a Windows path ("C:\dir\") or in '…', other than $'…'.
const QUOTED = /\\(?:["' \\]|[;|](?=\S))|"(?:[A-Za-z]:|\.\.?|\$[\w:]+)\\(?!")[^"]*"|"[^"\\]*(?:\\[^][^"\\]*)*"?|\$'[^'\\]*(?:\\[^][^'\\]*)*'?|'[^']*'?/

function stripQuotedStrings(command: string): string {
  return command.replace(new RegExp(QUOTED, 'g'), match => '_'.repeat(match.length))
}

// A lone "&" ends a command and leaves it running. "&&", a redirection ("2>&1", "&>"), "\&" and the
// "&" of "((a & b))" do not.
const ARITHMETIC_OR_BACKGROUND = /\(\((?:[^()]|\([^()]*\))*\)\)|(?<![\\&<>])&(?![&>])/g

function endAtBackground(masked: string): string {
  return masked.replace(ARITHMETIC_OR_BACKGROUND, match => match === '&' ? ';' : match)
}

const HEREDOC_START = /<<(?!<)-?[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?(\w+))/y

// A newline separates commands like ';' does. A command with more than one line
// is scanned once: quoted text is masked, comments and heredoc bodies are blanked, and an
// unquoted newline becomes ';' unless an odd run of backslashes continues the
// line. The result keeps the input's length, because callers slice the original
// string with indices taken from it. A lone '&' becomes ';' too.
function maskForSplitting(command: string): string {
  if (!command.includes('\n')) return endAtBackground(stripQuotedStrings(command))
  let out = ''
  const delimiters: string[] = []
  const quoted = new RegExp(QUOTED, 'y')
  let i = 0
  while (i < command.length) {
    const ch = command[i]!
    quoted.lastIndex = i
    const text = quoted.exec(command)?.[0]
    if (text) {
      out += '_'.repeat(text.length)
      i += text.length
      continue
    } else if (ch === '#' && (i === 0 || /[\s;&|()]/.test(command[i - 1]!))) {
      let lineEnd = command.indexOf('\n', i)
      if (lineEnd === -1) lineEnd = command.length
      out += ' '.repeat(lineEnd - i)
      i = lineEnd
      continue
    } else if (ch === '<' && command[i - 1] !== '<') {
      HEREDOC_START.lastIndex = i
      const match = HEREDOC_START.exec(command)
      if (match) delimiters.push(match[1] ?? match[2] ?? match[3]!)
    } else if (ch === '\n') {
      let backslashes = 0
      let j = command[i - 1] === '\r' ? i - 2 : i - 1
      while (j >= 0 && command[j] === '\\') { backslashes++; j-- }
      if (backslashes % 2 === 1) {
        out += ch
        i++
        continue
      }
      out += ';'
      i++
      // Heredoc bodies start on the next line, one after another, each up to
      // its closing delimiter line. An unclosed body runs to the end.
      let end = i
      for (let d = 0; d < delimiters.length && end < command.length; d++) {
        let lineStart = d === 0 ? end : end + 1
        end = command.length
        while (lineStart < command.length) {
          let lineEnd = command.indexOf('\n', lineStart)
          if (lineEnd === -1) lineEnd = command.length
          if (command.slice(lineStart, lineEnd).trim() === delimiters[d]) {
            end = lineEnd
            break
          }
          lineStart = lineEnd + 1
        }
      }
      delimiters.length = 0
      out += ' '.repeat(end - i)
      i = end
      continue
    }
    out += ch
    i++
  }
  return endAtBackground(out)
}

const COMMAND_PREFIXES = new Set([
  'sudo', 'doas',
  'npx', 'bunx',
  'time',
  'nice', 'nohup', 'stdbuf',
  'rtk',
])

// A command starts right after one of these words, unless "((" or a redirect does.
const BEFORE_A_COMMAND = new Set(['do', 'then', 'else', 'elif', 'if', 'while', 'until', '!', '{', '('])

// PowerShell puts the condition itself in parentheses: if ($x -eq 1) { … }
const BEFORE_A_CONDITION = new Set(['elif', 'if', 'while', 'until'])

const ARITHMETIC_OR_REDIRECT = /^(?:\(\(|(?:\d+|&)?[<>])/

// name() or name(){ opens a function: its name is no command, and what follows is read as after "{".
const FUNCTION_OPENER = /^[\w.:-]+\(\)\{?$/
const FUNCTION_NAME = /^[\w.:-]+$/

const PATH_START = /^(?:~|\.\.?|\$\w+)?\/|^[A-Za-z]:\\/

// "((" is arithmetic, not a subshell.
const SUBSHELL = /^\((?=[^(])/

// NAME=$(…) or NAME=`…`. "$((" is arithmetic and "$(<" reads a file: neither runs a command.
const TAKES_OUTPUT = /^[$\w:]+=(?:\$\((?![(<])|`)/

// A ")" that closes nothing is not counted: a case pattern ends in one.
function openParens(text: string, open: number): number {
  for (const paren of text.matchAll(/[()]/g)) {
    if (paren[0] === '(') open++
    else if (open > 0) open--
  }
  return open
}

function parenPairs(text: string): Map<number, number> {
  const pairs = new Map<number, number>()
  const opened: number[] = []
  for (const paren of text.matchAll(/[()]/g)) {
    if (paren[0] === '(') opened.push(paren.index)
    else if (opened.length > 0) pairs.set(opened.pop()!, paren.index)
  }
  return pairs
}

export function extractBashCommands(rawCommand: string): string[] {
  if (!rawCommand || !rawCommand.trim()) return []

  const command = stripAnsi(rawCommand)
  const commands: string[] = []
  let at = 0
  let open = 0
  // Commands and their words are found in the masked text, which has the same length.
  for (const [n, segment] of maskForSplitting(command).split(/(&&|;|\|)/).entries()) {
    const start = at
    at += segment.length
    if (n % 2 === 1) continue
    const before = open
    open = openParens(segment, open)
    const words = Array.from(segment.matchAll(/\S+/g))
    const tokens = words.map(word => command.slice(start + word.index, start + word.index + word[0].length))
    let i = 0
    let skippedChars = 0
    let pairs: Map<number, number> | undefined
    while (i < tokens.length) {
      const taken = TAKES_OUTPUT.exec(tokens[i]!)?.[0]
      if (taken) {
        const from = words[i]!.index + skippedChars + taken.length
        const end = taken.endsWith('`') ? segment.indexOf('`', from) : (pairs ??= parenPairs(segment)).get(from - 1) ?? -1
        // A command after the value is the one named; alone, the command that gives the value is.
        if (end !== -1 && words[words.length - 1]!.index > end) {
          while (words[i]!.index <= end) i++
          skippedChars = 0
          continue
        }
        const wordEnd = words[i]!.index + words[i]![0].length
        tokens[i] = command.slice(start + from, start + (end !== -1 && end < wordEnd ? end : wordEnd))
        skippedChars += taken.length
        if (!tokens[i]) { i++; skippedChars = 0 }
        continue
      }
      if (SUBSHELL.test(tokens[i]!)) {
        tokens[i] = tokens[i]!.slice(1)
        skippedChars++
        continue
      }
      if (/^[$\w:]+=/.test(tokens[i]!)) { i++; skippedChars = 0; continue }
      const next = tokens[i + 1]
      const parensApart = FUNCTION_NAME.test(tokens[i]!) && (next === '(){' || (next === '()' && tokens[i + 2] === '{'))
      // "function" is left as it was: PowerShell opens a function with it too.
      if ((parensApart || FUNCTION_OPENER.test(tokens[i]!)) && !/^function(?:\(|$)/.test(tokens[i]!)) {
        if (parensApart) { i++; skippedChars = 0 }
        skippedChars += tokens[i]!.length - 1
        tokens[i] = '{'
        continue
      }
      if (next !== undefined && BEFORE_A_COMMAND.has(tokens[i]!) && !ARITHMETIC_OR_REDIRECT.test(next) && !(BEFORE_A_CONDITION.has(tokens[i]!) && next.startsWith('('))) { i++; skippedChars = 0; continue }
      if (
        next !== undefined &&
        COMMAND_PREFIXES.has(basename(tokens[i]!)) &&
        !next.startsWith('-') &&
        !/["']/.test(next)
      ) { i++; skippedChars = 0; continue }
      break
    }
    if (i >= tokens.length) continue
    // A ")" after the name closes a "(" that is open before it; a "`" there always closes one.
    const inParens = /\)`*$/.test(tokens[i]!) && openParens(segment.slice(0, words[i]!.index + skippedChars), before) > 0
    const program = tokens[i]!.replace(inParens ? /(?<![)`])[)`]+$/ : /(?<!`)`+$/, '').replace(/["']|\\(?=\s)/g, '')
    // Text with a space is a program only as a path.
    if (/\s/.test(program) && !PATH_START.test(program)) continue
    const base = /^[A-Za-z]:\\/.test(program) ? win32.basename(program) : basename(program)

    if (base && base !== 'cd' && base !== 'true' && base !== 'false') {
      commands.push(base)
    }
  }

  return commands
}

// Read-shaped shell commands: they inspect state and cannot modify the
// worktree, so (1) the read-edit-ratio detector counts them as reads and
// (2) retry detection does NOT treat them as a verification step between two
// edits of the same file (#941 — both detectors previously disagreed about
// the same Bash call, scoring rg-first workflows as reckless AND reworked).
const READ_ONLY_BASH = new Set([
  'rg', 'grep', 'egrep', 'fgrep', 'ag',
  'cat', 'head', 'tail', 'less', 'more',
  'ls', 'find', 'fd', 'tree',
  'wc', 'stat', 'file', 'du', 'df',
  'which', 'type', 'pwd', 'printenv', 'env',
  'readlink', 'realpath', 'basename', 'dirname',
  'jq', 'diff',
])

// git subcommands that only inspect history/state. Deliberately excludes
// anything that can create or mutate under any flag (branch, tag, stash,
// remote), so a mutation is never misread as a read.
const GIT_READ_SUBCOMMANDS = new Set([
  'log', 'diff', 'status', 'show', 'blame', 'grep',
  'shortlog', 'describe', 'rev-parse', 'ls-files',
])

/// Words of the shell's own grammar. They stand where a command could, but run nothing.
export const SHELL_GRAMMAR = new Set(['for', 'while', 'until', 'select', 'in', 'do', 'done', 'if', 'then', 'elif', 'else', 'fi', 'case', 'esac', 'function', 'break', 'continue', '{', '}', '(', ')', '[', ']', '[[', ']]', '!', ':'])

// Output may go to /dev/null or another stream (2>&1); any other target is a write.
// Test it on a command whose quoted text is already blanked.
export const WRITE_REDIRECT = /(?<![\d>&])(?:&|\d+)?>>?(?!>)(?![^\S\n]*(?:\/dev\/null|&(?:\d+|-))(?![^\s;&|]))/

/// True when EVERY segment of the raw command line (split on &&, ;, |) is a
/// read-only inspection command. A single mutating segment makes the whole
/// call non-read (`cat x && sed -i ...` edits), and so does output sent to a
/// file (`cat > a.ts <<'EOF'`). Unknown commands are non-read: the
/// conservative default both call sites want.
export function isReadShapedBashCommand(rawCommand: string): boolean {
  if (!rawCommand || !rawCommand.trim()) return false
  const stripped = maskForSplitting(stripAnsi(rawCommand))
  if (WRITE_REDIRECT.test(stripped)) return false
  const segments = stripped.split(/(?:&&|;|\|)/)
  let sawCommand = false
  for (const segment of segments) {
    const trimmed = segment.trim()
    if (!trimmed) continue
    const tokens = trimmed.split(/\s+/)
    let i = 0
    while (i < tokens.length && (/^\w+=/.test(tokens[i]!) || COMMAND_PREFIXES.has(basename(tokens[i]!)))) i++
    const base = i < tokens.length ? basename(tokens[i]!) : ''
    if (!base) continue
    sawCommand = true
    if (base === 'git') {
      const sub = tokens[i + 1]
      if (!sub || !GIT_READ_SUBCOMMANDS.has(sub)) return false
      continue
    }
    if (!READ_ONLY_BASH.has(base)) return false
  }
  return sawCommand
}

// One shell word: unquoted runs and quoted parts, so a quote may begin mid-word.
const GIT_WORD = `((?:"[^"]*"|'[^']*'|[^\\s;&|()"'])+)`
const GIT_OWN_OPTION = new RegExp(`^\\s+(?:-C\\s+${GIT_WORD}|(--git-dir|--work-tree)(?:=|\\s+)${GIT_WORD}|(?:-c\\s+|--exec-path=|--namespace(?:=|\\s+))${GIT_WORD}|--no-pager|-p|--paginate|--no-replace-objects|--literal-pathspecs|--no-optional-locks)(?![^\\s;&|()])`)

/**
 * The subcommand of a `git` call, read from the text after `git` past git's own
 * options: each `-C` directory as written, in order; `folderUnknown` when
 * `--git-dir` or `--work-tree` points git elsewhere; `end`, where the name ends.
 */
export function gitSubcommand(rest: string): { name: string; dirs: string[]; folderUnknown: boolean; end: number } | null {
  const dirs: string[] = []
  let folderUnknown = false
  let at = 0
  for (let m; (m = GIT_OWN_OPTION.exec(rest.slice(at))); at += m[0].length) {
    if (m[1] !== undefined) dirs.push(m[1])
    if (m[2] !== undefined) folderUnknown = true
  }
  const name = /^\s+([a-z][a-z-]*)/.exec(rest.slice(at))
  return name ? { name: name[1]!, dirs, folderUnknown, end: at + name[0].length } : null
}

export function runsGitCommit(command: string): boolean {
  for (const m of command.matchAll(/(?:^|[\s;&|(])git(?=\s)/g)) {
    if (gitSubcommand(command.slice(m.index! + m[0].length))?.name === 'commit') return true
  }
  return false
}

// Whole alphanumeric tokens that look like a short commit id.
export function printedIds(result: Record<string, unknown> | undefined): string[] {
  const stdout = typeof result?.['stdout'] === 'string' ? result['stdout'] : ''
  return [...new Set(stdout.match(/[0-9A-Za-z]+/g)?.filter(token => PRINTED_ID.test(token)))].slice(0, MAX_CALL_PRINTED)
}

// The commit of the git note, then those of git's own `[<branch> <id>] <subject>`
// summary lines in stdout; any other hex in the output may name anything.
export function resultCommitIds(result: Record<string, unknown> | undefined): string[] {
  const sha = (result?.['gitOperation'] as { commit?: { sha?: unknown } } | undefined)?.commit?.sha
  const stdout = typeof result?.['stdout'] === 'string' ? result['stdout'] : ''
  const ids = [...(typeof sha === 'string' ? [sha] : []), ...[...stdout.matchAll(/^\[[^\]\n]* ([0-9a-f]{7,40})\]/gm)].map(m => m[1]!)]
  return [...new Set(ids.filter(id => COMMIT_ID.test(id)))].slice(0, MAX_CALL_COMMITS)
}

/** Git's subject: the first paragraph of the message on one line. */
function messageSubject(message: string): string {
  return (message.split(/\n\s*\n/)[0] ?? '').split('\n').map(line => line.trim()).join(' ').trim()
}

function unquote(word: string): string {
  if (word.startsWith("'")) return word.slice(1, -1)
  if (word.startsWith('"')) return word.slice(1, -1).replace(/\\(["\\$`])/g, '$1')
  return word
}

const REDIRECTIONS = /\d*>&\d+|\d*>>?\s*\S+/g

/**
 * The subject of the first `-m` message of one `git commit` invocation, `own` (`-m "..."`, `-m '...'`, or
 * `-m "$(cat <<'EOF' ... EOF)"`), whether it amends with no message of its own, and whether nothing but
 * redirections follows it (`after`, the rest of the command).
 */
function commitMessage(own: string, after: string): { subject: string | null; last: boolean; amend: boolean } {
  const amend = /\s--amend\b/.test(own) && !/\s(?:-[a-zA-Z]*F|--file)(?:=|\s)/.test(own)
  const last = !after.replace(REDIRECTIONS, '').trim()
  const flag = /\s(?:-[a-zA-Z]*m|--message)(?:=|\s+)/.exec(own)
  if (!flag) return { subject: null, last, amend }
  const value = own.slice(flag.index + flag[0].length)
  const heredoc = /^"\$\(cat\s+<<-?\s*['"]?(\w+)['"]?\s*\n([\s\S]*?)\n\s*\1\s*\n?\s*\)"/.exec(value)
  const quoted = heredoc ? null : /^("(?:[^"\\]|\\.)*"|'[^']*'|[^\s;&|]+)/.exec(value)
  const match = heredoc ?? quoted
  if (!match) return { subject: null, last: false, amend }
  const subject = messageSubject(heredoc ? heredoc[2]! : unquote(quoted![1]!)) || null
  return { subject, last, amend }
}

/** `folderUnknown`: `--git-dir` or `--work-tree` named a folder this does not read. */
export type GitInvocation = { dir: string | null; folderUnknown: boolean; name: string; subject: string | null; isCommit: boolean; last: boolean; amend: boolean }

type PathFlavour = Pick<typeof posix, 'isAbsolute' | 'join'>

/** Git invocations in a shell command: the directory each runs in (`git -C`, or a preceding `cd`), and a commit's subject. Folders resolve with `paths`, the host's by default. */
export function gitInvocations(command: string, paths: PathFlavour = { isAbsolute, join }): GitInvocation[] {
  // Here-document bodies and quoted text (to the end when a quote is never closed) are never commands;
  // a quoted path given straight to `cd` or `-C` is read as that argument.
  const bodies: Array<[number, number]> = []
  for (const m of command.matchAll(/<<-?\s*['"]?(\w+)['"]?[^\n]*\n([\s\S]*?)\n\s*\1\b/g)) {
    bodies.push([m.index!, m.index! + m[0].length])
  }
  const heredocs = [...bodies]
  for (let i = 0; i < command.length; i++) {
    const body = heredocs.find(([from, to]) => i > from && i < to)
    if (body) i = body[1]
    else if (command[i] === '\\') i++
    else if (command[i] === '#' && !command.slice(command.lastIndexOf('\n', i - 1) + 1, i).trim()) {
      const end = command.indexOf('\n', i) === -1 ? command.length : command.indexOf('\n', i)
      bodies.push([i - 1, end])
      i = end
    } else if (command[i] === '"' || command[i] === "'") {
      let end = i + 1
      while (end < command.length && command[end] !== command[i]) {
        // A here-document inside "$(...)" runs to its terminator, whatever quotes it holds.
        const inner = command[i] === '"' ? heredocs.find(([from, to]) => end > from && end < to) : undefined
        end = inner ? inner[1] : end + (command[i] === '"' && command[end] === '\\' ? 2 : 1)
      }
      bodies.push([i, end])
      i = end
    }
  }
  const inBody = (at: number) => bodies.some(([from, to]) => at > from && at < to)
  // Where a command ends: its first separator outside quotes and here-documents.
  let masked: string | undefined
  const commandEnd = (from: number): number => {
    if (masked === undefined) {
      const chars = command.split('')
      for (const [start, to] of bodies) chars.fill(' ', start + 1, to)
      masked = chars.join('')
    }
    const separator = /[;|\n]|(?<!>)&(?!>)/g
    separator.lastIndex = from
    return separator.exec(masked)?.index ?? command.length
  }
  const found: GitInvocation[] = []
  let cwd: string | null = null
  const word = `("[^"]*"|'[^']*'|[^\\s;&|()]+)`
  const step = new RegExp(`(?:^|[\\s;&|(])(?:cd\\s+${word}|git(?=\\s))`, 'g')
  for (let m; (m = step.exec(command));) {
    if (inBody(m.index)) continue
    if (m[1] !== undefined) {
      const dir = unquote(m[1])
      cwd = paths.isAbsolute(dir) ? paths.join(dir, '.') : cwd ? paths.join(cwd, dir, '.') : null
      continue
    }
    const git = gitSubcommand(command.slice(step.lastIndex))
    if (!git) continue
    step.lastIndex += git.end
    let dir = cwd
    for (const named of git.dirs.map(unquote)) dir = paths.isAbsolute(named) ? paths.join(named, '.') : dir ? paths.join(dir, named, '.') : null
    const isCommit = git.name === 'commit'
    // A commit with no directory named ran in the session's own folder, which has no history.
    if ((!dir || git.folderUnknown) && !isCommit) continue
    const end = isCommit ? commandEnd(step.lastIndex) : 0
    const message = isCommit ? commitMessage(command.slice(step.lastIndex, end), command.slice(end)) : { subject: null, last: false, amend: false }
    found.push({ dir: git.folderUnknown ? null : dir, folderUnknown: git.folderUnknown, name: git.name, isCommit, ...message })
  }
  return found
}

function quoteWord(word: string): string {
  return word.includes("'") ? `"${word}"` : `'${word}'`
}

/**
 * `gitInvocations` of a command that ran in `cwd`. A POSIX `cwd` resolves its
 * folders as POSIX paths on every host, so a session recorded on a POSIX system
 * and read on Windows keeps them as recorded; any other resolves the host's way.
 */
export function gitInvocationsIn(command: string, cwd?: string): GitInvocation[] {
  const paths = cwd?.startsWith('/') ? posix : { isAbsolute, join }
  // A newline keeps the command's own first line a line of its own.
  return gitInvocations(cwd && paths.isAbsolute(cwd) ? `cd ${quoteWord(cwd)}\n${command}` : command, paths)
}
