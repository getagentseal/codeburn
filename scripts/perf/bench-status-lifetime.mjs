#!/usr/bin/env node
// Warm `serve --stdio` lifetime status on a large synthetic history: Claude
// sessions with PR links and sub-agents (with .meta.json side files), Codex
// sessions, and two Claude identities. Synthetic only; writes under --home.
//
//   node scripts/perf/bench-status-lifetime.mjs --home <tmp dir> [--cli dist/cli.js] [--sessions 4000] [--runs 5] [--out answers.json] [--cpu-prof dir]
//
// Each timed request reorders the same flags, so the output memo misses while
// the parse memo stays warm: the time is the aggregation after a warm parse.

import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { ServeClient, assertIsolatedHome, isolatedEnv, processRssBytes, stats } from './lib.mjs'

const { values: opt } = parseArgs({
  options: {
    home: { type: 'string' },
    cli: { type: 'string', default: '' },
    sessions: { type: 'string', default: '4000' },
    days: { type: 'string', default: '500' },
    runs: { type: 'string', default: '5' },
    out: { type: 'string', default: '' },
    'cpu-prof': { type: 'string', default: '' },
  },
})
if (!opt.home) throw new Error('--home is required')
const HOME = resolve(opt.home)
assertIsolatedHome(HOME)
const SESSIONS = Number(opt.sessions)
const DAYS = Number(opt.days)
const DAY_MS = 86_400_000
const now = new Date()
const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
const at = (daysAgo, minute) => new Date(midnight - daysAgo * DAY_MS + minute * 60_000).toISOString()
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const MODELS = ['claude-sonnet-4-5', 'claude-opus-4-8', 'claude-haiku-4-5']
const PROJECTS = Array.from({ length: 12 }, (_, i) => `/work/repo-${i}`)
const CLAUDE = join(HOME, '.claude')

const user = (sid, ts, cwd, content, extra = {}) => JSON.stringify({ type: 'user', sessionId: sid, timestamp: ts, cwd, gitBranch: extra.branch ?? 'main', message: { role: 'user', content }, ...extra.fields })
const assistant = (sid, ts, cwd, id, model, content, extra = {}) => JSON.stringify({
  type: 'assistant', sessionId: sid, timestamp: ts, cwd, gitBranch: extra.branch ?? 'main', ...extra.fields,
  message: { id, type: 'message', role: 'assistant', model, content, usage: { input_tokens: 500 + (id.length * 37) % 3000, output_tokens: 40 + (id.length * 13) % 800, cache_read_input_tokens: 2000, cache_creation_input_tokens: 300 } },
})
const write = (path, lines) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, lines.join('\n') + '\n') }

// An existing history is reused as it is, so two builds read the same files;
// the cache is always rebuilt.
if (!existsSync(CLAUDE)) {
  for (let i = 0; i < SESSIONS; i++) {
    const cwd = PROJECTS[i % PROJECTS.length]
    const dir = join(CLAUDE, 'projects', cwd.replaceAll('/', '-'))
    const sid = uuid(i)
    const daysAgo = Math.floor((i * DAYS) / SESSIONS) === 0 ? 0 : DAYS - Math.floor((i * DAYS) / SESSIONS)
    const branch = `feat-${i % 40}`
    const pr = i % 4 === 0 ? `https://github.com/acme/${cwd.split('/').pop()}/pull/${i}` : null
    const lines = []
    for (let t = 0; t < 10; t++) {
      const m = 9 * 60 + t * 6
      lines.push(user(sid, at(daysAgo, m), cwd, `task ${t} for ${sid}`, { branch }))
      const content = [{ type: 'text', text: 'ok' }, { type: 'tool_use', id: `tu-${i}-${t}`, name: t % 3 ? 'Read' : 'Bash', input: t % 3 ? { file_path: `${cwd}/f${t}.ts` } : { command: `git push origin ${branch}` } }]
      lines.push(assistant(sid, at(daysAgo, m + 1), cwd, `m-${i}-${t}`, MODELS[(i + t) % 3], content, { branch }))
    }
    if (pr) {
      lines.push(JSON.stringify({ type: 'pr-link', sessionId: sid, timestamp: at(daysAgo, 9 * 60 + 2), cwd, prUrl: pr }))
      for (let a = 0; a < 2; a++) {
        const agent = `a${String(i).padStart(8, '0')}${a}`
        const spawn = `toolu_spawn_${i}_${a}`
        const m = 9 * 60 + 70 + a * 10
        lines.push(assistant(sid, at(daysAgo, m), cwd, `sp-${i}-${a}`, MODELS[0], [{ type: 'tool_use', id: spawn, name: 'Agent', input: { description: `review #${i}` } }], { branch }))
        lines.push(user(sid, at(daysAgo, m + 5), cwd, [{ type: 'tool_result', tool_use_id: spawn, content: 'done' }], { branch, fields: { toolUseResult: { status: 'completed', agentId: agent, content: 'done' } } }))
        const side = { branch, fields: { isSidechain: true, agentId: agent } }
        const sub = [user(sid, at(daysAgo, m + 1), cwd, `review #${i}`, side)]
        for (let c = 0; c < 4; c++) sub.push(assistant(sid, at(daysAgo, m + 1 + c), cwd, `sub-${i}-${a}-${c}`, MODELS[1], [{ type: 'tool_use', id: `st-${i}-${a}-${c}`, name: 'Bash', input: { command: c === 3 ? `git push origin ${branch}` : 'git status' } }], side))
        write(join(dir, sid, 'subagents', `agent-${agent}.jsonl`), sub)
        writeFileSync(join(dir, sid, 'subagents', `agent-${agent}.meta.json`), JSON.stringify({ agentType: 'general-purpose', description: `Review PR #${i}` }))
      }
    }
    write(join(dir, `${sid}.jsonl`), lines)
  }
  for (let c = 0; c < Math.floor(SESSIONS / 8); c++) {
    const daysAgo = DAYS - Math.floor((c * 8 * DAYS) / SESSIONS)
    const d = new Date(midnight - daysAgo * DAY_MS)
    const cwd = PROJECTS[c % PROJECTS.length]
    const lines = [JSON.stringify({ type: 'session_meta', timestamp: at(daysAgo, 600), payload: { cwd, originator: 'codex-cli', session_id: `codex-${c}`, model: 'gpt-5.3-codex' } })]
    const total = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 0 }
    for (let t = 0; t < 6; t++) {
      const ts = at(daysAgo, 600 + t * 5)
      const last = { input_tokens: 1000 + t * 100, cached_input_tokens: 200, output_tokens: 300, reasoning_output_tokens: 50, total_tokens: 1300 + t * 100 }
      for (const k of Object.keys(total)) total[k] += last[k]
      lines.push(JSON.stringify({ type: 'response_item', timestamp: ts, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `task ${t}` }] } }))
      lines.push(JSON.stringify({ type: 'event_msg', timestamp: ts, payload: { type: 'token_count', info: { last_token_usage: last, total_token_usage: { ...total } } } }))
    }
    write(join(HOME, '.codex', 'sessions', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'), `rollout-codex-${c}.jsonl`), lines)
  }
  const configDir = resolve(CLAUDE)
  const identity = (n, daysAgo) => ({ accountHash: `aaaaaaaaaaa${n}`, label: `Org ${n}`, observedAt: new Date(midnight - daysAgo * DAY_MS).toISOString(), configDir })
  write(join(HOME, '.config', 'codeburn', 'identity-log.v1.json'), [JSON.stringify({ version: 1, entries: [identity(1, DAYS + 1), identity(2, Math.floor(DAYS / 2))], labels: {} })])
}
rmSync(join(HOME, '.cache'), { recursive: true, force: true })

const env = isolatedEnv(HOME, {
  CODEBURN_CURSOR_SYNC: '0',
  TZ: process.env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
  ...(opt['cpu-prof'] ? { NODE_OPTIONS: `--cpu-prof --cpu-prof-dir=${resolve(opt['cpu-prof'])}` } : {}),
})
const client = new ServeClient(env, [], opt.cli ? { cmd: process.execPath, args: [resolve(opt.cli)], label: opt.cli } : undefined)
await client.start()
const REQUESTS = {
  all: [['--format', 'menubar-json'], ['--period', 'lifetime'], ['--provider', 'all']],
  claude: [['--format', 'menubar-json'], ['--period', 'lifetime'], ['--provider', 'claude']],
}
const ORDERS = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]
const argv = (flags, r) => ['status', ...ORDERS[r % ORDERS.length].flatMap(i => flags[i])]
const answers = {}
const result = {}
for (const [name, flags] of Object.entries(REQUESTS)) {
  await client.request(`warm-${name}`, argv(flags, 5), 600_000)
  const times = []
  let peak = 0
  for (let r = 0; r < Number(opt.runs); r++) {
    let polling = true
    const poll = (async () => { while (polling) { peak = Math.max(peak, (await processRssBytes(client.pid)) ?? 0); await new Promise(res => setTimeout(res, 50)) } })()
    const res = await client.request(`${name}-${r}`, argv(flags, r), 600_000)
    polling = false
    await poll
    if (!res.ok) throw new Error(res.error)
    times.push(res.completeMs)
    answers[`${name}-${r}`] = res.output
  }
  result[name] = { ...stats(times), peakRssMB: Math.round(peak / 1048576) }
}
await client.close()
if (opt.out) writeFileSync(opt.out, JSON.stringify(answers))
console.log(JSON.stringify({ sessions: SESSIONS, days: DAYS, cli: opt.cli || 'repo dist', result }, null, 2))
