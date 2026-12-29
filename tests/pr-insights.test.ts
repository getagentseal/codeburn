import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { appendFile, mkdtemp, mkdir, writeFile, rm } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'

import { parseAllSessions, clearSessionCache, filterProjectsByDateRange } from '../src/parser.js'
import { loadPricing } from '../src/models.js'
import { nameRuns } from '../src/session-name.js'
import { buildPrAttribution, foldedSessionRows } from '../src/sessions-report.js'
import { buildMenubarPayloadForRange } from '../src/usage-aggregator.js'
import { buildSessionWhy } from '../src/session-why.js'
import { createHead, ghPrCommands, isCommit, isPush, namedPr, prNumbersIn, prTitles, pushes, readsCode, rounds } from '../src/pr-signals.js'
import { BASH_COMMAND_CAP, type ProjectSummary } from '../src/types.js'
import { medianTimeToFirstEditMs } from '../src/workflow-insights.js'

// One orchestrator session in the shape Claude Code writes it: pr-link entries,
// Agent spawns with their results, subagent transcripts whose first user line is
// the run's prompt, and Bash tool_use commands. Modeled on the 10 Oct 2026 case
// where review runs for #1729 and #1712 folded into a stale #24 link.

let tmpDir: string
let configDir: string
const CWD = '/tmp/prins-proj'
const REPO = 'https://github.com/getagentseal/codeburn/pull/'
const PARENT = '22222222-2222-4222-8222-222222222222'
const PR = (n: number) => `${REPO}${n}`

type Tool = { name: string; input: Record<string, unknown>; id?: string }
let msg = 0
const line = (o: Record<string, unknown>) => JSON.stringify({ sessionId: PARENT, cwd: CWD, ...o }) + '\n'
const user = (ts: string, content: unknown, extra: Record<string, unknown> = {}) => line({ type: 'user', timestamp: ts, message: { role: 'user', content }, ...extra })
const asst = (ts: string, tools: Tool[], model = 'claude-sonnet-4-5', extra: Record<string, unknown> = {}) => line({
  type: 'assistant', timestamp: ts, ...extra,
  message: {
    id: `m${msg++}`, type: 'message', role: 'assistant', model,
    content: tools.map((t, i) => ({ type: 'tool_use', id: t.id ?? `tu${msg}_${i}`, name: t.name, input: t.input })),
    usage: { input_tokens: 1000, output_tokens: 500 },
  },
})
const bash = (command: string): Tool => ({ name: 'Bash', input: { command } })
const prLink = (ts: string, n: number) => line({ type: 'pr-link', timestamp: ts, prUrl: PR(n) })
const spawn = (id: string, description: string): Tool => ({ name: 'Agent', id, input: { description, prompt: '', subagent_type: 'general-purpose' } })
const spawnResult = (ts: string, toolUseId: string, agentId: string) =>
  user(ts, [{ type: 'tool_result', tool_use_id: toolUseId, content: 'done' }], { toolUseResult: { status: 'completed', agentId, content: 'done' } })

type Child = { agentId: string; spawnId: string; description: string; prompt: string; at: string; tools: Array<[string, Tool[]]> }

const CHILDREN: Child[] = [
  {
    agentId: 'aR1694', spawnId: 'toolu_r1694', description: 'Review PR 1694 tooltip',
    prompt: 'Read audit-0926/PR-REVIEW-BRIEF.md and follow it. PR #1694 by iamtoruk: "fix(menubar): tooltip" (+40/-3).',
    at: '2026-10-10T08:30:00.000Z',
    tools: [['2026-10-10T08:31:00.000Z', [bash('gh pr view 1694 --json files,commits')]], ['2026-10-10T08:32:00.000Z', [bash('gh pr diff 1694')]]],
  },
  {
    agentId: 'aF1694', spawnId: 'toolu_f1694', description: 'Apply fixes to PR 1694',
    prompt: 'Apply the review fixes to PR #1694 and push them onto its branch.',
    at: '2026-10-10T09:00:00.000Z',
    tools: [
      ['2026-10-10T09:04:00.000Z', [bash('git commit -am "fix: review nits"')]],
      ['2026-10-10T09:05:00.000Z', [bash('git push')]],
      ['2026-10-10T09:08:00.000Z', [bash('git push --force-with-lease')]],
    ],
  },
  {
    agentId: 'aR1729', spawnId: 'toolu_r1729', description: 'Review PR 1729 Claude quota dir',
    prompt: 'Read audit-0926/PR-REVIEW-BRIEF.md and follow it. PR #1729 by renaudjx: "fix(quota): read the Claude login of a non-default CLAUDE_CONFIG_DIR on macOS" (+114/-20).',
    at: '2026-10-10T10:01:00.000Z',
    tools: [['2026-10-10T10:02:00.000Z', [bash('gh pr checkout 1729 && git diff main...HEAD')]]],
  },
  {
    agentId: 'aR1712', spawnId: 'toolu_r1712', description: 'Review PR 1712 Antigravity',
    prompt: 'Read audit-0926/PR-REVIEW-BRIEF.md and follow it. PR #1712 by dcaldr (2 merged PRs here, incl. #1620): "fix(antigravity): robust model resolution" (+80/-4).',
    at: '2026-10-10T10:01:00.000Z',
    tools: [['2026-10-10T10:03:00.000Z', [bash('gh pr view 1712 --json files')]]],
  },
  {
    agentId: 'aMulti', spawnId: 'toolu_multi', description: 'Apply review fixes to PRs 1689-1692',
    prompt: 'Apply the review fixes to PRs 1689-1692, one commit each, and push.',
    at: '2026-10-10T10:01:00.000Z',
    tools: [['2026-10-10T10:20:00.000Z', [bash('git commit -am fix && git push')]]],
  },
]

async function writeTranscripts(): Promise<void> {
  const projDir = join(configDir, 'projects', 'prins-proj')
  const subDir = join(projDir, PARENT, 'subagents')
  await mkdir(subDir, { recursive: true })
  const c = (id: string) => CHILDREN.find(ch => ch.agentId === id)!
  await writeFile(join(projDir, `${PARENT}.jsonl`), [
    user('2026-10-10T07:00:00.000Z', 'look around first'),
    asst('2026-10-10T07:00:05.000Z', [bash('git status')]),
    // #1694: pushed and opened here.
    user('2026-10-10T08:00:00.000Z', 'ship the tooltip fix'),
    asst('2026-10-10T08:00:05.000Z', [{ ...bash('git push -u origin fix/tooltip && gh pr create -R getagentseal/codeburn --base main --head fix/tooltip --title "fix(menubar): tooltip" --body-file /tmp/b.md'), id: 'toolu_create' }]),
    user('2026-10-10T08:00:15.000Z', [{ type: 'tool_result', tool_use_id: 'toolu_create', content: `${PR(1694)}\n` }]),
    prLink('2026-10-10T08:00:20.000Z', 1694),
    user('2026-10-10T08:29:00.000Z', 'get it reviewed'),
    asst('2026-10-10T08:29:30.000Z', [spawn(c('aR1694').spawnId, c('aR1694').description)]),
    spawnResult('2026-10-10T08:40:00.000Z', c('aR1694').spawnId, 'aR1694'),
    user('2026-10-10T08:59:00.000Z', 'apply the fixes'),
    asst('2026-10-10T08:59:30.000Z', [spawn(c('aF1694').spawnId, c('aF1694').description)]),
    spawnResult('2026-10-10T09:10:00.000Z', c('aF1694').spawnId, 'aF1694'),
    user('2026-10-10T09:30:00.000Z', 'merge it'),
    // A push naming the PR's head counts; a bare push from the top-level
    // session (it may be in any checkout) does not.
    asst('2026-10-10T09:30:01.000Z', [bash('git push origin fix/tooltip'), bash('cd ../other && git push')]),
    asst('2026-10-10T09:30:05.000Z', [bash('gh pr merge 1694 --squash --admin')]),
    // A stale pr-link for an old closed PR; nothing here names 24.
    user('2026-10-10T10:00:00.000Z', 'review the open contributor PRs'),
    asst('2026-10-10T10:00:05.000Z', [bash('gh pr list --state open')]),
    prLink('2026-10-10T10:00:10.000Z', 24),
    asst('2026-10-10T10:00:30.000Z', ['aR1729', 'aR1712', 'aMulti'].map(id => spawn(c(id).spawnId, c(id).description))),
    spawnResult('2026-10-10T10:30:00.000Z', c('aR1729').spawnId, 'aR1729'),
    spawnResult('2026-10-10T10:30:01.000Z', c('aR1712').spawnId, 'aR1712'),
    spawnResult('2026-10-10T10:30:02.000Z', c('aMulti').spawnId, 'aMulti'),
  ].join(''))
  for (const ch of CHILDREN) {
    const side = { isSidechain: true, agentId: ch.agentId }
    await writeFile(join(subDir, `agent-${ch.agentId}.jsonl`), [
      user(ch.at, ch.prompt, side),
      line({ type: 'attachment', timestamp: ch.at, ...side }),
      // Claude Code injects this before the first reply, so the cached turn's
      // userMessage is the reminder, never the prompt.
      user(ch.at, '<system-reminder>\nYour final report is delivered through SubagentHandback.\n</system-reminder>', { ...side, isMeta: true }),
      ...ch.tools.map(([ts, tools]) => asst(ts, tools, 'claude-opus-4-8', side)),
    ].join(''))
    await writeFile(join(subDir, `agent-${ch.agentId}.meta.json`), JSON.stringify({ agentType: 'general-purpose', description: ch.description, toolUseId: ch.spawnId, model: 'opus' }))
  }
}

let projects: ProjectSummary[]

beforeEach(async () => {
  clearSessionCache()
  tmpDir = await mkdtemp(join(tmpdir(), 'prins-'))
  configDir = join(tmpDir, 'claude')
  process.env['CLAUDE_CONFIG_DIR'] = configDir
  process.env['CODEBURN_CACHE_DIR'] = join(tmpDir, 'cache')
  await loadPricing()
  await writeTranscripts()
  projects = await parseAllSessions({ start: new Date('2026-10-10T00:00:00Z'), end: new Date('2026-10-10T23:59:59Z') }, 'claude')
})

afterEach(async () => {
  clearSessionCache()
  delete process.env['CLAUDE_CONFIG_DIR']
  delete process.env['CODEBURN_CACHE_DIR']
  await rm(tmpDir, { recursive: true, force: true })
})

const sessionCost = (id: string) => projects.flatMap(p => p.sessions).find(s => s.sessionId === id)!.totalCostUSD

describe('a run whose prompt names one PR outranks the carried pr-link', () => {
  it('keeps the carried PR when two repositories have the same PR number', async () => {
    const description = `Compare ${PR(42)} with https://github.com/other/repo/pull/42`
    const child = projects.flatMap(p => p.sessions).find(s => s.sessionId === 'agent-aMulti')!
    await writeFile(child.agentMetaPath!, JSON.stringify({ description }))

    const { rows } = buildPrAttribution(projects)
    const carried = rows.find(r => r.url === PR(24))!
    expect(carried.runList).toContainEqual(expect.objectContaining({
      description, link: 'carried', costUSD: child.totalCostUSD,
    }))
  })

  it('moves the #1729 and #1712 review runs off the stale #24 and keeps totals', () => {
    const { rows, totals } = buildPrAttribution(projects)
    const row = (n: number) => rows.find(r => r.url === PR(n))
    expect(row(1729)?.cost).toBeCloseTo(sessionCost('agent-aR1729'), 9)
    expect(row(1712)?.cost).toBeCloseTo(sessionCost('agent-aR1712'), 9)
    // #24 keeps its own parent turn and the multi-PR run (a range is not one PR).
    const parentTurn24 = projects.flatMap(p => p.sessions).find(s => s.sessionId === PARENT)!
      .turns.filter(t => t.timestamp >= '2026-10-10T10:00:00').reduce((s, t) => s + t.assistantCalls.reduce((n, c) => n + c.costUSD, 0), 0)
    expect(row(24)?.cost).toBeCloseTo(parentTurn24 + sessionCost('agent-aMulti'), 9)
    expect(rows.reduce((s, r) => s + r.cost, 0)).toBeCloseTo(totals.attributedCost, 9)
  })
})

describe('PR dates and runs come from the attributed work, not the session', () => {
  it('dates each PR by its own turns and counts its agent runs', () => {
    const { rows } = buildPrAttribution(projects)
    const row = (n: number) => rows.find(r => r.url === PR(n))!
    expect(row(1694).firstStarted).toBe('2026-10-10T08:00:05.000Z')
    expect(row(1694).lastEnded).toBe('2026-10-10T09:30:05.000Z')
    expect(row(24).firstStarted).toBe('2026-10-10T10:00:05.000Z')
    expect(row(1729).firstStarted).toBe('2026-10-10T10:02:00.000Z')
    expect(row(1694).sessions).toBe(1)
    expect(row(1694).runs).toBe(3)
    expect(row(24).runs).toBe(2)
    expect(row(1729).runs).toBe(1)
  })
})

describe('local PR signals', () => {
  const turnCost = (from: string, to: string) => projects.flatMap(p => p.sessions).find(s => s.sessionId === PARENT)!
    .turns.filter(t => t.timestamp >= from && t.timestamp < to).reduce((s, t) => s + t.assistantCalls.reduce((n, c) => n + c.costUSD, 0), 0)

  it('reads open, follow-up rounds, review, merge and the cost split for a PR opened here', () => {
    const r = buildPrAttribution(projects).rows.find(x => x.url === PR(1694))!
    expect(r.openedAt).toBe('2026-10-10T08:00:05.000Z')
    // The push in the create command itself is not a follow-up; the fix run's two
    // pushes three minutes apart are one round, the push to fix/tooltip at 09:30
    // a second.
    expect(r.followUpPushes).toBe(3)
    expect(r.followUpRounds).toBe(2)
    expect(r.oneShot).toBe(false)
    expect(r.reviewRuns).toEqual([{ kind: 'agent', label: 'general-purpose', model: 'Opus 4.8', costUSD: sessionCost('agent-aR1694'), at: '2026-10-10T08:31:00.000Z', evidence: 'reads-pr' }])
    expect(r.reviewCostUSD).toBeCloseTo(sessionCost('agent-aR1694'), 12)
    expect(r.mergedAt).toBe('2026-10-10T09:30:05.000Z')
    expect(r).not.toHaveProperty('lastMergeAt')
    expect(r.timeToMergeMs).toBe(90 * 60 * 1000)
    expect(r.linkEvidence).toBe('explicit')
    const { buildUSD, reviewUSD, fixesUSD } = r.costSplit
    expect(buildUSD + reviewUSD + fixesUSD).toBeCloseTo(r.cost, 12)
    expect(buildUSD).toBeCloseTo(turnCost('2026-10-10T08:00', '2026-10-10T08:30'), 12)
    expect(fixesUSD).toBeCloseTo(sessionCost('agent-aF1694') + turnCost('2026-10-10T08:59', '2026-10-10T10:00'), 12)
  })

  it('says which session each run is in, and leads a helper to the session that started it', () => {
    const { rows } = buildPrAttribution(projects)
    const helper = rows.find(r => r.url === PR(1729))!.runList[0]!
    expect(helper).toMatchObject({ kind: 'subagent', provider: 'claude', sessionId: 'agent-aR1729' })
    const sessions = foldedSessionRows(projects)
    const own = rows.find(r => r.url === PR(1694))!.runList.find(r => r.link === 'opened')!
    expect(sessions.map(({ sessionId, provider, project }) => ({ sessionId, provider, project }))).toEqual([{ sessionId: own.sessionId, provider: own.provider, project: own.project }])

    const named = nameRuns(rows, sessions)
    for (const run of named.flatMap(r => r.runList)) expect(run).toMatchObject({ sessionId: PARENT, project: own.project, name: 'look around first' })
    expect(named.map(r => r.cost)).toEqual(rows.map(r => r.cost))
    expect(named[0]!.runList.map(r => r.costUSD)).toEqual(rows[0]!.runList.map(r => r.costUSD))
  })

  it('marks the runs of a session whose cost is a guess', () => {
    const { rows } = buildPrAttribution(projects)
    const sessions = foldedSessionRows(projects)
    expect(nameRuns(rows, sessions).flatMap(r => r.runList).filter(r => 'estimated' in r)).toEqual([])
    const guessed = nameRuns(rows, sessions.map(row => ({ ...row, isEstimated: true }))).flatMap(r => r.runList)
    expect(guessed.length).toBeGreaterThan(0)
    expect(guessed.every(r => r.estimated)).toBe(true)
  })

  it('leaves a run alone that no listed session holds', () => {
    const { rows } = buildPrAttribution(projects)
    expect(nameRuns(rows, [])).toEqual(rows)
  })

  it('counts the first edit from its prompt also when the period starts in between', async () => {
    const at = (time: string) => `2026-10-12T${time}:00.000Z`, day = (from: string, to: string) => ({ start: new Date(at(from)), end: new Date(at(to)) })
    await writeFile(join(configDir, 'projects', 'prins-proj', 'late.jsonl'), user(at('11:50'), 'fix the bug') + asst(at('11:55'), []) + asst(at('12:05'), []) + asst(at('12:10'), [{ name: 'Edit', input: { file_path: `${CWD}/a.ts`, old_string: 'a', new_string: 'b' } }]))
    clearSessionCache()
    const cut = await parseAllSessions(day('12:00', '13:00'), 'all'), whole = await parseAllSessions(day('11:00', '13:00'), 'all')
    expect([cut, filterProjectsByDateRange(filterProjectsByDateRange(whole, day('11:52', '13:00')), day('12:00', '13:00'))].map(projects => medianTimeToFirstEditMs(projects, true))).toEqual([20 * 60_000, 20 * 60_000])
    expect(cut[0]!.sessions[0]!.turns[0]!.timestamp).toBe(at('12:05'))
  })

  it('says how long the first edit took, from the start and from its own prompt', async () => {
    const at = '2026-10-10T11:00:00.000Z'
    await appendFile(join(configDir, 'projects', 'prins-proj', `${PARENT}.jsonl`), user(at, 'now change it') + asst('2026-10-10T11:02:00.000Z', [{ name: 'Edit', input: { file_path: `${CWD}/a.ts`, old_string: 'a', new_string: 'b' } }]))
    clearSessionCache()
    const info = { range: { start: new Date('2026-10-10T00:00:00Z'), end: new Date('2026-10-10T23:59:59Z') }, label: 'one day' }
    expect((await buildMenubarPayloadForRange(info, { provider: 'all', optimize: false, timeline: false })).current.workflow).toMatchObject({ medianTimeToFirstEditMs: 4 * 3_600_000 + 120_000, medianPromptToFirstEditMs: 120_000 })
  })

  it('names the sessions only in the answer for the new pages', async () => {
    const info = { range: { start: new Date('2026-10-10T00:00:00Z'), end: new Date('2026-10-10T23:59:59Z') }, label: 'one day' }
    const runs = async (overview: boolean) => (await buildMenubarPayloadForRange(info, { provider: 'all', optimize: false, timeline: false, overview })).current.pullRequests!.rows.flatMap(r => r.runList)
    expect(new Set((await runs(true)).map(r => r.name))).toEqual(new Set(['look around first']))
    expect((await runs(false)).filter(r => 'name' in r)).toEqual([])
  })

  it('never calls a PR one shot when its open was not seen, and flags a pr-link-only row', () => {
    const rows = buildPrAttribution(projects).rows
    const r24 = rows.find(x => x.url === PR(24))!
    expect(r24.linkEvidence).toBe('pr-link-only')
    expect(r24.openedAt).toBeNull()
    expect(r24.oneShot).toBeNull()
    // The multi-PR fix run folds here by carry but its push is not this PR's round.
    expect(r24.followUpRounds).toBeNull()
    expect(r24.reviewRuns).toEqual([])
    expect(r24.mergedAt).toBeNull()
    expect(r24.timeToMergeMs).toBeNull()
    expect(r24.costSplit).toEqual({ buildUSD: r24.cost, reviewUSD: 0, fixesUSD: 0 })
    const r1729 = rows.find(x => x.url === PR(1729))!
    expect(r1729.oneShot).toBeNull()
    expect(r1729.followUpRounds).toBeNull()
    expect(r1729.linkEvidence).toBe('explicit')
    expect(r1729.reviewRuns.map(x => x.evidence)).toEqual(['reads-pr'])
    expect(r1729.reviewCostUSD).toBeCloseTo(r1729.cost, 12)
  })
})

describe('pr-signals command reading', () => {
  it('reads the PR a gh pr command names, ignoring quoted text', () => {
    expect(ghPrCommands('cd /x && gh pr review 1483 --request-changes -b "fix the 12 nits" && gh pr merge -R getagentseal/codeburn 1490 --squash'))
      .toMatchObject([{ verb: 'review', number: 1483 }, { verb: 'merge', number: 1490, repo: 'getagentseal/codeburn' }])
    expect(ghPrCommands('gh pr merge https://github.com/o/r/pull/7 --admin')).toMatchObject([{ verb: 'merge', number: 7, repo: 'o/r' }])
    expect(ghPrCommands('gh pr list --limit 50')[0]!.number).toBeUndefined()
    expect(isPush('git -C /tmp/wt push --force-with-lease')).toBe(true)
    expect(isPush('git stash push -m wip')).toBe(false)
    expect(pushes('git push -q origin feat/x 2>&1 | tail -2; git push contributor HEAD:refs/heads/fix/y')).toEqual([['feat/x'], ['fix/y']])
    expect(pushes('git push -q origin --delete feat/old')).toEqual([])
    // Text being written (a script, a test) is not a command that ran.
    expect(ghPrCommands("asst('x', [bash('gh pr merge 1694 --squash')])")).toEqual([])
    expect(createHead(ghPrCommands('gh pr create -R o/r --head "$br" --title "$t"')[0]!.args)).toBeUndefined()
    expect(rounds([0, 5 * 60_000, 9 * 60_000, 30 * 60_000])).toBe(2)
  })

  it('takes no command and no PR from a file that a command writes', () => {
    const script = ["cat > a.test.ts <<'E'", "bash('gh pr close 11')", 'then gh pr merge 11, git push origin fix/y, git commit, git diff', "const url = 'https://github.com/o/r/pull/11'", 'E'].join('\n')
    const cutOff = (cmd: string) => cmd.padEnd(BASH_COMMAND_CAP, 'x\n').slice(0, BASH_COMMAND_CAP)
    for (const cmd of [script, script.replaceAll('\n', '\r\n'), cutOff(script.slice(0, -2)), cutOff(`echo "$(${script.slice(0, -2)}`), cutOff(`cat > a <<A - <<'E'\nx\nA\n${script.slice(script.indexOf('\n') + 1, -2)}`)]) {
      expect([...prNumbersIn(cmd)]).toEqual([])
      expect([ghPrCommands(cmd), pushes(cmd), isCommit(cmd), readsCode(cmd)]).toEqual([[], [], false, false])
    }
    expect([...prNumbersIn(`${script}\ngh pr view 12 && gh api "repos/o/r/pulls/13/comments"`)]).toEqual([12, 13])
    expect([...prNumbersIn("cat > b.md <<'E' && gh pr comment 14 -F b.md\nfollows 11\nE")]).toEqual([14])
    expect([...prNumbersIn('cat <<< x\ngh pr view 15')]).toEqual([15])
    expect([...prNumbersIn("grep -rn 'o/r/pull/11' notes | head; git log --grep pull/11")]).toEqual([])
    expect([...prNumbersIn('U=https://github.com/o/r/pull/16; gh pr view $U')]).toEqual([16])
    expect([...prNumbersIn('curl -s https://api.github.com/repos/o/r/pulls/17')]).toEqual([17])
    expect(isCommit("git commit -F - <<'E'\nfix: x\nE")).toBe(true)
  })

  it.each([
    'git fetch origin refs/pull/12/head:pr-12',
    'git merge refs/pull/12/head',
    'git log refs/pull/12/head | grep fix',
    '/opt/homebrew/bin/gh api repos/o/r/pulls/12',
    'gh.exe api repos/o/r/pulls/12',
    'curl.exe -s https://api.github.com/repos/o/r/pulls/12',
    '"$GH" api repos/o/r/pulls/12',
    'hub checkout https://github.com/o/r/pull/12',
    'wget -qO- https://github.com/o/r/pull/12.diff',
    'open https://github.com/o/r/pull/12',
    './scripts/review-pr.sh https://github.com/o/r/pull/12',
    'echo "$(gh api repos/o/r/pulls/12)"',
    `grep -c 'a"b' x; gh api repos/o/r/pulls/12`,
    'echo "Title:" $(gh api repos/o/r/pulls/12 --jq .title)',
    "grep -n TODO <(gh api repos/o/r/pulls/12/files --jq '.[].patch')",
    'sed -n 1,20p <(gh pr diff 12)',
    'git commit -m "$(gh api repos/o/r/pulls/12 --jq .title)"',
    'echo `gh api repos/o/r/pulls/12`',
    "echo Checking what\\'s open\ngh api repos/o/r/pulls/12/comments\necho that\\'s all",
    "echo start # don't stop here\ngh api repos/o/r/pulls/12/comments\necho 'done'",
    "echo $'it\\'s'; gh api repos/o/r/pulls/12; echo $'x'",
    'cat > a.md <<EOF\nIt\'s "$(gh api repos/o/r/pulls/12 --jq .state)"\nEOF',
    "echo 'gh api repos/o/r/pulls/12' | sh",
    "echo $'it\\'s'; gh api repos/o/r/pulls/12 # it's",
    'echo repos/o/r/pulls/12 | xargs gh api',
    `bash -c "$(echo 'gh api repos/o/r/pulls/12')"`,
    "awk 'x' f 'not closed\ngh api repos/o/r/pulls/12",
    `while read -r u; do gh pr view "$u"; done <<'E'\nhttps://github.com/o/r/pull/12\nE`,
    "xargs -n1 gh pr view <<'E'\nhttps://github.com/o/r/pull/12\nE",
    "cat > urls <<'E'\nhttps://github.com/o/r/pull/12\nE\ngh pr view $(cat urls)",
    "cat > urls <<'E'\nurl=https://github.com/o/r/pull/12.diff\nE\ncurl -K urls",
    'U=$(echo https://github.com/o/r/pull/12); gh pr view "$U"',
    'R=refs/pull/12/head; git merge "$R"',
    "echo 'gh api repos/o/r/pulls/12' > c.sh && sh c.sh",
    `awk 'BEGIN { system("gh api repos/o/r/pulls/12") }'`,
    'powershell.exe -NoProfile -Command "gh api repos/o/r/pulls/12"',
    'git -C "C:\\a\\" fetch; gh api repos/o/r/pulls/12; git -C "C:\\b\\" status',
  ])('has the pull request a command works on: %s', cmd => {
    expect([...prNumbersIn(cmd)]).toEqual([12])
  })

  it.each([
    'grep "o/r/pull/12" log; gh auth status',
    'gh auth status && rg -n "a|github.com/o/r/pull/12" src',
    'curl -s x.dev | grep -E "say \\"|/pull/12"',
    'git log --oneline --grep "o/r/pull/12"; curl x.dev',
    'git -C app grep -n /pull/12; gh auth status',
    'git commit -m "Follows https://github.com/o/r/pull/12; see there" && gh pr create --fill',
    'echo "https://github.com/o/r/pull/12" >> notes; gh auth status',
    `sed -i 's|x|https://github.com/o/r/pull/12|' CHANGELOG.md && gh auth status`,
    "gh auth status; cat > a.md <<'E'\nhttps://github.com/o/r/pull/12\nE",
    'gh auth status # see https://github.com/o/r/pull/12',
    'git commit -m "At $(date): https://github.com/o/r/pull/12"',
    'git log -S"https://github.com/o/r/pull/12"',
    "git --no-pager log -G '/pull/12'",
    'git tag -a v1 -m "https://github.com/o/r/pull/12"',
    'git stash push -m "https://github.com/o/r/pull/12"',
    'git notes add -m "https://github.com/o/r/pull/12"',
    'cat <<< "https://github.com/o/r/pull/12"',
    '[[ $x == *"/pull/12"* ]] && echo hi',
    'if zgrep -q "o/r/pull/12" log; then echo yes; fi',
    "perl -pe 's|x|https://github.com/o/r/pull/12|' f",
    'gh pr create --title "x" --body "Follows https://github.com/o/r/pull/12"',
    "gh issue create --body 'see https://github.com/o/r/pull/12'",
    'gh release create v1 --notes "* fix in https://github.com/o/r/pull/12"',
  ])('has none for a command that only looks for its address or writes it down: %s', cmd => {
    expect([...prNumbersIn(cmd)]).toEqual([])
  })

  const NEXT = 'git push origin fix/x\ngh pr merge 12 --squash'
  it.each([
    ['a shift', `size=$((1 << 20))\n${NEXT}`],
    ['a shift in a script', `python3 -c "\nx = 1 << n\nprint(x)"\n${NEXT}`],
    ['a stream in a search', `grep -rn "cout << value" src\n${NEXT}`],
    ['the sign in a message', `git commit -m "Handle << in the lexer"\n${NEXT}`],
    ['a here-string', `cat <<< EOF\n${NEXT}`],
    ['a here-document with Windows line ends', `cat > a <<'EOF'\r\nx\r\nEOF\r\n${NEXT.replace('\n', '\r\n')}\r\n`],
    ['one that is closed with what follows', `git commit -m "$(cat <<'EOF'\nfix: x\nEOF)" && ${NEXT}`],
    ['one closed after tabs, before one that is not', `cat > a <<-EOF\n\tgh pr merge 13\n\tEOF\n${NEXT}\ncat > b <<EOF\nx\nEOF`],
    ['a shell that reads it', `bash <<'EOF'\n${NEXT}\nEOF`],
    ['one that ends in what the shell fills in', `cat > a.md <<EOF\n$(date)\nEOF\n${NEXT}`],
    ['a shell right before it', `bash<<EOF\n${NEXT}\nEOF`],
    ...['"/bin/bash"', "docker exec -i c 'sh'", '"$SHELL" -s', '$SHELL', '"C:\\Program Files\\Git\\bin\\bash.exe"', 'bash.exe', 'pwsh -', 'fish', 'su - dev', 'sudo -s', 'wsl'].map(shell => [shell, `${shell} <<'EOF'\n${NEXT}\nEOF`]),
    ['a shell with options that reads it', `cd app && sudo /bin/bash -euo pipefail -s <<EOF 2>&1 | tail -3\n${NEXT}\nEOF`],
    ['a shell it is piped into', `cat <<'EOF' | bash -s -- --now\n${NEXT}\nEOF`],
    ['a shell on another machine', `ssh -T box 'bash -s' <<'EOF'\ncat > a <<'E'\ngh pr merge 13\nE\n${NEXT}\nEOF`],
    ['another machine', `ssh box <<EOF\n${NEXT}\nEOF`],
    ['another machine with options that have a value', `ssh -i key -p 22 -o X=y box <<'EOF'\n${NEXT}\nEOF`],
    ['a start in a message, before a real one', `git commit -am "Read <<EOF blocks"\n${NEXT}\ncat > notes.md <<EOF\ndone\nEOF`],
    ['a start in a comment', `# write notes with cat <<EOF later, don't forget\n${NEXT}\ncat > notes.md <<EOF\ndone\nEOF`],
    ['a start that is searched for', `grep -n "<<'EOF'" x.sh\n${NEXT}\ncat > y <<'EOF'\nz\nEOF`],
    ['a script that is written and run', `cat > "$T/s.sh" <<'EOF'\n${NEXT}\nEOF\nbash "$T/s.sh"`],
    ['a script that is written and run by its name', `cat > s.sh <<'EOF'\n${NEXT}\nEOF\nchmod +x s.sh && ./s.sh`],
    ['a script that is written over a pipe and run', `cat <<'EOF' | tee s.sh\n${NEXT}\nEOF\nsource s.sh`],
    ['a shell that is given it as text', `bash -c "$(cat <<'EOF'\n${NEXT}\nEOF\n)"`],
    ['a shell that is given it in a variable', `S=$(cat <<'EOF'\n${NEXT}\nEOF\n)\nbash -c "$S"`],
    ['eval', `eval "$(cat <<'EOF'\n${NEXT}\nEOF\n)"`],
    ['source', `. /dev/stdin <<'EOF'\n${NEXT}\nEOF`],
    ['a shell in brackets', `(bash <<'EOF'\n${NEXT}\nEOF\n)`],
    ['a group that has it as input', `{ bash; } <<'EOF'\n${NEXT}\nEOF`],
    ['a group that a shell reads', `{ echo set -e; cat <<'EOF'\n${NEXT}\nEOF\n} | bash`],
    ['a shell named after it', `<<'EOF' bash\n${NEXT}\nEOF`],
    ...['sudo -u me -i', 'parallel', 'make -f - all', 'python3 -', 'node', 'xargs -I{} sh -c "{}"', 'timeout 60 bash', 'powershell.exe -Command -', 'bash /dev/fd/3 3'].map(program => [`a program that may run it, ${program}`, `${program}<<'EOF'\n${NEXT}\nEOF`]),
    ...['timeout 60 ./s.sh', 'nice ./s.sh', 'env -u X ./s.sh', 'caffeinate -i ./s.sh', 'mv s.sh t.sh\nbash t.sh', 'F=s.sh\n"./$F"', 'git bisect run sh s.sh', 'make'].map(run => [`a file that something can run, ${run}`, `cat > s.sh <<'EOF'\n${NEXT}\nEOF\nchmod +x s.sh\n${run}`]),
    ['a variable that is read and run', `read -r -d '' S <<'EOF'\n${NEXT}\nEOF\nbash -c "$S"`],
    ['a variable that is printed and run', `printf -v S '%s' "$(cat <<'EOF'\n${NEXT}\nEOF\n)"\nbash -c "$S"`],
    ['a function that is a shell', `go() { bash; }\ngo <<'EOF'\n${NEXT}\nEOF`],
    ['a loop that prints it for a shell', `for i in 1; do cat <<'EOF'\n${NEXT}\nEOF\ndone | bash`],
    ['a hook', `cat > .git/hooks/post-commit <<'EOF'\n${NEXT}\nEOF\ngit commit -m x`],
  ])('still sees the commands after %s', (_what, cmd) => {
    const numbers = (text: string) => ghPrCommands(text).map(c => c.number)
    expect([pushes(cmd), numbers(cmd)]).toEqual([[['fix/x']], [12]])
    const long = cmd.replace('git push', `: ${'x'.repeat(BASH_COMMAND_CAP)}\ngit push`)
    expect([pushes(long), numbers(long)]).toEqual([[['fix/x']], [12]])
  })

  it.each([
    ['a word with a backslash', `cat > t.sh <<\\EOF\ngh pr merge 13\nEOF`],
    ['a word with a dot', `cat > t.sh <<'END.SH'\ngh pr merge 13\nEND.SH`],
    ['a word with a space', `cat > t.sh <<"END OF"\ngh pr merge 13\nEND OF`],
    ['a second one on its line', `diff <(cat <<A) <(cat <<B)\nx\nA\ngh pr merge 13\nB`],
    ['its own end word further in', `cat > t.sh <<'EOF'\n  EOF\ngh pr merge 13\nEOF`],
    ['an end that is further in', `cat > t.sh <<'EOF'\n  gh pr merge 13\n  EOF`],
    ['a line that only starts with its end word', `cat > t.sh <<'EOF'\nEOF)\ngh pr merge 13\nEOF`],
    ['a quoted word, that the shell fills nothing in', `cat > t.sh <<'EOF'\necho $(gh pr merge 13)\nEOF`],
    ['a command in it that the shell fills in', `cat > t.md <<EOF\n$(date)\ngh pr merge 13\nEOF`],
    ['text that the shell fills in', `cat > t.md <<EOF\n$(cat <<'X'\ngh pr merge 13\nX\n)\nEOF`],
    ['a program before it', `bash x.sh\ncat > t.sh <<'EOF'\ngh pr merge 13\nEOF\nls && git add t.sh`],
    ['a message and a program after it', `git commit -m "$(cat <<'EOF'\nas gh pr merge 13\nEOF\n)" && npm test`],
    ['a release note and a program after it', `gh release create v1 --notes-file - <<'EOF' | cat\ngh pr merge 13\nEOF\nnpm test`],
    ['nothing that takes what it printed', `cat <<'EOF'\ngh pr merge 13\nEOF\nnpm test`],
  ])('takes no command from a here-document with %s', (_what, cmd) => {
    expect(ghPrCommands(`${cmd}\n${NEXT}`).map(c => c.number)).toEqual([12])
  })

  it('reads a long command with many files in it in a moment', () => {
    const files = Array.from({ length: 2000 }, (_, i) => `>${i.toString(36)}<<b\nb\n`).join('').slice(0, 15_900)
    const nested = Array.from({ length: 900 }, (_, i) => `sh<<${i.toString(36)}\n`).join('')
    const started = performance.now()
    for (const cmd of [`${files}\ngit push`, `${nested}git push /pull/1\n${Array.from({ length: 900 }, (_, i) => `${(899 - i).toString(36)}\n`).join('')}`]) {
      prNumbersIn(`${cmd}\n: /pull/`)
      expect([isPush(cmd), isCommit(cmd), readsCode(`${cmd}\n: diff`)]).toEqual([true, false, false])
    }
    expect(performance.now() - started).toBeLessThan(250)
  })

  it('still sees the commands after a shift by a constant', () => {
    expect(pushes(`echo $((1 << BITS))\n${NEXT}`)).toEqual([['fix/x']])
  })

  it('leaves a link the tool made as that when a helper only wrote its address into a test', async () => {
    const at = '2026-10-10T10:40:00.000Z', side = { isSidechain: true, agentId: 'aText' }, dir = join(configDir, 'projects', 'prins-proj')
    await appendFile(join(dir, `${PARENT}.jsonl`), asst(at, [spawn('toolu_text', 'Write the tests')]) + spawnResult('2026-10-10T10:50:00.000Z', 'toolu_text', 'aText'))
    await writeFile(join(dir, PARENT, 'subagents', 'agent-aText.jsonl'), user(at, 'write the tests', side) + asst('2026-10-10T10:41:00.000Z', [bash(`cat > a.test.ts <<'E'\nopen('${PR(24)}')\nE`)], 'claude-opus-4-8', side))
    await writeFile(join(dir, PARENT, 'subagents', 'agent-aText.meta.json'), JSON.stringify({ agentType: 'general-purpose', description: 'Write the tests', toolUseId: 'toolu_text' }))
    clearSessionCache()
    const row = buildPrAttribution(await parseAllSessions({ start: new Date('2026-10-10T00:00:00Z'), end: new Date('2026-10-10T23:59:59Z') }, 'claude')).rows.find(r => r.url === PR(24))!
    expect(row.runList.find(r => r.description === 'Write the tests')?.link).toBe('carried')
    expect(row.linkEvidence).toBe('pr-link-only')
  })

  it('names one PR only from a PR prefix or URL', () => {
    expect(namedPr('Review PR 1729 Claude quota dir')).toEqual({ number: 1729 })
    expect(namedPr('Apply review fixes to PRs 1689-1692')).toBe('multi')
    expect(namedPr('Review core library worker #22')).toBeNull()
    expect(namedPr('Scope-check PR 1478 and PR 1476')).toBe('multi')
    expect(namedPr(`Compare https://github.com/other/repo/pull/42 with ${PR(42)}`)).toBe('multi')
    expect(namedPr(`PR #42 https://github.com/GetAgentSeal/CodeBurn/pull/42 ${PR(42)}`))
      .toEqual({ number: 42, repo: 'getagentseal/codeburn' })
  })
})

describe('session why: PR work', () => {
  it('reports the PR this session opened, its follow-up rounds and the review runs', async () => {
    const why = await buildSessionWhy(join(configDir, 'projects', 'prins-proj', `${PARENT}.jsonl`))
    expect(why.prWork.opened).toEqual([{ url: PR(1694), at: '2026-10-10T08:00:05.000Z', head: 'fix/tooltip', followUpRounds: 2, followUpPushes: 3 }])
    expect(why.prWork.reviewRuns.map(r => [r.description, r.pr])).toEqual([
      ['Review PR 1694 tooltip', 1694], ['Review PR 1712 Antigravity', 1712], ['Review PR 1729 Claude quota dir', 1729],
    ])
    expect(why.prWork.reviewCost).toBeCloseTo(['agent-aR1694', 'agent-aR1712', 'agent-aR1729'].reduce((n, id) => n + sessionCost(id), 0), 12)
  })
})

// The 10 Oct 2026 #1732 case: one call opens two PRs (pr-link only for the last,
// a draft), then later runs carry that tag while they build and push another
// branch whose PR is opened afterwards with a literal --head.
describe('the title of a pull request', () => {
  const pr = (n: number) => `https://github.com/o/r/pull/${n}`
  const titleOf = (cmd: string) => prTitles([{ refs: [pr(7)], commands: [cmd] }])[pr(7)]

  it('is what the command that opened it says, whatever the days asked for', async () => {
    const row = (list: ProjectSummary[]) => buildPrAttribution(list).rows.find(r => r.url === PR(1694))!
    expect(row(projects).title).toBe('fix(menubar): tooltip')
    expect(buildPrAttribution(projects).rows.find(r => r.url === PR(24))).not.toHaveProperty('title')
    clearSessionCache()
    const later = row(await parseAllSessions({ start: new Date('2026-10-10T09:00:00Z'), end: new Date('2026-10-10T23:59:59Z') }, 'claude'))
    expect([later.openedAt, later.title]).toEqual([null, 'fix(menubar): tooltip'])
  })

  it('is read the way a shell reads it', () => {
    expect(titleOf(`gh pr create -t 'Don'\\''t cut; it | or & it' --draft`)).toBe("Don't cut; it | or & it")
    expect(titleOf('U=$(gh pr create --title="Cost \\$0, \\"free\\" models" --body x)')).toBe('Cost $0, "free" models')
    expect(titleOf(`gh pr create \\\n  --base main \\\n  --title "On its own line" \\\n  --body "$(cat <<'EOF'\n--title "not this"\nEOF\n)"`)).toBe('On its own line')
    expect(titleOf(`gh pr create --body "$(cat <<'EOF'\nWhy "it" broke\nEOF\n)" --title "After the text"`)).toBe('After the text')
    for (const cmd of ['gh pr create --title "$T" --fill', 'gh pr create --title "Fix $(date)"', 'gh pr create --fill', 'gh pr create --title "cut off', 'gh pr create --title', `cat > a.sh <<'E'\ngh pr create --title "Written"\nE`, "echo 'gh pr create --title x'"]) expect(titleOf(cmd)).toBeUndefined()
  })

  it('belongs to the one that is new after it, and follows a rename', () => {
    const turns = [
      { refs: [pr(5)], commands: ['gh pr view 5'] },
      { refs: [pr(5), pr(9), pr(8)], commands: ['gh pr create --title "First"', 'gh pr create --title "Second"'] },
      { refs: [pr(10)], commands: ['gh pr create --title "Failed"', 'gh pr create --title "Again"'] },
      { refs: [pr(11), pr(12)], commands: ['gh pr create --title "Which?"'] },
      { commands: ['gh pr edit 8 --title "Renamed"', `gh pr edit ${pr(5)} -t "Of someone else"`, 'gh pr edit 77 --title "Never seen"', 'gh pr edit --title "No number"'] },
    ]
    expect(prTitles(turns)).toEqual({ [pr(5)]: 'Of someone else', [pr(8)]: 'Renamed', [pr(9)]: 'Second', [pr(10)]: 'Again' })
  })

  it('is never that of a pull request in another repository, or of one the prompt already named', () => {
    const other = 'https://github.com/other/repo/pull/5'
    const read = (...turns: Array<{ refs?: string[]; prompt?: string; commands: string[] }>) => prTitles(turns)
    expect(read({ refs: [pr(5)], commands: ['gh pr create -R other/repo --title "Elsewhere"', 'gh pr edit 5 --repo=other/repo --title "There"', `gh pr edit ${other} -t "By address"`] })).toEqual({})
    expect(read({ refs: [pr(5), other], commands: ['gh pr create -R other/repo -t "There"', 'gh pr create --repo O/R -t "Here"'] })).toEqual({ [pr(5)]: 'Here', [other]: 'There' })
    expect(read({ refs: [pr(5), other], commands: ['gh pr create -t "One"', 'gh pr create -t "Two"'] })).toEqual({})
    expect(read({ refs: [pr(5)], prompt: `Go on with ${pr(5)}`, commands: ['gh pr create --title "Failed, there is one"'] })).toEqual({})
    expect(read({ refs: [pr(5), pr(50)], prompt: `As in ${pr(5)}`, commands: ['gh pr create --title "The new one"'] })).toEqual({ [pr(50)]: 'The new one' })
  })

  it('reads a long command in a moment', () => {
    const started = performance.now()
    for (const part of ['"', "' ", '\\', '$(', 'gh pr create ', '<<E ']) titleOf(`gh pr create ${part.repeat(16_000 / part.length)}`)
    expect(performance.now() - started).toBeLessThan(1500)
  })
})

describe('push evidence beats the carried pr-link', () => {
  const S2 = '33333333-3333-4333-8333-333333333333'
  const l2 = (o: Record<string, unknown>) => JSON.stringify({ sessionId: S2, cwd: CWD, ...o }) + '\n'
  const u2 = (ts: string, content: unknown, extra: Record<string, unknown> = {}) => l2({ type: 'user', timestamp: ts, message: { role: 'user', content }, ...extra })
  const a2 = (ts: string, tools: Tool[], model = 'claude-opus-4-8', extra: Record<string, unknown> = {}) => l2({
    type: 'assistant', timestamp: ts, ...extra,
    message: { id: `m${msg++}`, type: 'message', role: 'assistant', model, content: tools.map((t, i) => ({ type: 'tool_use', id: t.id ?? `tu${msg}_${i}`, name: t.name, input: t.input })), usage: { input_tokens: 1000, output_tokens: 500 } },
  })
  const link2 = (ts: string, n: number) => l2({ type: 'pr-link', timestamp: ts, prUrl: PR(n) })
  const result2 = (ts: string, id: string, agentId: string) => u2(ts, [{ type: 'tool_result', tool_use_id: id, content: 'done' }], { toolUseResult: { status: 'completed', agentId, content: 'done' } })
  const runs2: Array<{ agentId: string; spawnId: string; description: string; at: string; tools: Array<[string, Tool[]]> }> = [
    { agentId: 'aResearch', spawnId: 'toolu_research', description: 'Research PR view: one-shot, reviews', at: '2026-10-10T16:30:48.000Z',
      tools: [['2026-10-10T16:35:00.000Z', [bash('grep -c pr-link ~/.claude/projects/x.jsonl')]]] },
    { agentId: 'aBuild', spawnId: 'toolu_build', description: 'Build desktop PR card', at: '2026-10-10T17:36:09.000Z',
      tools: [
        ['2026-10-10T17:40:00.000Z', [bash('git checkout -q -b feat/pr-insights-ui origin/main')]],
        ['2026-10-10T18:11:48.000Z', [bash('git commit -qam "feat(pr): card" && git push -q -u origin feat/pr-insights-ui 2>&1 | tail -1')]],
        ['2026-10-10T18:16:24.000Z', [bash('git push -q 2>&1 | tail -1')]],
      ] },
  ]

  beforeEach(async () => {
    const projDir = join(configDir, 'projects', 'prins-1732')
    const subDir = join(projDir, S2, 'subagents')
    await mkdir(subDir, { recursive: true })
    await writeFile(join(projDir, `${S2}.jsonl`), [
      u2('2026-10-10T15:17:00.000Z', 'open the ci fix and the release bump'),
      a2('2026-10-10T15:18:42.000Z', [bash('cd $C && git push -q origin HEAD:release/0.9.26 && gh pr create -R getagentseal/codeburn --base main --head fix/ci-p12-rewrap --title "ci(mac): cert" --body-file /tmp/cifix.md 2>&1 | tail -1 && gh pr create -R getagentseal/codeburn --base main --head release/0.9.26 --draft --title "chore: bump to 0.9.26" --body-file /tmp/rel.md 2>&1 | tail -1')]),
      link2('2026-10-10T15:18:48.000Z', 1732),
      u2('2026-10-10T16:30:00.000Z', 'research the PR view'),
      a2('2026-10-10T16:30:46.000Z', [spawn('toolu_research', runs2[0]!.description)]),
      result2('2026-10-10T16:47:29.000Z', 'toolu_research', 'aResearch'),
      link2('2026-10-10T16:47:30.000Z', 1732),
      u2('2026-10-10T17:35:00.000Z', 'build the card'),
      a2('2026-10-10T17:35:48.000Z', [spawn('toolu_build', runs2[1]!.description)]),
      result2('2026-10-10T18:17:40.000Z', 'toolu_build', 'aBuild'),
      link2('2026-10-10T18:17:41.000Z', 1732),
      u2('2026-10-10T19:22:00.000Z', 'open the PR'),
      a2('2026-10-10T19:22:39.000Z', [bash('gh pr create -R getagentseal/codeburn --base main --head feat/pr-insights-ui --title "feat(pr): card" --body-file /tmp/pri.md')]),
      link2('2026-10-10T19:22:41.000Z', 1733),
      u2('2026-10-10T19:41:00.000Z', 'rebase the release branch'),
      a2('2026-10-10T19:41:52.000Z', [bash('cd $C && git push -q --force-with-lease origin release/0.9.26 && gh pr reopen 1732 -R getagentseal/codeburn')]),
      // Still tagged #1733 here: the push to release/0.9.26 re-points this turn only.
      u2('2026-10-10T20:29:00.000Z', 'what next'),
      a2('2026-10-10T20:29:10.000Z', [bash('ls')]),
      link2('2026-10-10T20:29:11.000Z', 1732),
    ].join(''))
    for (const r of runs2) {
      const side = { isSidechain: true, agentId: r.agentId }
      await writeFile(join(subDir, `agent-${r.agentId}.jsonl`), [
        u2(r.at, 'do the task', side),
        ...r.tools.map(([ts, tools]) => a2(ts, tools, 'claude-opus-4-8', side)),
      ].join(''))
      await writeFile(join(subDir, `agent-${r.agentId}.meta.json`), JSON.stringify({ agentType: 'general-purpose', description: r.description, toolUseId: r.spawnId }))
    }
    clearSessionCache()
    projects = await parseAllSessions({ start: new Date('2026-10-10T00:00:00Z'), end: new Date('2026-10-10T23:59:59Z') }, 'claude')
  })

  const s2Turns = (from: string, to: string) => projects.flatMap(p => p.sessions).find(s => s.sessionId === S2)!
    .turns.filter(t => t.timestamp >= from && t.timestamp < to).reduce((s, t) => s + t.assistantCalls.reduce((n, c) => n + c.costUSD, 0), 0)

  it('moves the run that pushed the new PR head there and keeps the research run on the tag, marked carried', () => {
    const { rows, totals } = buildPrAttribution(projects)
    const row = (n: number) => rows.find(r => r.url === PR(n))
    expect(row(1731)).toBeUndefined()
    const r1732 = row(1732)!
    const r1733 = row(1733)!
    expect(r1733.cost).toBeCloseTo(sessionCost('agent-aBuild') + s2Turns('2026-10-10T19:22', '2026-10-10T19:41'), 9)
    expect(r1732.cost).toBeCloseTo(sessionCost('agent-aResearch') + s2Turns('2026-10-10T15:17', '2026-10-10T19:22') + s2Turns('2026-10-10T19:41', '2026-10-10T21:00'), 9)
    // The open turn and the push to its head are evidence for #1732; the rest is the tag.
    expect(r1732.carriedUSD).toBeCloseTo(sessionCost('agent-aResearch') + s2Turns('2026-10-10T16:30', '2026-10-10T19:22') + s2Turns('2026-10-10T20:29', '2026-10-10T21:00'), 9)
    expect(r1733.carriedUSD).toBe(0)
    expect(r1732.runList.map(r => [r.kind, r.description, r.link])).toEqual([
      ['session', null, 'opened'],
      ['session', null, 'carried'],
      ['subagent', 'Research PR view: one-shot, reviews', 'carried'],
      ['session', null, 'gh-pr'],
    ])
    expect(r1733.runList.map(r => [r.kind, r.description, r.link])).toEqual([
      ['subagent', 'Build desktop PR card', 'pushed-head'],
      ['session', null, 'opened'],
    ])
    for (const r of rows) expect(r.runList.reduce((n, x) => n + x.costUSD, 0)).toBeCloseTo(r.cost, 9)
    // Reopened, still a draft (no gh pr ready).
    expect(r1732.state).toBe('draft')
    expect(r1732).not.toHaveProperty('closedAt')
    expect(r1732.openedAt).toBe('2026-10-10T15:18:42.000Z')
    expect(r1732.followUpRounds).toBe(1)
    expect(r1732.followUpAt).toEqual(['2026-10-10T19:41:52.000Z'])
    expect(r1733.state).toBeNull()
    // The build run's pushes came before #1733 opened: not follow-ups.
    expect(r1733.oneShot).toBe(true)
    expect(rows.reduce((s, r) => s + r.cost, 0)).toBeCloseTo(totals.attributedCost, 9)
  })
})

describe('when a pull request was closed', () => {
  const S3 = '44444444-4444-4444-8444-444444444444'
  const l3 = (o: Record<string, unknown>) => JSON.stringify({ sessionId: S3, cwd: CWD, ...o }) + '\n'
  const turn = (ts: string, command: string) => [
    l3({ type: 'user', timestamp: ts, message: { role: 'user', content: command } }),
    l3({ type: 'assistant', timestamp: ts, message: { id: `m${msg++}`, type: 'message', role: 'assistant', model: 'claude-opus-4-8', content: [{ type: 'tool_use', id: `tu${msg}`, name: 'Bash', input: { command } }], usage: { input_tokens: 1000, output_tokens: 500 } } }),
  ]
  const closedAfter = async (...commands: Array<[string, string]>) => {
    const dir = join(configDir, 'projects', 'prins-closed')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, `${S3}.jsonl`), [
      ...turn('2026-10-10T06:00:00.000Z', 'gh pr view 77 -R getagentseal/codeburn'),
      l3({ type: 'pr-link', timestamp: '2026-10-10T06:00:01.000Z', prUrl: PR(77) }),
      ...commands.flatMap(([at, command]) => turn(`2026-10-10T${at}:00.000Z`, command)),
    ].join(''))
    clearSessionCache()
    const all = await parseAllSessions({ start: new Date('2026-10-10T00:00:00Z'), end: new Date('2026-10-10T23:59:59Z') }, 'claude')
    const { state, closedAt } = buildPrAttribution(all).rows.find(r => r.url === PR(77))!
    return [state, closedAt]
  }

  it('is the close that still holds', async () => {
    expect(await closedAfter(['07:00', 'gh pr close 77'], ['08:00', 'gh pr reopen 77'], ['09:00', 'gh pr close 77'], ['10:00', 'gh pr close 77'])).toEqual(['closed', '2026-10-10T09:00:00.000Z'])
  })

  it('sends the last merge beside the first one, which may have failed', async () => {
    const commands = [['07:00', 'gh pr merge 77 --squash'], ['09:00', 'gh pr merge 77 --squash']] as Array<[string, string]>
    await closedAfter(...commands)
    const all = await parseAllSessions({ start: new Date('2026-10-10T00:00:00Z'), end: new Date('2026-10-10T23:59:59Z') }, 'claude')
    expect(buildPrAttribution(all).rows.find(r => r.url === PR(77))).toMatchObject({ mergedAt: '2026-10-10T07:00:00.000Z', lastMergeAt: '2026-10-10T09:00:00.000Z' })
  })

  it.each([['reopen 77', 'open'], ['merge 77 --squash', 'merged']])('is gone after gh pr %s', async (command, state) => {
    expect(await closedAfter(['07:00', 'gh pr close 77'], ['08:00', `gh pr ${command}`])).toEqual([state, undefined])
  })
})
