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
const API_PR_RE = /\/pulls?\/(\d+)\b/g

/// One command of a line. `raw` is its text without the commands inside of it, `plain` what of that isn't quoted.
/// Its output goes `into` the next one of a pipe, or fills in a part of the one it is `within`.
type Command = { raw: string; plain: string; into?: Command; within?: Command; shell?: boolean; fed?: boolean }

const SHELL = String.raw`(?:(?:(?:ba|z|da|k|c|fi|pw)?sh|ssh|su|wsl)(?:\.exe)?|\$\{?SHELL\}?)`
const SHELL_RE = new RegExp(String.raw`(?:^|[\s/])(?:${SHELL}|eval|source|sudo\s+-[is])(?=\s|$)|^\s*\.\s`)
const QUOTED_SHELL_RE = new RegExp(String.raw`(["'])(?:[^"'\n]*[\\/])?${SHELL}\1`)
const GROUP_END_RE = /^\s*(?:\(\)|\}|(?:done|fi|esac)(?![\w-]))/
const FEEDS_RE = /(?:^|\s)(?:xargs|parallel|while)\s/
const LEAD_RE = /^\s*(?:(?:if|then|elif|else|do|while|until|time|nohup|exec|sudo|command|env|!|\{|\w+=\S*)\s+)*/
// Searching for a PR's address or writing it down does nothing to the PR. A git command can only ask for its ref.
const ONLY_TEXT_RE = /^(?:(?:[efz]?grep|rg|ag|ack|sed|awk|echo|printf|test|\[\[?|perl\s+-\w*[pn]\w*|git(?![\s\S]*\/pull\/\d+\/))(?=\s|$)|(?:cat|tee)\s[\s\S]*<<<)/
const GH_TEXT_RE = /(?:--(?:body|notes|title|subject)|\s-[bnt]|\sbody)[=\s]\s*(?:"(?:[^"\\]|\\[\s\S])*"|'[^']*'|\S+)/g
const HEREDOC_RE = /<<(-?)[ \t]*(?:(['"])([^\n]+?)\2|(\\?)([^\s'"\\;&|<>()`]+))/y
const ANSI_QUOTE_RE = /'[^'\\]*(?:\\[\s\S][^'\\]*)*'/y
const WRITES_TO_RE = />\s*["']?([^\s"'<>&|;]+)|\btee\s+(?:-a\s+)?["']?([^\s"']+)|^\s*(\w+)=/g

/// Where a here-document that starts at `from` ends, and where the line goes on. A line that also closes a `$(` ends
/// one in there for some shells. Without an end it is none, unless the cache cut the command off.
function endOf(cmd: string, from: number, word: string, tabs: boolean, inside: boolean): [end: number, next: number] | undefined {
  let loose: [number, number] | undefined
  for (let at = from; at < cmd.length;) {
    const stop = cmd.indexOf('\n', at), next = stop < 0 ? cmd.length : stop + 1
    const line = cmd.slice(at, stop < 0 ? undefined : stop), text = tabs ? line.replace(/^\t+/, '') : line
    if (text === word) return [at, next]
    if (inside && text.startsWith(`${word})`)) return [at, at + line.length - text.length + word.length]
    if (line.trim() === word) loose ??= [at, next]
    at = next
  }
  return loose ?? (cmd.length >= BASH_COMMAND_CAP ? [cmd.length, cmd.length] : undefined)
}

/// What of a command line runs, and what of that can ask for a PR. A here-document is text being written (a test, a
/// page) unless a shell reads it, only what the shell fills in there runs: `inText` reads such a text.
function read(cmd: string, inText = false): { ran: string; asks: string } {
  const commands: Command[] = [], kept: Array<string | { by: Command; text: string; filled: boolean }> = []
  // The quotes and brackets around this place, each with the command it is in.
  const open: Array<{ end: string; around: Command; sum?: boolean }> = []
  const start = (within?: Command): Command => { const one: Command = { raw: '', plain: '', within }; commands.push(one); return one }
  let at = start(), waiting: Array<{ by: Command; word: string; tabs: boolean; filled: boolean }> = [], broken = false
  for (let i = 0; i < cmd.length;) {
    const c = cmd[i]!, two = cmd.slice(i, i + 2), top = open.at(-1), end = top?.end ?? '', quoted = end === '"' || (inText && !top)
    let take = 1, plain = quoted ? '' : c
    if (c === '\\') {
      take = 2
      if (!quoted) plain = (cmd[i + 1] ?? '').replace('\n', ' ')
    } else if (c === end) {
      open.pop()
      at = top!.around
      if (c === '"') plain = ''
    } else if (c === '`' || two === '$(' || (!quoted && c === '(')) {
      take = two === '$(' ? 2 : 1
      if (!inText || top) { at.raw += ' '; at.plain += c === '(' ? c : ' ' }
      open.push({ end: c === '`' ? c : ')', around: at, sum: top?.sum || (c === '(' && cmd[i - 1] === '(') })
      at = start(at)
      kept.push(cmd.slice(i, i + take))
      i += take
      continue
    } else if (quoted) {
      if (!top) { i++; continue }
    } else if (c === '"') {
      open.push({ end: c, around: at })
      plain = ''
    } else if (c === "'") {
      ANSI_QUOTE_RE.lastIndex = i
      const close = cmd[i - 1] === '$' ? ANSI_QUOTE_RE.test(cmd) ? ANSI_QUOTE_RE.lastIndex : 0 : cmd.indexOf(c, i + 1) + 1
      if (!close) broken = true
      take = (close || cmd.length) - i
      plain = ''
    } else if (c === '#' && (i === 0 || /[\s;&|(]/.test(cmd[i - 1]!))) {
      const stop = cmd.indexOf('\n', i)
      i = stop < 0 ? cmd.length : stop
      continue
    } else if (two === '<<' && !top?.sum) {
      HEREDOC_RE.lastIndex = i
      const m = HEREDOC_RE.exec(cmd)
      if (m) waiting.push({ by: at, word: m[3] ?? m[5]!, tabs: !!m[1], filled: !m[2] && !m[4] })
      take = m?.[0].length ?? 2
      plain = ' <<'
    } else if (c === '\n' || c === ';' || c === '|' || (c === '&' && !/[<>]/.test(cmd[i - 1] ?? '') && cmd[i + 1] !== '>')) {
      if (two === '|&') take = 2
      kept.push(cmd.slice(i, i + take))
      i += take
      if (c === '\n') for (const { word, tabs, ...doc } of waiting.splice(0)) {
        const found = endOf(cmd, i, word, tabs, end === ')')
        if (!found) continue
        kept.push({ ...doc, text: cmd.slice(i, found[0]) })
        i = found[1]
      }
      if (at.raw.trim()) {
        const next = start(at.within)
        if (c === '|' && two !== '||') at.into = next
        at = next
      }
      continue
    }
    at.raw += cmd.slice(i, i + take)
    at.plain += plain
    kept.push(cmd.slice(i, i + take))
    i += take
  }
  // Not read right, or no command: better too much than a push that is lost.
  if ((broken || open.length > 0) && cmd.length < BASH_COMMAND_CAP) return { ran: cmd, asks: cmd }

  let group = false
  for (const one of [...commands].reverse()) {
    one.fed = !!one.into && (one.into.shell || one.into.fed || FEEDS_RE.test(one.into.plain))
    one.shell = SHELL_RE.test(one.plain) || QUOTED_SHELL_RE.test(one.raw) || one.into?.shell || group
    // What a group or loop prints is all from commands before its end.
    group ||= !!one.into?.shell && GROUP_END_RE.test(one.plain)
  }
  for (const one of commands) one.shell ||= one.within?.shell
  const asks = commands.flatMap(one => {
    const text = one.plain.replace(LEAD_RE, '')
    if (ONLY_TEXT_RE.test(text) && !one.shell && !one.fed) return []
    return [text.startsWith('gh ') ? one.raw.replace(GH_TEXT_RE, ' ') : one.raw]
  })
  const runs = (by: Command): boolean => {
    if (by.shell) return true
    const place = commands.indexOf(by), later = commands.slice(place + 1)
    // The input of a whole group or loop.
    if (GROUP_END_RE.test(by.plain) && commands.slice(0, place).some(one => one.shell)) return true
    const names = [by, by.into, by.within].flatMap(one => [...(one?.raw ?? '').matchAll(WRITES_TO_RE)].map(m => (m[1] ?? m[2] ?? m[3]!).split('/').pop()!)).filter(Boolean)
    const named = (text: string): string[] => text.split(/[\s"'/=${}]+/).filter(Boolean)
    return names.length > 0 && later.some(one => (one.shell ? named(one.raw) : named(one.raw.replace(LEAD_RE, '').split(/\s/, 1)[0]!).slice(-1)).some(name => names.includes(name)))
  }
  const ran = kept.map(part => {
    if (typeof part === 'string') return part
    const inner = runs(part.by) ? read(part.text) : part.filled ? read(part.text, true) : undefined
    if (inner) asks.push(inner.asks)
    return inner ? `${inner.ran}\n` : ''
  }).join('')
  return { ran, asks: asks.join('\n') }
}

const ran = (cmd: string): string => cmd.includes('<<') && cmd.includes('\n') ? read(cmd).ran : cmd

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
    const num = PR_ARG_VERBS.has(m[1]!) ? /(?:^|\s)#?(\d{1,6})(?=[\s)]|$)/.exec(args) : null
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
  const text = read(cmd).asks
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
