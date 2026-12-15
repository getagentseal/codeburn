import { createHmac } from 'node:crypto'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

import type { FieldSpec, RawLineCollector } from './parser.js'
import { BASH_TOOLS } from './classifier.js'

/// Raising it makes every build re-read live files, newest first, without a
/// schema change. A file row records the level it was last read at.
export const FIELDS_VERSION = 1

/// The activity classifier's version: raising it re-reads live files so their
/// categories are derived again.
export const CLASSIFIER_VERSION = 1

/// The fields captured from each record, the same way whatever the record's size.
export const RECORD_SPEC: Record<string, FieldSpec> = {
  type: true, subtype: true, uuid: true, timestamp: true, sessionId: true, agentId: true, isSidechain: true, isMeta: true,
  entrypoint: true, permissionMode: true, promptSource: true, version: true, cwd: true, gitBranch: true,
  requestedModel: true, attributionSkill: true, attributionMcpServer: true, attributionAgent: true, attributionPlugin: true,
  thinkingDurationMs: true, apiErrorStatus: true, isApiErrorMessage: true, isCompactSummary: true,
  durationMs: true, messageCount: true, hookCount: true, hookErrors: ['size'], imagePasteIds: ['size'], prUrl: true,
  compactMetadata: { trigger: true, preTokens: true, durationMs: true },
  attachment: { type: true, commandMode: true, isMeta: true, origin: { kind: true }, prompt: ['size'] },
  message: {
    id: true, model: true, stop_reason: true,
    usage: { service_tier: true, inference_geo: true, server_tool_use: { web_fetch_requests: true }, output_tokens_details: { thinking_tokens: true } },
    content: [{ type: true, id: true, name: true, tool_use_id: true, is_error: true, content: 'size', text: 'size' }],
  },
  toolUseResult: { durationMs: true, durationSeconds: true, success: true, interrupted: true, agentId: true, structuredPatch: [{ lines: ['first'] }] },
}

// ── Privacy: the only place a value from a log becomes a stored string ──────
//
// Kept: names, counts, times, durations, sizes, flags. Never stored: prompt
// text, replies, thinking, command text, tool arguments or output, file
// contents, file paths, titles. Enumerated fields take a closed list; anything
// else becomes "other".

export type NameKind =
  | 'tool' | 'mcp' | 'skill' | 'subagent' | 'plugin' | 'agent_type' | 'branch' | 'project' | 'config_root' | 'host' | 'repo'
  | 'command' | 'ext' | 'entrypoint' | 'stop' | 'effort' | 'tier' | 'geo' | 'model' | 'version' | 'permission' | 'prompt_source'
  | 'category' | 'trigger' | 'agent_id'

/// Kinds a person chose themselves: never sent anywhere by default.
export const USER_CHOSEN: ReadonlySet<NameKind> = new Set(['branch', 'project', 'skill', 'mcp', 'plugin', 'agent_type', 'subagent', 'config_root', 'host', 'repo'])
export const isUserChosen = (kind: NameKind, name: string) => USER_CHOSEN.has(kind) || (kind === 'tool' && name.startsWith('mcp__'))

const CLOSED: Partial<Record<NameKind, ReadonlySet<string>>> = {
  stop: new Set(['end_turn', 'tool_use', 'max_tokens', 'stop_sequence', 'pause_turn', 'refusal', 'model_context_window_exceeded']),
  tier: new Set(['standard', 'priority', 'batch', 'flex']),
  effort: new Set(['low', 'medium', 'high', 'xhigh', 'max']),
  permission: new Set(['default', 'acceptEdits', 'plan', 'bypassPermissions', 'auto', 'dontAsk']),
  trigger: new Set(['auto', 'manual']),
  category: new Set(['coding', 'debugging', 'feature', 'refactoring', 'testing', 'exploration', 'planning', 'delegation', 'git', 'build/deploy', 'conversation',
    'brainstorming', 'general']),
}

const PATTERN: Partial<Record<NameKind, RegExp>> = {
  entrypoint: /^[a-z][a-z0-9_-]{0,31}$/,
  geo: /^[a-z][a-z0-9_-]{0,31}$/,
  prompt_source: /^[a-z][a-z0-9_-]{0,31}$/,
  version: /^\d+(?:\.\d+){1,3}(?:[-+][\w.]{1,20})?$/,
  model: /^[\w.:@/[\]-]{1,100}$/,
  agent_id: /^[\w-]{1,80}$/,
  tool: /^[\w.:@+-]{1,100}$/,
  mcp: /^[\w.:@+-]{1,100}$/,
  skill: /^[\w.:@+-]{1,100}$/,
  subagent: /^[\w.:@+-]{1,100}$/,
  plugin: /^[\w.:@+-]{1,100}$/,
  agent_type: /^[\w.:@+-]{1,100}$/,
  branch: /^(?!.*\.\.)[\w.+/-]{1,120}$/,
  project: /^[^\x00-\x1f\x7f/\\]{1,100}$/,
  host: /^[a-z0-9.-]{1,100}$/,
  repo: /^[\w.-]{1,100}\/[\w.-]{1,100}$/,
  config_root: /^(?:default|custom):d_[0-9a-f]{16}$/,
  command: /^[\w.-]{1,32}$/,
  ext: /^[a-z0-9]{1,16}$/,
}

const COMMANDS: ReadonlySet<string> = new Set(`
git gh npm npx pnpm yarn bun bunx node deno tsx ts-node tsc vitest jest mocha pytest python python3 pip pip3 pipx uv uvx poetry conda ruby gem bundle rake
rails go gofmt cargo rustc rustup make cmake ninja bazel gradle mvn java javac kotlin swift swiftc xcodebuild xcrun pod dotnet php composer perl lua
docker docker-compose podman kubectl helm terraform aws gcloud az fly vercel netlify heroku wrangler firebase supabase railway
ls cat head tail less more grep egrep rg ag fd find sed awk cut sort uniq wc tr xargs tee diff patch cmp comm jq yq file stat du df tree realpath
basename dirname readlink cd pwd echo printf export env set unset source true false test sleep wait time timeout watch yes seq date cal
mkdir rmdir rm cp mv ln touch chmod chown chgrp install tar zip unzip gzip gunzip bzip2 xz zstd 7z
curl wget ssh scp rsync sftp nc ping dig nslookup host traceroute netstat lsof ifconfig ip
ps top htop kill killall pkill pgrep nohup nice renice uptime free vmstat iostat sysctl launchctl systemctl journalctl service crontab
brew apt apt-get yum dnf pacman apk snap port
open xdg-open pbcopy pbpaste say osascript defaults plutil codesign security spctl sw_vers mdfind mdls
which whereis type command alias history clear exit bash sh zsh fish
sqlite3 psql mysql redis-cli mongo mongosh
eslint prettier biome stylelint black ruff flake8 mypy pyright isort pylint rubocop golangci-lint shellcheck clippy
webpack vite esbuild rollup parcel turbo nx lerna next nuxt astro remix expo react-native ng vue svelte-kit
playwright cypress puppeteer storybook
ffmpeg ffprobe convert magick sips
openssl gpg base64 md5 md5sum shasum sha256sum
code cursor vim nvim nano emacs
codeburn claude codex gemini ollama
for while if do done then fi case esac function return break continue shift eval exec trap read
pm2 tmux screen
`.trim().split(/\s+/))

const EXTENSIONS: ReadonlySet<string> = new Set(`
ts tsx js jsx mjs cjs json jsonl md mdx txt py pyi rb go rs java kt kts swift m mm h hpp c cc cpp cs php pl lua sh bash zsh fish ps1
html htm css scss sass less vue svelte astro yaml yml toml ini cfg conf env xml svg sql graphql gql proto lock csv tsv
png jpg jpeg gif webp ico pdf ipynb dockerfile tf hcl gradle plist xcconfig storyboard xib pbxproj entitlements strings
r jl scala clj ex exs erl hs ml dart zig nim sol vy wasm
`.trim().split(/\s+/))

/// A name of `kind`, cleaned, or null when the value cannot be one.
export function cleanName(kind: NameKind, raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const v = raw.trim()
  if (!v) return null
  const closed = CLOSED[kind]
  if (closed) return closed.has(v) ? v : 'other'
  return PATTERN[kind]!.test(v) ? v : 'other'
}

/// The first word of a shell command, when it is a common command name.
export function commandWord(command: string): string {
  const word = command.trim().split(/\s+/)[0] ?? ''
  return COMMANDS.has(word) ? word : 'other'
}

/// The extension of a file path, when it is a common one.
export function fileExt(path: string): string {
  const leaf = path.split(/[/\\]/).pop() ?? ''
  const dot = leaf.lastIndexOf('.')
  const ext = (dot <= 0 ? leaf : leaf.slice(dot + 1)).toLowerCase()
  return EXTENSIONS.has(ext) ? ext : 'other'
}

const ID = /^[\w-]{1,80}$/
const digest = (secret: string, v: string) => createHmac('sha256', secret).update(v).digest('hex').slice(0, 16)

/// An id as stored: itself when it fits the id form, else a digest under the
/// store's secret, so copies still match while no raw text is kept. Empty or
/// not a string: no id.
export function idOf(v: unknown, secret: string): string | null {
  if (typeof v !== 'string' || !v) return null
  return ID.test(v) ? v : `d_${digest(secret, v)}`
}

/// A Claude config folder as stored: whether it is the default one, and a
/// digest of its path under the store's secret; never the path.
export function configRootName(dir: string, secret: string): string {
  return `${resolve(dir) === resolve(join(homedir(), '.claude')) ? 'default' : 'custom'}:d_${digest(secret, resolve(dir))}`
}

const cleanCommit = (v: unknown): string | null => typeof v === 'string' && /^[0-9a-f]{7,40}$/i.test(v) ? v.toLowerCase() : null
const num = (v: unknown): number | null => typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : null

/// The project folder's leaf name as sync names it, and a keyed digest of the path.
export function projectOf(cwd: string | undefined, secret: string): { leaf: string | null; digest: string | null } {
  if (!cwd) return { leaf: null, digest: null }
  const normalized = cwd.trim().replace(/\\/g, '/').replace(/\/+$/, '')
  return { leaf: cleanName('project', normalized.split('/').filter(Boolean).pop()), digest: digest(secret, normalized) }
}

const PR_URL = /^https?:\/\/(?:[^@/?#\s]*@)?([a-z0-9.-]{1,100})(?::\d{1,5})?\/([\w.-]{1,100}\/[\w.-]{1,100})\/pull\/(\d{1,9})(?:[/?#].*)?$/i
export function prOf(url: string): { host: string; repo: string; number: number } | null {
  const m = PR_URL.exec(url.trim())
  return m ? { host: m[1]!.toLowerCase(), repo: m[2]!, number: Number(m[3]) } : null
}

const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,9})?)?(?:Z|[+-]\d\d:?\d\d)?$/
const DAY = /^\d{4}-\d\d-\d\d$/
const KEY = /^(?:[\w-]{1,80}|claude:[\dT:.+Z-]{10,40})(?::advisor:\d+)?(?:#\d+)?$/
const PRINTABLE = (max: number) => new RegExp(`^[^\\x00-\\x1f\\x7f]{0,${max}}$`)
const set = (...v: string[]) => new Set(v)
const NAME_KINDS = set('tool', 'mcp', 'skill', 'subagent', 'plugin', 'agent_type', 'branch', 'project', 'config_root', 'host', 'repo', 'command', 'ext', 'entrypoint',
  'stop', 'effort', 'tier', 'geo', 'model', 'version', 'permission', 'prompt_source', 'category', 'trigger', 'agent_id')
type Grammar = RegExp | ReadonlySet<string> | 'internal' | 'name'

/// Every text column of every table and the only values it may hold. A value
/// that does not fit never reaches the column.
export const COLUMN_GRAMMAR: Record<string, Record<string, Grammar>> = {
  meta: { key: 'internal', value: 'internal' },
  files: { path: 'internal', read_at: ISO, failed_at: ISO, gone_at: ISO },
  calls: { provider: set('claude'), dedup_key: KEY, claim_key: KEY, day: DAY, ts: ISO, model: /^[\w.:@/[\]-]{1,100}$/, speed: set('standard', 'fast'),
    cost_basis: set('recorded', 'included', 'estimated', 'unpriced', 'calculated') },
  days: { provider: set('claude'), day: DAY, state: set('current', 'pending', 'imported') },
  legacy_days: { provider: set('claude'), day: DAY },
  facts_pending: { provider: set('claude'), day: DAY },
  names: { kind: NAME_KINDS, name: 'name' },
  sessions: { session_id: ID, agent_id: ID, parent_session_id: ID, source_kind: set('config', 'desktop', 'desktop-agent'), project_digest: /^[0-9a-f]{16}$/, first_ts: ISO, last_ts: ISO },
  turns: { uuid: ID, ts: ISO, day: DAY },
  tool_uses: { tool_use_id: ID, status: set('ok', 'error', 'interrupted') },
  tool_use_commits: { commit_id: /^[0-9a-f]{7,40}$/, kind: set('made', 'printed') },
  turn_prs: { how: set('link', 'prompt', 'carried') },
  events: { uuid: ID, ts: ISO, day: DAY, kind: set('compaction', 'turn_duration', 'hook_summary', 'hook_error', 'api_error', 'permission_mode', 'version_change',
    'local_command', 'subagent_result', 'queued', 'system_other') },
  identity_marks: { account: /^[0-9a-f]{12}$/, label: PRINTABLE(256), plan: PRINTABLE(256), observed_at: ISO },
  day_facts: { provider: set('claude'), day: DAY, kind: set('tool', 'mcp', 'skill', 'subagent', 'model', 'project', 'account', 'entrypoint', 'category', 'pr', 'config'),
    key: PRINTABLE(300) },
}

/// Whether a text value may sit in a column; `kind` is the name's kind for `names.name`.
export function textOk(table: string, column: string, value: string, kind?: string): boolean {
  const g = COLUMN_GRAMMAR[table]?.[column]
  if (g === undefined) return false
  if (g === 'internal') return true
  if (g === 'name') return !!kind && NAME_KINDS.has(kind) && cleanName(kind as NameKind, value) === value
  return g instanceof RegExp ? g.test(value) : g.has(value)
}

// ── Capture ──────────────────────────────────────────────────────────────

export type EventKind = 'compaction' | 'turn_duration' | 'hook_summary' | 'hook_error' | 'api_error' | 'permission_mode' | 'version_change'
  | 'local_command' | 'subagent_result' | 'queued' | 'system_other'

type Name = [NameKind, string | null]
export type Prompt = { uuid: string | null; ts: string; sessionId: string; permission: Name; source: Name; bytes: number; images: number; meta: boolean; branch: Name }
export type MsgFacts = {
  entrypoint?: Name; stop?: Name; tier?: Name; geo?: Name; requested?: Name; webFetch?: number | null
  attrSkill?: Name; attrMcp?: Name; attrAgent?: Name; attrPlugin?: Name; thinking?: number | null; apiError?: number | null; cwd?: string
  thinkingTokens?: number
  toolIds: Map<string, string[]>
}
export type ResultFacts = { error: boolean; bytes: number | null; ms: number | null; interrupted: boolean; failed: boolean; added: number; removed: number }
export type Event = { uuid: string | null; ts: string; kind: EventKind; n1: number | null; n2: number | null; label: Name | null }

export type Capture = {
  collector: RawLineCollector
  prompts: Prompt[]
  msgs: Map<string, MsgFacts>
  results: Map<string, ResultFacts>
  events: Event[]
  prLinks: Set<string>
  sessionId: string | null
  agentId: string | null
  version: string | null
}

const isTrue = (v: unknown) => v === true
const str = (v: unknown) => typeof v === 'string' ? v : undefined
export const cleanTs = (v: unknown) => typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,9})?)?(?:Z|[+-]\d\d:?\d\d)?$/.test(v) ? v : ''

export function newCapture(secret: string): Capture {
  const cleanId = (v: unknown) => idOf(v, secret)
  let permission: string | undefined
  const cap: Capture = {
    collector: { spec: RECORD_SPEC, line: f => take(f), reset: () => clear() },
    prompts: [], msgs: new Map(), results: new Map(), events: [], prLinks: new Set(), sessionId: null, agentId: null, version: null,
  }
  const clear = () => {
    permission = undefined
    cap.prompts = []; cap.msgs = new Map(); cap.results = new Map(); cap.events = []; cap.prLinks = new Set()
    cap.sessionId = null; cap.agentId = null; cap.version = null
  }
  const event = (f: Record<string, unknown>, kind: EventKind, n1: unknown = null, n2: unknown = null, label: Name | null = null) =>
    cap.events.push({ uuid: cleanId(f['uuid']), ts: cleanTs(f['timestamp']), kind, n1: num(n1), n2: num(n2), label })
  const take = (f: Record<string, unknown>) => {
    const type = f['type']
    const ts = cleanTs(f['timestamp'])
    cap.sessionId ??= cleanId(f['sessionId'])
    cap.agentId ??= cleanId(f['agentId'])
    const version = cleanName('version', f['version'])
    if (version && version !== cap.version) {
      if (ts) event(f, 'version_change', null, null, ['version', version])
      cap.version = version
    }
    const msg = (f['message'] ?? {}) as Record<string, unknown>
    const content = Array.isArray(msg['content']) ? msg['content'] as Record<string, unknown>[] : null
    if (type === 'assistant') {
      const key = str(msg['id']) ?? `claude:${ts}`
      const m: MsgFacts = cap.msgs.get(key) ?? { toolIds: new Map() }
      const usage = (msg['usage'] ?? {}) as Record<string, unknown>
      const set = <K extends keyof MsgFacts>(k: K, v: MsgFacts[K] | undefined) => { if (v !== undefined && !(Array.isArray(v) && v[1] === null)) m[k] = v }
      set('entrypoint', ['entrypoint', cleanName('entrypoint', f['entrypoint'])])
      set('stop', ['stop', cleanName('stop', msg['stop_reason'])])
      set('tier', ['tier', cleanName('tier', usage['service_tier'])])
      set('geo', ['geo', cleanName('geo', usage['inference_geo'])])
      set('requested', ['model', cleanName('model', f['requestedModel'])])
      set('webFetch', num((usage['server_tool_use'] as Record<string, unknown> | undefined)?.['web_fetch_requests']) ?? undefined)
      set('attrSkill', ['skill', cleanName('skill', f['attributionSkill'])])
      set('attrMcp', ['mcp', cleanName('mcp', f['attributionMcpServer'])])
      set('attrAgent', ['subagent', cleanName('subagent', f['attributionAgent'])])
      set('attrPlugin', ['plugin', cleanName('plugin', f['attributionPlugin'])])
      set('thinking', num(f['thinkingDurationMs']) ?? undefined)
      set('apiError', num(f['apiErrorStatus']) ?? undefined)
      set('thinkingTokens', num((usage['output_tokens_details'] as Record<string, unknown> | undefined)?.['thinking_tokens']) ?? undefined)
      if (typeof f['cwd'] === 'string' && f['cwd']) m.cwd = f['cwd']
      for (const b of content ?? []) {
        const id = cleanId(b?.['id'])
        if (b?.['type'] !== 'tool_use' || !id || typeof b['name'] !== 'string') continue
        const ids = m.toolIds.get(b['name']) ?? []
        if (!ids.includes(id)) ids.push(id)
        m.toolIds.set(b['name'], ids)
      }
      cap.msgs.set(key, m)
      if (isTrue(f['isApiErrorMessage'])) event(f, 'api_error', f['apiErrorStatus'])
      return
    }
    if (type === 'user') {
      const tur = (f['toolUseResult'] ?? null) as Record<string, unknown> | null
      const results = (content ?? []).filter(b => b?.['type'] === 'tool_result' && !!cleanId(b['tool_use_id']))
      const single = results.length === 1
      let added = 0
      let removed = 0
      for (const hunk of Array.isArray(tur?.['structuredPatch']) ? tur['structuredPatch'] as unknown[] : []) {
        const lines = (hunk as Record<string, unknown> | null)?.['lines']
        for (const c of Array.isArray(lines) ? lines : []) { if (c === '+') added++; else if (c === '-') removed++ }
      }
      for (const b of results) {
        const seconds = num(tur?.['durationSeconds'])
        cap.results.set(cleanId(b['tool_use_id'])!, {
          error: isTrue(b['is_error']), bytes: num(b['content']),
          ms: single ? num(tur?.['durationMs']) ?? (seconds === null ? null : seconds * 1000) : null,
          interrupted: single && isTrue(tur?.['interrupted']), failed: single && tur?.['success'] === false, added, removed,
        })
      }
      if (single && typeof tur?.['agentId'] === 'string') event(f, 'subagent_result', null, null, ['agent_id', cleanName('agent_id', tur['agentId'])])
      const textBytes = typeof msg['content'] === 'number' ? msg['content'] - 2
        : (content ?? []).reduce((n, b) => n + (b?.['type'] === 'text' && typeof b['text'] === 'number' ? b['text'] - 2 : 0), 0)
      if (textBytes > 0) {
        const pasted = Array.isArray(f['imagePasteIds']) ? f['imagePasteIds'].length : 0
        cap.prompts.push({
          uuid: cleanId(f['uuid']), ts, sessionId: str(f['sessionId']) ?? '',
          permission: ['permission', cleanName('permission', f['permissionMode']) ?? cleanName('permission', permission)],
          source: ['prompt_source', cleanName('prompt_source', f['promptSource'])], bytes: textBytes,
          images: Math.max(pasted, (content ?? []).filter(b => b?.['type'] === 'image').length),
          meta: isTrue(f['isMeta']) || isTrue(f['isCompactSummary']), branch: ['branch', cleanName('branch', f['gitBranch'])],
        })
      }
      return
    }
    if (type === 'attachment') {
      const a = (f['attachment'] ?? {}) as Record<string, unknown>
      const origin = (a['origin'] ?? {}) as Record<string, unknown>
      if (a['type'] === 'queued_command' && a['commandMode'] === 'prompt' && a['isMeta'] !== true && (origin['kind'] ?? 'human') === 'human' && typeof a['prompt'] === 'number' && a['prompt'] > 2 && ts) {
        cap.prompts.push({
          uuid: cleanId(f['uuid']), ts, sessionId: str(f['sessionId']) ?? '', permission: ['permission', cleanName('permission', permission)],
          source: ['prompt_source', 'queued'], bytes: a['prompt'] - 2, images: 0, meta: false, branch: ['branch', cleanName('branch', f['gitBranch'])],
        })
        event(f, 'queued')
      } else if (a['type'] === 'hook_blocking_error') event(f, 'hook_error')
      return
    }
    if (type === 'system') {
      const sub = f['subtype']
      const cm = (f['compactMetadata'] ?? {}) as Record<string, unknown>
      if (sub === 'compact_boundary') event(f, 'compaction', cm['preTokens'], cm['durationMs'], ['trigger', cleanName('trigger', cm['trigger'])])
      else if (sub === 'turn_duration') event(f, 'turn_duration', f['durationMs'], f['messageCount'])
      else if (sub === 'stop_hook_summary') event(f, 'hook_summary', f['hookCount'], Array.isArray(f['hookErrors']) ? f['hookErrors'].length : null)
      else if (sub === 'api_error') event(f, 'api_error', f['apiErrorStatus'])
      else if (sub === 'local_command') event(f, 'local_command')
      else event(f, 'system_other')
      return
    }
    if (type === 'permission-mode') {
      permission = str(f['permissionMode'])
      event(f, 'permission_mode', null, null, ['permission', cleanName('permission', permission)])
      return
    }
    if (type === 'pr-link' && typeof f['prUrl'] === 'string') cap.prLinks.add(f['prUrl'])
  }
  return cap
}

export { BASH_TOOLS, cleanCommit, num }
