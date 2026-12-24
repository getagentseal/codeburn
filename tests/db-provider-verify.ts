// Independent checks against the parser result and legacy files. No imports
// from the writer, so a change in its mappings cannot rewrite expectations.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import type { ProjectSummary, SessionSummary } from '../src/types.js'
import type { CachedCall, CachedFile, ProviderSection } from '../src/session-cache.js'
import type { DailyCache } from '../src/daily-cache.js'
import type { CursorImportStore } from '../src/cursor-import.js'
import type { HermesSessionLedger } from '../src/hermes-session-ledger.js'

// Read 64-bit hashes losslessly. Ordinary integral counters can be compared
// directly with JS numbers from the readers.
function queries(db: DatabaseSync) {
  function many(sql: string, ...args: SQLInputValue[]) {
    const statement = db.prepare(sql)
    statement.setReadBigInts(true)
    return statement
      .all(...args)
      .map(row =>
        Object.fromEntries(
          Object.entries(row).map(([name, value]) => [
            name,
            typeof value !== 'bigint' ? value : Number.isSafeInteger(Number(value)) ? Number(value) : String(value),
          ]),
        ),
      )
  }
  return { many, one: (sql: string, ...args: SQLInputValue[]) => many(sql, ...args)[0] }
}

// Hash sorted rows so B-tree order cannot affect replay comparisons.
function tableDigests(db: DatabaseSync) {
  const tables: Record<string, string> = {}
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()) {
    assert(typeof name === 'string' && /^\w+$/.test(name))
    // Node 22 truncates TEXT at NUL. Keep the entire value for project and
    // state keys by reading every text column as binary.
    const columns = db.prepare('SELECT name, type FROM pragma_table_info(?) ORDER BY cid').all(name)
    const projection = columns.map(column => {
      assert(typeof column.name === 'string' && /^\w+$/.test(column.name))
      return column.type === 'TEXT' ? `CAST("${column.name}" AS BLOB) AS "${column.name}"` : `"${column.name}"`
    })
    const statement = db.prepare(`SELECT ${projection.join(', ')} FROM "${name}"`)
    statement.setReadBigInts(true)
    const rows = statement.all().map(row => JSON.stringify(row, (_key, value) => (typeof value === 'bigint' ? value.toString() : value)))
    tables[name] = createHash('sha256').update(rows.sort().join('\n')).digest('hex')
  }
  return tables
}

type Checks = ReturnType<typeof queries> & {
  eq(what: string, stored: unknown, expected: unknown): void
}

export async function verify(db: DatabaseSync, tool: string, projects: ProjectSummary[]) {
  const { loadCache } = await import('../src/session-cache.js')
  const cache = await loadCache(undefined, true, tool)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
  let fields = 0
  const bad: string[] = []
  const eq = (what: string, stored: unknown, expected: unknown) => {
    fields++
    const value = typeof expected === 'boolean' && typeof stored === 'number' ? Number(expected) : (expected ?? null)
    if (!isDeepStrictEqual(stored ?? null, value)) {
      bad.push(`${what}: db=${JSON.stringify(stored)} reader=${JSON.stringify(expected)}`.slice(0, 300))
    }
  }

  const checks = { ...queries(db), eq }
  const section = cache.providers[tool]
  await verifySessions(checks, section?.files ?? {}, tool, projects)
  if (section) verifySources(checks, tool, section)
  verifySums(checks)
  await verifyCheckpoints(checks, tool)
  await verifyHistory(checks)
  assert.equal(bad.length, 0, `${bad.length} mismatched fields of ${fields}\n${bad.slice(0, 10).join('\n')}`)
  return { fields, tables: tableDigests(db) }
}

const ms = (iso?: string) => (iso ? Date.parse(iso) : null)
const day = (iso: string) => {
  const d = new Date(iso)
  return d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate()
}

async function verifySessions({ one, many, eq }: Checks, files: Record<string, CachedFile>, tool: string, projects: ProjectSummary[]) {
  const { inferSessionProvider } = await import('../src/session-output.js')
  const { matchesCorrection } = await import('../src/workflow-insights.js')
  const { PROVIDER_ID_RULES, PROVIDER_PARSE_VERSIONS } = await import('../src/session-cache.js')
  // what the reader saved per call, by key, with the file it came from
  const byKey = new Map<string, { path: string; call: CachedCall; cwd?: string }>()
  for (const [path, file] of Object.entries(files)) {
    let cwd: string | undefined
    for (const t of file.turns)
      for (const c of t.calls) {
        if (tool === 'claude' && c.cwd) cwd = c.cwd
        if (!byKey.has(c.deduplicationKey)) byKey.set(c.deduplicationKey, { path, call: c, cwd })
      }
  }

  const PR = /github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/
  // sessions grouped by native id, in the order the reader returned them
  const groups = new Map<string, Array<{ p: ProjectSummary; s: SessionSummary }>>()
  for (const p of projects)
    for (const s of p.sessions) {
      const key = `${inferSessionProvider(s)}\0${s.sessionId}`
      groups.set(key, [...(groups.get(key) ?? []), { p, s }])
    }
  eq('session count', one(`SELECT count(*) n FROM sessions`).n, groups.size)
  for (const [key, parts] of groups) {
    const [prov, native] = key.split('\0')
    const row = one(
      `SELECT s.*, pr.name provider, p.path_key, p.name project_name, src.path source_path FROM sessions s JOIN providers pr ON pr.id = s.provider_id
      LEFT JOIN projects p ON p.id = s.project_id LEFT JOIN sources src ON src.id = s.source_id WHERE pr.name = ? AND s.native_id = ?`,
      prov,
      native,
    )
    assert(row, `${native}: session missing`)
    const ss = parts.map(x => x.s)
    const first = <T>(f: (s: SessionSummary) => T) => ss.map(f).find(v => v !== undefined && v !== null)
    eq(`${native}.project`, row.path_key, parts[0]!.p.projectPath || parts[0]!.p.project)
    eq(
      `${native}.title`,
      row.title,
      first(s => s.title),
    )
    eq(
      `${native}.working_directory`,
      row.working_directory,
      first(s => s.workingDirectory),
    )
    eq(`${native}.first_ts`, row.first_ts, Math.min(...ss.map(s => Date.parse(s.firstTimestamp))))
    eq(`${native}.last_ts`, row.last_ts, Math.max(...ss.map(s => Date.parse(s.lastTimestamp))))
    eq(`${native}.is_sidechain`, row.is_sidechain, ss.some(s => s.isSidechain) ? 1 : 0)
    eq(
      `${native}.agent_type`,
      row.agent_type,
      first(s => s.agentType),
    )
    eq(
      `${native}.agent_name`,
      row.agent_name,
      first(s => s.agentName),
    )
    eq(`${native}.agent_started_at`, row.agent_started_at, ms(first(s => s.agentStartedAt)))
    eq(
      `${native}.pr_attribution_source`,
      row.pr_attribution_source,
      // A link that came from another session is told by the reader, not stored.
      first(s => (s.prAttributionSource === 'transcript' || s.prAttributionSource === 'explicit-reference' ? s.prAttributionSource : undefined)),
    )
    eq(
      `${native}.lineage_role`,
      row.lineage_role,
      first(s => s.lineage?.role),
    )
    eq(
      `${native}.parent_native_id`,
      row.parent_native_id,
      first(s => (s.lineage?.role === 'child' ? s.lineage.parentSessionId : s.parentSessionId)),
    )
    const since = first(s => s.retained?.since)
    eq(`${native}.retained_since`, row.retained_since, since ? Date.parse(`${since}T00:00:00`) : null)
    const metaPath = first(s => s.agentMetaPath)
    const desc = metaPath && existsSync(metaPath) ? JSON.parse(readFileSync(metaPath, 'utf8')).description?.slice(0, 200) : null
    eq(`${native}.agent_description`, row.agent_description, desc)
    const sourcePath =
      Object.entries(files).find(([, f]) => f.turns.some(t => t.sessionId === native))?.[0] ??
      ss.flatMap(s => s.turns.flatMap(t => t.assistantCalls.map(c => byKey.get(c.deduplicationKey)?.path))).find(Boolean) ??
      `${prov}:session:${native}`
    eq(`${native}.source`, row.source_path, sourcePath)
    eq(
      `${native}.mcp`,
      many('SELECT server FROM session_mcp_servers WHERE session_id = ? ORDER BY server', row.id).map(r => r.server),
      [...new Set(ss.flatMap(s => s.mcpInventory ?? []))].sort(),
    )
    eq(
      `${native}.slices`,
      many(
        `SELECT sl.name, p.path_key FROM session_slices sl JOIN projects p ON p.id = sl.project_id WHERE session_id = ? ORDER BY record, sl.name`,
        row.id,
      )
        .map(r => r.name)
        .sort(),
      [...new Set(parts.map(x => `${x.s.project || x.p.project}\0${x.p.projectPath || x.p.project}`))].map(k => k.split('\0')[0]).sort(),
    )
    const how = first(s => s.prAttributionSource) ?? 'transcript'
    eq(
      `${native}.session prs`,
      many('SELECT url, how FROM pr_links WHERE session_id = ? AND turn_id IS NULL ORDER BY url', row.id).map(r => `${r.url} ${r.how}`),
      [...new Set(ss.flatMap(s => s.prLinks ?? []))]
        .filter(u => PR.test(u))
        .sort()
        .map(u => `${u} ${how}`),
    )
    const links: string[] = []
    for (const s of ss) {
      for (const [a, t] of Object.entries(s.agentSpawnLinks ?? {})) links.push(`${a} ${t} 0`)
      for (const a of s.ambiguousSpawnAgentIds ?? []) if (!(a in (s.agentSpawnLinks ?? {}))) links.push(`${a} null 1`)
    }
    eq(
      `${native}.spawn links`,
      many('SELECT agent_id, tool_use_id, ambiguous FROM agent_spawn_links WHERE parent_session_id = ? ORDER BY agent_id', row.id).map(
        r => `${r.agent_id} ${r.tool_use_id} ${r.ambiguous}`,
      ),
      [...new Set(links)].sort(),
    )
    const copies = files[sourcePath]?.copyOrigin
    eq(
      `${native}.copies`,
      many('SELECT parent_native_id, fork_at_step FROM session_copies WHERE session_id = ? ORDER BY parent_native_id', row.id).map(
        r => `${r.parent_native_id} ${r.fork_at_step}`,
      ),
      Array.isArray(copies) ? [...new Set(copies.map(c => `${c.id} ${c.forkAt ?? null}`))].sort() : [],
    )
    // turns and calls, in order
    const turns = many(
      `SELECT t.*, p.path_key FROM turns t LEFT JOIN projects p ON p.id = t.project_id WHERE session_id = ? ORDER BY ordinal`,
      row.id,
    )
    const readerTurns = parts.flatMap(x => x.s.turns.map(t => ({ t, project: x.p.projectPath || x.p.project })))
    eq(`${native}.turn count`, turns.length, readerTurns.length)
    const stamps = new Set<number>()
    readerTurns.forEach(({ t, project }, i) => {
      const r = turns[i]
      const tw = `${native}.turn${i}`
      if (!r) return
      const origins = t.assistantCalls.map(c => byKey.get(c.deduplicationKey))
      const tsIso = t.timestamp || t.assistantCalls[0]?.timestamp
      eq(`${tw}.ts`, r.ts, Date.parse(tsIso))
      eq(`${tw}.day`, r.day, day(tsIso))
      eq(`${tw}.project`, r.path_key, project)
      eq(`${tw}.user_message`, r.user_message, (t.userMessage ?? '').slice(0, 2000))
      eq(`${tw}.git_branch`, r.git_branch, t.gitBranch)
      eq(`${tw}.category`, r.category, t.category)
      eq(`${tw}.sub_category`, r.sub_category, t.subCategory)
      eq(`${tw}.retries`, r.retries, t.retries)
      eq(`${tw}.has_edits`, r.has_edits, t.hasEdits)
      eq(`${tw}.project_continuation`, r.project_continuation, t.projectContinuation ?? false)
      eq(`${tw}.calls`, r.calls, t.assistantCalls.length)
      eq(
        `${tw}.cost`,
        r.cost_usd,
        t.assistantCalls.reduce((a, c) => a + c.costUSD, 0),
      )
      eq(`${tw}.correction`, r.correction, !!(t.userMessage && matchesCorrection(t.userMessage)))
      eq(`${tw}.interaction_key`, r.interaction_key, origins.find(o => o?.call.interactionKey)?.call.interactionKey)
      eq(`${tw}.prompt_at`, r.prompt_at, ms(origins.find(o => o?.call.promptAt)?.call.promptAt))
      eq(
        `${tw}.prs`,
        many('SELECT url, how FROM pr_links WHERE turn_id = ? ORDER BY url', r.id).map(x => `${x.url} ${x.how}`),
        [...new Set<string>(t.prRefs ?? [])]
          .filter(u => PR.test(u))
          .sort()
          .map(u => `${u} ${how}`),
      )
      const calls = many(
        `SELECT c.*, m.name model, b.name baseline, src.path source_path, r.version parser, r.id_rule FROM calls c JOIN models m ON m.id = c.model_id
        LEFT JOIN models b ON b.id = c.savings_baseline_model_id JOIN sources src ON src.id = c.source_id
        JOIN parsers r ON r.id = c.parser_id AND r.provider_id = c.provider_id WHERE turn_id = ? ORDER BY c.id`,
        r.id,
      )
      eq(`${tw}.call count`, calls.length, t.assistantCalls.length)
      const spawnIds: Array<string | null> = []
      t.assistantCalls.forEach((c, ci: number) => {
        const d = calls[ci]
        if (!d) return
        const o = origins[ci]
        const cc = o?.call
        const cw = `${tw}.call${ci}`
        const u = c.usage
        const expect: Record<string, unknown> = {
          model: c.model,
          id_rule: PROVIDER_ID_RULES[prov!],
          ts: Date.parse(c.timestamp),
          day: day(c.timestamp),
          dedup_key: c.deduplicationKey,
          supplementary: !!c.supplementaryAccounting,
          twin_of: c.twinOf,
          request_count: c.requestCount ?? 1,
          speed: c.speed,
          effort: c.effort,
          route: c.route,
          billing: c.billing,
          failure: c.failure,
          interrupted: !!c.interrupted,
          input_tokens: u.inputTokens,
          output_tokens: u.outputTokens,
          reasoning_tokens: u.reasoningTokens,
          cache_write_tokens: u.cacheCreationInputTokens,
          cache_write_1h_tokens: c.cacheCreationOneHourTokens ?? 0,
          cache_read_tokens: u.cacheReadInputTokens,
          cached_input_tokens: u.cachedInputTokens,
          web_search_requests: u.webSearchRequests,
          cost_usd: c.costUSD,
          cost_basis: c.costBasis ?? 'calculated',
          list_cost_usd: c.listCostUSD,
          estimated_cost_usd: c.isEstimated ? (c.estimatedCostUSD ?? c.costUSD) : 0,
          savings_usd: c.savingsUSD ?? 0,
          baseline: c.savingsBaselineModel,
          nano_aiu: c.nanoAiu,
          generation_ms: c.generationMs,
          active_duration_ms: c.activeDurationMs,
          active_generated_tokens: c.activeGeneratedTokens,
          tool_wait_ms: c.toolWaitMs,
          loc_added: c.locAdded ?? 0,
          loc_removed: c.locRemoved ?? 0,
          tool_errors: c.toolErrors ?? 0,
          user_modified: !!c.userModified,
          has_agent_spawn: !!c.hasAgentSpawn,
          has_plan_mode: !!c.hasPlanMode,
          helper_run: c.helperRun,
          usage_record: c.usageRecord,
          project_from_steps: !!c.projectFromSteps,
          // fields only the saved results hold
          tool_cost_usd: cc?.costUSD,
          fallback_cost_usd: cc?.fallbackCostUSD,
          cost_rung: cc?.costRung,
          edit_failed: cc?.editFailed ?? 0,
          initiator: cc?.initiator,
          api_call_id: cc?.apiCallId,
          request_multiplier: cc?.requestMultiplier,
          compacted_at: ms(cc?.compactedAt),
          source_path: o?.path ?? sourcePath,
          cwd: c.cwd ?? o?.cwd ?? (cc?.workingDirectoryProvenance === 'provider-field' ? cc.workingDirectory : null),
        }
        for (const [k, v] of Object.entries(expect)) eq(`${cw}.${k}`, d[k], v)
        eq(`${cw}.parser`, String(d.parser).replace(/, results \d+$/, ''), PROVIDER_PARSE_VERSIONS[prov!] ?? 'base')
        eq(`${cw}.dedup_hash`, String(d.dedup_hash), String(createHash('sha1').update(c.deduplicationKey).digest().readBigInt64BE(0)))
        for (const stamp of cc?.initiator === 'compaction' ? [cc.timestamp] : (cc?.compactions ?? [])) stamps.add(Date.parse(stamp))
        const tools = many('SELECT * FROM tool_calls WHERE call_id = ? ORDER BY kind, step, position', d.id)
        const names = tools.filter(x => x.kind === 'name')
        eq(
          `${cw}.tools`,
          names.map(x => x.tool),
          c.tools,
        )
        eq(
          `${cw}.mcp`,
          names.map(x => x.mcp_server),
          c.tools.map((x: string) => (x.startsWith('mcp__') ? (x.split('__')[1] ?? null) : null)),
        )
        eq(
          `${cw}.steps`,
          names.map(x => [x.at_ms, x.duration_ms, x.output_chars, x.exit_code, x.cause]),
          c.tools.map((_: string, i: number) => {
            const s = c.toolSteps?.[i]
            return [s?.at ?? null, s?.ms ?? null, s?.chars ?? null, s?.exitCode ?? null, s?.cause ?? null]
          }),
        )
        if (c.toolSteps && c.toolSteps.length > c.tools.length) eq(`${cw}.extra steps`, 0, c.toolSteps.length - c.tools.length)
        eq(
          `${cw}.bash`,
          tools.filter(x => x.kind === 'bash').map(x => x.bash_command),
          c.bashCommands,
        )
        const seq = tools.filter(x => x.kind === 'seq')
        eq(
          `${cw}.sequence`,
          seq.map(x => [x.step, x.tool, x.file_path, x.command, x.cwd]),
          (c.toolSequence ?? []).flatMap((st, si: number) =>
            st.map(tc => [si, tc.tool, tc.file ?? null, tc.command ?? null, tc.cwd ?? null]),
          ),
        )
        const refs = many(
          `SELECT tc.step, tc.position, r.kind, r.value FROM tool_call_refs r JOIN tool_calls tc ON tc.id = r.tool_call_id WHERE tc.call_id = ? ORDER BY 1, 2, 3, 4`,
          d.id,
        )
        eq(
          `${cw}.refs`,
          refs.map(x => `${x.step}.${x.position} ${x.kind} ${x.value}`),
          (c.toolSequence ?? [])
            .flatMap((st, si: number) =>
              st.flatMap((tc, pi: number) => [
                ...[...new Set<string>(tc.commits ?? [])].map(v => `${si}.${pi} commit ${v}`),
                ...[...new Set<string>(tc.printed ?? [])].map(v => `${si}.${pi} printed ${v}`),
              ]),
            )
            .sort(),
        )
        eq(
          `${cw}.skills`,
          many('SELECT skill FROM call_skills WHERE call_id = ? ORDER BY skill', d.id).map(x => x.skill),
          [...new Set(c.skills ?? [])].sort(),
        )
        const subs = many('SELECT subagent_type, spawn_tool_use_id FROM call_subagents WHERE call_id = ? ORDER BY position', d.id)
        eq(
          `${cw}.subagents`,
          subs.map(x => x.subagent_type),
          c.subagentTypes ?? [],
        )
        for (const { spawn_tool_use_id: id } of subs) {
          assert(id === null || typeof id === 'string')
          spawnIds.push(id)
        }
      })
      const want = t.spawnToolUseIds ?? []
      eq(
        `${tw}.spawn ids`,
        spawnIds.filter(x => x !== null),
        want.slice(0, spawnIds.length),
      )
      if (want.length > spawnIds.length) eq(`${tw}.spawn ids without a sub-agent row`, 0, want.length - spawnIds.length)
    })
    eq(
      `${native}.compactions`,
      many('SELECT ts FROM compactions WHERE session_id = ? ORDER BY ts', row.id).map(r => r.ts),
      [...stamps].sort((a, b) => a - b),
    )
  }
}

function verifySources({ one, eq }: Checks, tool: string, section: ProviderSection) {
  const files = section.files
  // sources: what the reader saved about each file
  for (const [path, f] of Object.entries(files)) {
    const r = one('SELECT s.* FROM sources s JOIN providers p ON p.id = s.provider_id WHERE p.name = ? AND s.path = ?', tool, path)
    assert(r, `source ${path} missing`)
    const net = f.fingerprint.dev === 0 && f.fingerprint.ino === 0 && f.fingerprint.sizeBytes === 0
    const exp = {
      dev: net ? null : f.fingerprint.dev,
      ino: net ? null : f.fingerprint.ino,
      mtime_ms: net ? null : Math.floor(f.fingerprint.mtimeMs),
      size_bytes: net ? null : f.fingerprint.sizeBytes,
      read_offset: f.lastCompleteLineOffset,
      state: f.failed ? 'failed' : 'live',
      failed_at: ms(f.failedAt),
      retry_count: f.retryableFailures ?? 0,
      parser_version: section.envFingerprint,
    }
    for (const [k, v] of Object.entries(exp)) eq(`source ${path.slice(-40)}.${k}`, r[k], v)
    if (f.durable) eq(`source ${path.slice(-40)}.durable`, r.durable, 1)
  }
}

function verifySums({ one, many, eq }: Checks) {
  // Stored sums agree with the calls they sum. Money is added in another order, so its last digit can differ.
  for (const r of many(`SELECT session_id, sum(cost_usd) c, sum(input_tokens) i FROM session_day GROUP BY session_id`)) {
    const c = one('SELECT sum(cost_usd) c, sum(input_tokens) i FROM calls WHERE session_id = ? AND counted = 1', r.session_id)
    const near = Math.abs(Number(r.c) - Number(c.c)) <= 1e-9 * Math.abs(Number(c.c))
    eq(`sums ${r.session_id}`, [near ? c.c : r.c, r.i], [c.c, c.i])
  }
  eq(
    'sums sessions',
    one('SELECT count(DISTINCT session_id) n FROM session_day').n,
    one('SELECT count(DISTINCT session_id) n FROM calls WHERE counted = 1 AND turn_id IS NOT NULL').n,
  )
}

function readJson<T>(name: string): T {
  return JSON.parse(readFileSync(join(process.env.CODEBURN_CACHE_DIR!, name), 'utf8'))
}

async function verifyCheckpoints({ one, many, eq }: Checks, tool: string) {
  const cacheDir = process.env.CODEBURN_CACHE_DIR!
  if (tool === 'hermes') {
    const { HERMES_SESSION_LEDGER_FILENAME } = await import('../src/hermes-session-ledger.js')
    const ledger = readJson<HermesSessionLedger>(HERMES_SESSION_LEDGER_FILENAME)
    assert(Object.keys(ledger.cursors).length > 0, 'Hermes sample did not exercise cursors')
    const want = Object.entries(ledger.cursors)
      .flatMap(([prof, ss]) =>
        Object.entries(ss).map(([id, c]) =>
          [
            prof,
            id,
            c.lastSeen.inputTokens,
            c.lastSeen.outputTokens,
            c.lastSeen.cacheReadTokens,
            c.lastSeen.cacheWriteTokens,
            c.lastSeen.reasoningTokens,
            c.lastSeen.costUSD,
            c.lastSeen.costBasis,
            c.rebuild ? 1 : 0,
          ].join('|'),
        ),
      )
      .sort()
    eq(
      'hermes usage_cursors',
      many('SELECT * FROM usage_cursors ORDER BY scope, session_native_id')
        .map(r =>
          [
            r.scope,
            r.session_native_id,
            r.input_tokens,
            r.output_tokens,
            r.cache_read_tokens,
            r.cache_write_tokens,
            r.reasoning_tokens,
            r.cost_usd,
            r.cost_basis,
            r.rebuild,
          ].join('|'),
        )
        .sort(),
      want,
    )
  }
  if (tool === 'codex') {
    const { codexCacheFileName } = await import('../src/codex-cache.js')
    type FileEntry = { resumeOffset?: number; resumeCallCount?: number; resumeState?: Record<string, unknown> }
    const results = readJson<{ files: Record<string, FileEntry> }>(codexCacheFileName())
    let resumes = 0
    for (const [path, e] of Object.entries(results.files)) {
      if (!e.resumeState || e.resumeOffset === undefined) continue
      resumes++
      const r = one('SELECT r.* FROM source_resume r JOIN sources s ON s.id = r.source_id WHERE s.path = ?', path)
      assert(r, `resume ${path} missing`)
      const items = many('SELECT * FROM source_resume_items WHERE source_id = ? ORDER BY list, position, step', r.source_id)
      const list = (l: string) => items.filter(x => x.list === l)
      const seq: unknown[][] = []
      for (const x of list('sequence')) {
        assert(typeof x.position === 'number')
        const step = (seq[x.position] ??= [])
        step.push({
          tool: x.value,
          ...(x.file_path ? { file: x.file_path } : {}),
          ...(x.command ? { command: x.command } : {}),
          ...(x.cwd ? { cwd: x.cwd } : {}),
        })
      }
      const back: Record<string, unknown> = {
        sessionModel: r.session_model ?? undefined,
        sessionId: r.session_native_id,
        threadId: r.thread_id ?? undefined,
        sessionCwd: r.session_cwd ?? undefined,
        forkedFromId: r.forked_from_id,
        forkReplayState:
          r.fork_started_at === null
            ? undefined
            : { startedAtMs: r.fork_started_at, lastReplayAtMs: r.fork_last_replay_at, active: !!r.fork_active },
        prevCumulativeTotal: r.prev_cumulative_total,
        restartEpoch: r.restart_epoch ?? undefined,
        prevInfoIdentity: r.prev_info_identity,
        hasTokenUsageRecord: r.has_token_usage_record === null ? undefined : !!r.has_token_usage_record,
        serviceTier: r.service_tier ?? undefined,
        effortContext: r.has_effort_context ? [r.effort_turn_id, r.effort_model, r.effort_level] : undefined,
        effortContexts: list('effort').length ? Object.fromEntries(list('effort').map(x => [x.value, [x.model, x.level]])) : undefined,
        prevInput: r.prev_input,
        prevCached: r.prev_cached,
        prevCacheWrite: r.prev_cache_write,
        prevOutput: r.prev_output,
        prevReasoning: r.prev_reasoning,
        pendingTools: list('tool').map(x => x.value),
        pendingToolSequence: seq,
        pendingNativeToolEvents: list('native_event').map(x => ({
          tool: x.value,
          toolIndex: x.tool_index,
          sequenceIndex: x.sequence_index,
        })),
        nativeToolEventIdentities: list('native_identity').map(x => x.value),
        pendingSkills: list('skill').map(x => x.value),
        pendingUserMessage: r.pending_user_message,
        pendingOutputChars: r.pending_output_chars,
        pendingLocAdded: r.pending_loc_added,
        pendingLocRemoved: r.pending_loc_removed,
        pendingEditFailed: r.pending_edit_failed,
        estCounter: r.est_counter,
        turnCounter: r.turn_counter,
        currentTurnId: r.current_turn_id,
        taskStartedAt: r.task_started_at ?? undefined,
        taskActiveStartedAt: r.task_active_started_at ?? undefined,
      }
      const want = e.resumeState
      for (const k of new Set([...Object.keys(want), ...Object.keys(back)])) eq(`resume ${path.slice(-20)}.${k}`, back[k], want[k])
      eq(`resume ${path.slice(-20)}.offset`, r.resume_offset, e.resumeOffset)
      eq(`resume ${path.slice(-20)}.callCount`, r.call_count, e.resumeCallCount ?? 0)
    }
    assert(resumes > 0, 'Codex sample did not exercise resume state')
    eq('codex resume points', one('SELECT count(*) n FROM source_resume').n, resumes)
  }
  if (tool === 'cursor') {
    const { cursorCacheFileName } = await import('../src/cursor-cache.js')
    const name = cursorCacheFileName()
    const results = existsSync(join(cacheDir, name)) ? readJson<{ dbPath: string; lookbackFloor: string }>(name) : null
    if (results)
      eq(
        'cursor covered_from',
        one('SELECT covered_from c FROM sources WHERE path = ?', results.dbPath)?.c,
        Date.parse(results.lookbackFloor),
      )
    const { cursorImportPath } = await import('../src/cursor-import.js')
    const store: CursorImportStore = JSON.parse(readFileSync(cursorImportPath(), 'utf8'))
    assert(store.ranges.length > 0, 'Cursor sample did not exercise imported ranges')
    eq(
      'cursor import_coverage',
      many('SELECT start_text, end_text, origin, account FROM import_coverage ORDER BY start_text').map(r =>
        [r.start_text, r.end_text, r.origin, r.account].join('|'),
      ),
      store.ranges.map(x => [x.start, x.end, x.source ?? 'csv', x.account ?? ''].join('|')).sort(),
    )
  }
}

async function verifyHistory({ one, many, eq }: Checks) {
  // daily history
  const { DAILY_CACHE_VERSION } = await import('../src/daily-cache.js')
  const daily = readJson<DailyCache>(`daily-cache.v${DAILY_CACHE_VERSION}.json`)
  assert(daily.days.length > 0, 'Daily history was empty')
  eq('whole day count', one('SELECT count(*) n FROM saved_whole_days').n, daily.days.length)
  for (const d of daily.days) {
    const di = Number(d.date.replaceAll('-', ''))
    const w = one('SELECT * FROM saved_whole_days WHERE day = ?', di)
    eq(`whole ${d.date}`, w ? [w.calls, w.cost_usd, w.input_tokens, w.output_tokens, w.carried] : null, [
      d.calls ?? 0,
      d.cost ?? 0,
      d.inputTokens ?? null,
      d.outputTokens ?? null,
      d.carried ? 1 : 0,
    ])
    eq(
      `whole models ${d.date}`,
      many(
        'SELECT m.name, x.calls, x.cost_usd FROM saved_whole_day_models x JOIN models m ON m.id = x.model_id WHERE day = ? ORDER BY position',
        di,
      ).map(r => `${r.name} ${r.calls} ${r.cost_usd}`),
      Object.entries(d.models ?? {}).map(([n, m]) => `${n} ${m.calls ?? 0} ${m.cost ?? 0}`),
    )
    for (const [prov, s] of Object.entries(d.providers ?? {})) {
      const r = one('SELECT x.* FROM saved_days x JOIN providers p ON p.id = x.provider_id WHERE p.name = ? AND day = ?', prov, di)
      eq(`saved ${prov} ${d.date}`, r ? [r.calls, r.cost_usd, r.sessions, r.input_tokens, r.output_tokens, r.present] : null, [
        s.calls ?? 0,
        s.cost ?? 0,
        s.sessions ?? null,
        s.inputTokens ?? null,
        s.outputTokens ?? null,
        1,
      ])
      eq(
        `saved categories ${prov} ${d.date}`,
        many(
          'SELECT category, turns, cost_usd FROM saved_day_categories x JOIN providers p ON p.id = x.provider_id WHERE p.name = ? AND day = ? ORDER BY category',
          prov,
          di,
        ).map(r => `${r.category} ${r.turns} ${r.cost_usd}`),
        Object.entries(s.categories ?? {})
          .map(([c, v]) => `${c} ${v.turns ?? 0} ${v.cost ?? 0}`)
          .sort(),
      )
      eq(
        `saved projects ${prov} ${d.date}`,
        many(
          'SELECT hex(project_key) key_hex, calls, cost_usd FROM saved_day_projects x JOIN providers p ON p.id = x.provider_id WHERE p.name = ? AND day = ? ORDER BY project_key',
          prov,
          di,
        ).map(r => `${Buffer.from(String(r.key_hex), 'hex').toString()} ${r.calls} ${r.cost_usd}`),
        Object.entries(s.projects ?? {})
          .map(([k, v]) => `${k} ${v.calls ?? 0} ${v.cost ?? 0}`)
          .sort(),
      )
    }
  }
}
