// Local PR signals read from cached Bash commands and subagent descriptions.
// Only a command is cached, never its result, so a failed push or merge still
// counts.

import { BASH_COMMAND_CAP } from './types.js'

// A description names its PR with a `PR` prefix or a /pull/N URL. A bare `#22`
// is too often an issue, a worker number, or the PR a fix grew out of.
const NAMED_PR_RE = /\bPR\s*#?(\d{1,6})\b|github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)/g

export type NamedPr = { number: number; repo?: string }

/// The single PR a subagent description names, 'multi' when it names more
/// than one (or lists "PRs 1689-1692"), null when it names none.
export function namedPr(text: string): NamedPr | 'multi' | null {
  if (/\bPRs\s*#?\d/.test(text)) return 'multi'
  const numbers = new Set<number>()
  let repo: string | undefined
  for (const m of text.matchAll(NAMED_PR_RE)) {
    numbers.add(Number(m[1] ?? m[4]))
    if (m[2]) repo = `${m[2]}/${m[3]}`
  }
  if (numbers.size > 1) return 'multi'
  const [number] = numbers
  return number === undefined ? null : { number, ...(repo ? { repo } : {}) }
}

export function namedPrNumber(text: string): number | null {
  const n = namedPr(text)
  return n && n !== 'multi' ? n.number : null
}

// Command position only: `gh`/`git` inside a quoted string (a script or test
// being written) is not a command that ran.
const AT_CMD = String.raw`(?:^|[\s;&|(\`])`
const GIT = String.raw`${AT_CMD}git(?:\s+-[Cc]\s+\S+)*\s+`
const PUSH_RE = new RegExp(`${GIT}push\\b([^|;&\\n]*)`, 'g')
const COMMIT_RE = new RegExp(`${GIT}commit\\b`)
const GIT_DIFF_RE = new RegExp(`${GIT}diff\\b`)
const GH_PR_RE = new RegExp(String.raw`${AT_CMD}gh\s+pr\s+([a-z-]+)([^|;&\n]*)`, 'g')
const PR_ARG_VERBS = new Set(['view', 'diff', 'checkout', 'checks', 'merge', 'review', 'edit', 'comment', 'close', 'reopen', 'ready'])
const READ_VERBS = new Set(['view', 'diff', 'checkout', 'review'])
const PR_URL_RE = /github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)/
// Searching for a PR's address or writing it down does nothing to the PR.
const ONLY_TEXT_RE = new RegExp(String.raw`(?:${AT_CMD}(?:[ef]?grep|rg|ag|sed|awk|echo|printf)|${GIT}(?:grep|commit|log(?=[^|;&\n]*--grep)))\s(?:"(?:\\[\s\S]|\$(?!\()|[^"\\$])*"|'[^']*'|[^"'|;&\n])*`, 'g')
const API_PR_RE = /\/pulls?\/(\d+)\b/g

// A here-document's body is text being written (a test, a page), not a command
// that ran, unless a shell reads it. `<<` alone can be a shift, a stream or
// quoted text, so one without its end counts only where the cache cut the
// command off and its word looks like one.
const HEREDOC_RE = /(?<!<)<<(?!<)(-?)[ \t]*(?:(['"])([^\n]+?)\2|\\?([^\s'"\\;&|<>()]+))/g
const SHELL_RE = /(?:^|[\s"'/])(?:ba|z|da|k)?sh(?:\s+-s\s.*|(?:\s+-\S+|\s+pipefail)*)["']?\s*$|^\s*ssh(?:\s+-\w+)*\s+[^\s-]\S*\s*$/

function ran(cmd: string): string {
  if (!cmd.includes('<<') || !cmd.includes('\n')) return cmd
  const lines = cmd.split('\n'), kept: string[] = []
  // A line that also closes a `$(` still ends one for some shells.
  const ends = lines.map(text => text.trimEnd().split(')')[0]!)
  const tabbed = ends.map(text => text.replace(/^\t+/, '')), indented = ends.map(text => text.trimStart())
  for (let i = 0; i < lines.length;) {
    const line = lines[i++]!
    kept.push(line)
    for (const m of line.matchAll(HEREDOC_RE)) {
      const word = m[3] ?? m[4]!
      let end = (m[1] ? tabbed : ends).indexOf(word, i)
      if (end < 0) end = indented.indexOf(word, i)
      if (end < 0 && cmd.length >= BASH_COMMAND_CAP && (m[2] || /^[A-Z_]/.test(word))) end = lines.length
      if (end < 0) continue
      const reader = line.slice(0, m.index).split(/[;&|]/).pop()!, piped = /^[^;&|]*\|([^;&]*)/.exec(line.slice(m.index + m[0].length))?.[1]
      if (SHELL_RE.test(reader) || (piped && SHELL_RE.test(piped))) continue
      i = end
      if (i === lines.length) break
    }
  }
  return kept.join('\n')
}

const unquote = (s: string): string => s.replace(/"[^"]*"|'[^']*'/g, ' ')

export const isPush = (cmd: string): boolean => pushes(cmd).length > 0
export const isCommit = (cmd: string): boolean => cmd.includes('commit') && COMMIT_RE.test(ran(cmd))
export const readsCode = (cmd: string): boolean => (cmd.includes('diff') && GIT_DIFF_RE.test(ran(cmd))) || ghPrCommands(cmd).some(c => READ_VERBS.has(c.verb))

/// Each `git push` in a command line with the branches it names (the refspec
/// destination, `HEAD:fix/x` -> `fix/x`); [] for a bare `git push`. A branch
/// delete is not a push.
export function pushes(cmd: string): string[][] {
  const out: string[][] = []
  if (!cmd.includes('push')) return out
  for (const m of ran(cmd).matchAll(PUSH_RE)) {
    const tokens = unquote(m[1]!).trim().split(/\s+/).filter(t => t && !/[<>]/.test(t))
    if (tokens.some(t => t === '--delete' || t === '-d')) continue
    const [, ...refspecs] = tokens.filter(t => !t.startsWith('-'))
    out.push(refspecs
      .map(r => r.replace(/^\+/, '').split(':').pop()!.replace(/^refs\/heads\//, ''))
      .filter(b => b && b !== 'HEAD' && !b.startsWith('$')))
  }
  return out
}

export type GhPrCommand = { verb: string; number?: number; repo?: string; args: string }

/// Every `gh pr <verb>` in a command line, with the PR it names (a number or a
/// PR URL) and its -R/--repo. Quoted text is dropped first so a body's digits
/// never read as a PR number.
export function ghPrCommands(cmd: string): GhPrCommand[] {
  const out: GhPrCommand[] = []
  if (!cmd.includes('gh pr')) return out
  for (const m of ran(cmd).matchAll(GH_PR_RE)) {
    const args = unquote(m[2]!)
    const url = PR_URL_RE.exec(args)
    const num = PR_ARG_VERBS.has(m[1]!) ? /(?:^|\s)#?(\d{1,6})(?=\s|$)/.exec(args) : null
    const repo = url ? `${url[1]}/${url[2]}` : /(?:^|\s)(?:-R|--repo)[\s=]+([^\s/$]+\/[^\s/]+)/.exec(args)?.[1]
    const number = url ? Number(url[3]) : num ? Number(num[1]) : undefined
    out.push({ verb: m[1]!, args, ...(number !== undefined ? { number } : {}), ...(repo ? { repo } : {}) })
  }
  return out
}

/// The `--head` branch of a `gh pr create`, unless it is a shell variable.
export function createHead(args: string): string | undefined {
  const head = /(?:^|\s)(?:--head|-H)[\s=]+(\S+)/.exec(args)?.[1]
  return head && !head.startsWith('-') && !head.startsWith('$') ? head : undefined
}

/// The words of a command up to its end; undefined for one the shell still has to fill in.
function* words(text: string): Generator<string | undefined> {
  const end = /[\s;&|)]/
  let i = 0
  for (;;) {
    while (text[i] === ' ' || text[i] === '\t' || text.startsWith('\\\n', i)) i += text[i] === '\\' ? 2 : 1
    if (i >= text.length || end.test(text[i]!)) return
    let word = '', quote = '', filled = false
    for (; i < text.length && (quote || !end.test(text[i]!)); i++) {
      const c = text[i]!
      if (quote ? c === quote : c === '"' || c === "'") quote = quote ? '' : c
      else if (c === '\\' && quote !== "'") word += quote && !'"\\$`\n'.includes(text[i + 1] ?? '') ? c : (text[++i] ?? '').replace('\n', '')
      else {
        if ((c === '$' || c === '`') && quote !== "'") filled = true
        word += c
      }
    }
    // The cache cut the command off inside of it.
    if (quote) return
    yield filled ? undefined : word
  }
}

const TITLED_RE = new RegExp(String.raw`${AT_CMD}gh\s+pr\s+(create|edit)(?=\s)`, 'g')

/// What PRs were called when they were opened or renamed, by URL. `turns` in order, `refs` the PRs each one was on:
/// a create is paired with the one that is new in its turn, several with several by number. One the `prompt` names
/// was there before.
export function prTitles(turns: Iterable<{ refs?: readonly string[]; prompt?: string; commands: readonly string[] }>): Record<string, string> {
  const titles: Record<string, string> = {}, seen = new Set<string>()
  const numberOf = (url: string): number => Number(PR_URL_RE.exec(url)?.[3])
  const repoOf = (url: string): string | undefined => PR_URL_RE.exec(url)?.slice(1, 3).join('/').toLowerCase()
  for (const { refs = [], prompt = '', commands } of turns) {
    const old = new Set([...prompt.matchAll(new RegExp(PR_URL_RE.source, 'g'))].map(m => `https://${m[0]}`))
    const fresh = refs.filter(url => !seen.has(url) && !old.has(url)).sort((a, b) => numberOf(a) - numberOf(b))
    for (const url of refs) seen.add(url)
    const created: Array<{ title?: string; repo?: string }> = [], renamed: Array<{ number: number; title: string; repo?: string }> = []
    for (const cmd of commands) {
      if (!cmd.includes('gh pr')) continue
      const text = ran(cmd)
      for (const m of text.matchAll(TITLED_RE)) {
        const args = [...words(text.slice(m.index + m[0].length))]
        const option = (name: string, short: string): string | undefined => {
          const at = args.findIndex(arg => arg === name || arg === short)
          return at >= 0 ? args[at + 1] : args.find(arg => arg?.startsWith(`${name}=`))?.slice(name.length + 1)
        }
        const title = option('--title', '-t')?.replace(/\s+/g, ' ').trim().slice(0, 300) || undefined
        const repo = option('--repo', '-R')?.split('/').slice(-2).join('/').toLowerCase()
        if (m[1] === 'create') created.push({ title, repo })
        else if (title && args[0]) renamed.push({ number: Number(PR_URL_RE.exec(args[0])?.[3] ?? args[0].replace('#', '')), title, repo: repoOf(args[0]) ?? repo })
      }
    }
    for (const repo of new Set(fresh.map(repoOf))) {
      const urls = fresh.filter(url => repoOf(url) === repo)
      const own = created.filter(one => one.repo ? one.repo === repo : urls.length === fresh.length)
      // One that failed was run again.
      const paired = urls.length === 1 ? own.slice(-1) : urls.length === own.length ? own : []
      paired.forEach(({ title }, i) => { if (title) titles[urls[i]!] = title })
    }
    for (const { number, title, repo } of renamed) {
      const named = [...seen].filter(url => numberOf(url) === number && (!repo || repoOf(url) === repo))
      if (named.length === 1) titles[named[0]!] = title
    }
  }
  return titles
}

/// PR numbers a command names: `gh pr <verb> N`, a PR URL or an API path, unless it only searches for that or writes it down.
export function prNumbersIn(cmd: string): Set<number> {
  const out = new Set<number>()
  for (const c of ghPrCommands(cmd)) if (c.number !== undefined) out.add(c.number)
  if (!cmd.includes('/pull')) return out
  const text = ran(cmd).replace(ONLY_TEXT_RE, ' ')
  for (const m of text.matchAll(API_PR_RE)) out.add(Number(m[1]))
  for (const m of text.matchAll(new RegExp(PR_URL_RE.source, 'g'))) out.add(Number(m[3]))
  return out
}

/// PR numbers a command reads by number (gh pr view/diff/checkout/review N).
export function readPrNumbers(cmd: string): number[] {
  return ghPrCommands(cmd).filter(c => READ_VERBS.has(c.verb) && c.number !== undefined).map(c => c.number!)
}

export function reviewVerdict(args: string): 'approve' | 'request-changes' | 'comment' | 'review' {
  if (/(?:^|\s)(?:--approve|-a)\b/.test(args)) return 'approve'
  if (/(?:^|\s)(?:--request-changes|-r)\b/.test(args)) return 'request-changes'
  if (/(?:^|\s)(?:--comment|-c)\b/.test(args)) return 'comment'
  return 'review'
}

export const FOLLOW_UP_GAP_MS = 10 * 60 * 1000

/// Start of each follow-up round: pushes more than 10 minutes apart start a new one.
export function roundStarts(pushMs: number[]): number[] {
  const out: number[] = []
  let last = -Infinity
  for (const ms of [...pushMs].sort((a, b) => a - b)) {
    if (ms - last > FOLLOW_UP_GAP_MS) out.push(ms)
    last = ms
  }
  return out
}

export const rounds = (pushMs: number[]): number => roundStarts(pushMs).length

export function callCommands(call: { toolSequence?: Array<Array<{ command?: string }>> }): string[] {
  const out: string[] = []
  for (const step of call.toolSequence ?? []) for (const t of step) if (t.command) out.push(t.command)
  return out
}
