import { prepareNames } from './reader/names.js'
import { KEPT_BY_WRITER } from './kept.js'
import { each } from './rows.js'
import { dayKey } from './reader/range.js'
import { CALL_FLAGS } from '../db-schema.js'
import { isProxiedPath } from '../models.js'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import type {
  ClassifiedTurn,
  DateRange,
  ParsedApiCall,
  ProjectSummary,
  SessionSourceMetadata,
  SessionSummary,
  ToolCall,
  ToolStep,
} from '../types.js'
import {
  mergeProjectsByCrossProviderKey,
  buildSessionSummary,
  correlateCrossProviderPrSessions,
  excludeAggregateOnlyProjects,
  filterProjectsByDateRange,
  summarizeProject,
} from '../parser.js'
import { toDateString } from '../daily-cache.js'
import { readersOf } from '../tools.js'

type Slice = {
  project_position: number
  position: number
  in_range: number
  own: number
  project_name: string
  path: string
  name: string
  session_id: number
  native_id: string
  provider: string
  first_ordinal: number
  turn_count: number
  source_key: string
  source_kind: SessionSourceMetadata['kind'] | null
  source_label: string
  source_path: string
  account_key: string | null
  account_label: string
  plan: string | null
  title: string | null
  working_directory: string | null
  parent_native_id: string | null
  agent_type: string | null
  agent_id: string | null
  agent_name: string | null
  agent_started_at: number | null
  is_sidechain: number
  lineage_role: 'root' | 'child' | null
  retained_since: number | null
  is_primary: number | null
  primary_project: string
  primary_path: string
}

// Calls and tool invocations dominate large reports. Returning tuples avoids
// constructing a dictionary with dozens of keys per call in node:sqlite.
// Node 22.15 only supports named rows. The projections below use unique,
// non-numeric names so Object.values keeps exactly the SELECT order.
export function tuples<Row extends unknown[]>(db: DatabaseSync, sql: string) {
  const statement = db.prepare(sql)
  if (typeof statement.setReturnArrays === 'function') {
    statement.setReturnArrays(true)
    return (...args: SQLInputValue[]) => statement.all(...args) as unknown as Row[]
  }
  return (...args: SQLInputValue[]) => statement.all(...args).map(row => Object.values(row) as Row)
}

type ToolRow = [
  id: number, callId: number, kind: string, step: number, position: number,
  tool: string, filePath: string | null, command: string | null, bashCommand: string | null, cwd: string | null,
  at: number | null, duration: number | null, chars: number | null, exitCode: number | null, cause: ToolStep['cause'] | null,
]

type CallRow = [
  id: number,
  reportFlags: number,
  turnId: number,
  model: string,
  speed: ParsedApiCall['speed'],
  tsText: string | null,
  ts: number,
  dedupKey: string | Uint8Array,
  inputTokens: number,
  outputTokens: number,
  reasoningTokens: number,
  cacheWriteTokens: number,
  cacheWriteOneHourTokens: number,
  cacheReadTokens: number,
  cachedInputTokens: number,
  webSearchRequests: number,
  costUsd: number,
  costBasis: ParsedApiCall['costBasis'],
  listCostUsd: number | null,
  estimatedCostUsd: number,
  savingsUsd: number,
  baseline: string | null,
  supplementary: number,
  requestCount: number,
  hasAgentSpawn: number,
  hasPlanMode: number,
  interrupted: number,
  userModified: number,
  projectFromSteps: number,
  generationMs: number | null,
  activeDurationMs: number | null,
  activeGeneratedTokens: number | null,
  toolWaitMs: number | null,
  nanoAiu: number | null,
  billing: ParsedApiCall['billing'] | null,
  failure: ParsedApiCall['failure'] | null,
  locAdded: number,
  locRemoved: number,
  toolErrors: number,
  effort: string | null,
  route: string | null,
  twinOf: string | null,
  cwd: string | null,
  helperRun: string | null,
  usageRecord: string | null,
]

function callFromRow(provider: string, row: CallRow): ParsedApiCall {
  const [
    , flags, , model, speed,
    tsText, ts, dedupKey, inputTokens, outputTokens,
    reasoningTokens, cacheWriteTokens, cacheWriteOneHourTokens, cacheReadTokens, cachedInputTokens,
    webSearchRequests, costUsd, costBasis, listCostUsd, estimatedCostUsd,
    savingsUsd, baseline, supplementary, requestCount, hasAgentSpawn,
    hasPlanMode, interrupted, userModified, projectFromSteps, generationMs,
    activeDurationMs, activeGeneratedTokens, toolWaitMs, nanoAiu, billing,
    failure, locAdded, locRemoved, toolErrors, effort,
    route, twinOf, cwd, helperRun, usageRecord,
  ] = row
  const call: ParsedApiCall = {
    provider,
    model,
    timestamp: tsText ?? new Date(ts).toISOString(),
    deduplicationKey: typeof dedupKey === 'string' ? dedupKey : Buffer.from(dedupKey).toString(),
    speed,
    costUSD: costUsd,
    tools: [],
    mcpTools: [],
    skills: [],
    subagentTypes: [],
    bashCommands: [],
    hasAgentSpawn: !!hasAgentSpawn,
    hasPlanMode: !!hasPlanMode,
    usage: {
      inputTokens,
      outputTokens,
      reasoningTokens,
      cacheCreationInputTokens: cacheWriteTokens,
      cacheReadInputTokens: cacheReadTokens,
      cachedInputTokens,
      webSearchRequests,
    },
  }
  if (flags & CALL_FLAGS.costBasis) call.costBasis = costBasis
  if (listCostUsd !== null) call.listCostUSD = listCostUsd
  if (flags & CALL_FLAGS.estimated) call.isEstimated = true
  if (flags & CALL_FLAGS.estimatedCost) call.estimatedCostUSD = estimatedCostUsd
  if (baseline !== null) call.savingsBaselineModel = baseline
  if (flags & CALL_FLAGS.localSavings) call.isLocalSavings = true
  if (flags & CALL_FLAGS.savings) call.savingsUSD = savingsUsd
  if (flags & CALL_FLAGS.oneHour) call.cacheCreationOneHourTokens = cacheWriteOneHourTokens
  if (supplementary) call.supplementaryAccounting = true
  if (flags & CALL_FLAGS.requestCount) call.requestCount = requestCount
  if (projectFromSteps) call.projectFromSteps = true
  if (interrupted) call.interrupted = true
  if (userModified) call.userModified = true
  if (generationMs !== null) call.generationMs = generationMs
  if (activeDurationMs !== null) call.activeDurationMs = activeDurationMs
  if (activeGeneratedTokens !== null) call.activeGeneratedTokens = activeGeneratedTokens
  if (toolWaitMs !== null) call.toolWaitMs = toolWaitMs
  if (nanoAiu !== null) call.nanoAiu = nanoAiu
  if (locAdded) call.locAdded = locAdded
  if (locRemoved) call.locRemoved = locRemoved
  if (toolErrors) call.toolErrors = toolErrors
  if (billing) call.billing = billing
  if (failure) call.failure = failure
  if (effort) call.effort = effort
  if (route) call.route = route
  if (twinOf) call.twinOf = twinOf
  if (helperRun) call.helperRun = helperRun
  if (usageRecord) call.usageRecord = usageRecord
  if (flags & CALL_FLAGS.cwd && cwd !== null) call.cwd = cwd
  return call
}

/** The counted calls of one session by its row, without what their tools did. */
export function callReader(db: DatabaseSync, provider = 'claude'): (session: number) => ParsedApiCall[] {
  let rows: ReturnType<typeof statements>['calls'] | undefined
  return session => (rows ??= statements(db).calls)(session).map(row => callFromRow(provider, row))
}

function statements(db: DatabaseSync, range?: DateRange) {
  // A turn crossing midnight needs all its calls until the parser slices
  // it. Older PR-bearing turns supply the boundary seed. Everything else
  // outside the range can stay in SQLite, especially large tool payloads.
  const callWindow = range
    ? `AND c.turn_id IN (
    SELECT turn_id FROM calls WHERE session_id=? AND ts BETWEEN ? AND ? AND counted=1
    UNION SELECT turn_id FROM pr_links WHERE session_id=? AND turn_id IS NOT NULL
  )`
    : ''
  const toolWindow = range ? 'AND c.ts BETWEEN ? AND ?' : ''

  // A bounded scan seeks matching turns via calls_turn. Each turn must
  // retain insertion order, but their global order comes from turns.ordinal.
  // This avoids sorting wide call rows and loading a session's whole history.
  // Never project the 64-bit dedup hash through a JS number.
  // Some Node releases truncate TEXT at the first NUL. Probe once and
  // preserve binary separators on those runtimes with a BLOB projection.
  const key = db.prepare("SELECT char(0)||'x' AS k").get()?.k === '\0x' ? 'c.dedup_key' : 'CAST(c.dedup_key AS BLOB)'
  const calls = tuples<CallRow>(db, `SELECT c.id,c.report_flags,c.turn_id,m.name model,c.speed,c.ts_text,c.ts,${key} dedup_key,c.input_tokens,
    c.output_tokens,c.reasoning_tokens,c.cache_write_tokens,c.cache_write_1h_tokens,c.cache_read_tokens,
    c.cached_input_tokens,c.web_search_requests,c.cost_usd,c.cost_basis,c.list_cost_usd,c.estimated_cost_usd,
    c.savings_usd,b.name baseline,c.supplementary,c.request_count,c.has_agent_spawn,c.has_plan_mode,c.interrupted,
    c.user_modified,c.project_from_steps,c.generation_ms,c.active_duration_ms,c.active_generated_tokens,
    c.tool_wait_ms,c.nano_aiu,c.billing,c.failure,c.loc_added,c.loc_removed,c.tool_errors,c.effort,c.route,
    c.twin_of,c.cwd,c.helper_run,c.usage_record FROM calls c ${range ? 'INDEXED BY calls_turn' : ''} JOIN models m ON m.id=c.model_id
    LEFT JOIN models b ON b.id=c.savings_baseline_model_id WHERE c.session_id=? AND c.counted=1 ${callWindow} ORDER BY ${range ? 'c.turn_id,' : ''}c.id`)
  return {
    calls,
    bounds: range ? [range.start.getTime(), range.end.getTime()] : [],
    // Every request of a copied turn is counted by a kept session. The turn keeps its place in the slices.
    turns: db.prepare(`SELECT id,user_message,ts_text,ts,category,retries,has_edits,sub_category,git_branch,project_continuation,record,
      calls=0 AND EXISTS (SELECT 1 FROM calls c WHERE c.turn_id=turns.id) copied
      FROM turns WHERE session_id=? ORDER BY ordinal`),
    // Tool arrays are local to one call and kind. Follow the covering
    // calls_session index and the tool's step/position key in that order.
    tools: tuples<ToolRow>(
      db,
      `SELECT t.id,t.call_id,t.kind,t.step,t.position,t.tool,t.file_path,t.command,t.bash_command,t.cwd,
        t.at_ms,t.duration_ms,t.output_chars,t.exit_code,t.cause
      FROM calls c JOIN tool_calls t ON c.id=t.call_id WHERE c.session_id=? AND c.counted=1 ${toolWindow}
      ORDER BY c.ts,c.id,t.kind,t.step,t.position`,
    ),
    refs: db.prepare(`SELECT r.* FROM calls c JOIN tool_calls t ON t.call_id=c.id AND t.kind='seq'
      JOIN tool_call_refs r ON r.tool_call_id=t.id WHERE c.session_id=? AND c.counted=1 ${toolWindow}`),
    skills: db.prepare(
      `SELECT sk.* FROM calls c JOIN call_skills sk ON c.id=sk.call_id WHERE c.session_id=? AND c.counted=1 ${toolWindow}`,
    ),
    agents: db.prepare(`SELECT a.*,c.turn_id FROM calls c JOIN call_subagents a ON c.id=a.call_id
      WHERE c.session_id=? AND c.counted=1 ${toolWindow} ORDER BY c.id,a.position`),
    prs: db.prepare(`SELECT turn_id,url FROM pr_links WHERE session_id=? AND turn_id IS NOT NULL
      AND how NOT IN ('working-directory','launcher-prompt','cross-tool') ORDER BY id`),
    transcript: tuples<[string, string | null]>(
      db,
      `SELECT spawn_key,url FROM report_prs WHERE project_position=? AND position=?
      ORDER BY spawn_key,ordinal`,
    ),
    links: db.prepare('SELECT * FROM agent_spawn_links WHERE parent_session_id=?'),
    mcp: tuples<[string]>(db, 'SELECT server FROM session_mcp_servers WHERE session_id=? ORDER BY server'),
  }
}

/** One stored session, whatever projects it belongs to. */
export function turnReader(db: DatabaseSync, provider = 'claude'): (session: number, native: string) => ClassifiedTurn[] {
  const st = statements(db)
  return (session, native) => loadSession(st, { session_id: session, native_id: native, provider }).turns
}

function loadSession(st: ReturnType<typeof statements>, s: Pick<Slice, 'session_id' | 'native_id' | 'provider'>) {
  const id = s.session_id
  const toolArgs = [id, ...st.bounds]
  const callArgs = st.bounds.length ? [id, ...toolArgs, id] : [id]
  const turns = new Map<number, ClassifiedTurn>()
  const copied = new Set<ClassifiedTurn>()
  /** The log of each turn, and the logs that name a branch. */
  const records: number[] = []
  const branched = new Set<number>()
  for (const t of each(st.turns, id)) {
    turns.set(Number(t.id), {
      sessionId: s.native_id,
      userMessage: String(t.user_message ?? ''),
      assistantCalls: [],
      timestamp: t.ts_text === null ? new Date(Number(t.ts)).toISOString() : String(t.ts_text),
      category: t.category as ClassifiedTurn['category'],
      retries: Number(t.retries),
      hasEdits: !!t.has_edits,
      ...(t.sub_category && { subCategory: String(t.sub_category) }),
      ...(t.git_branch && { gitBranch: String(t.git_branch) }),
      ...(t.project_continuation && { projectContinuation: true }),
    })
    records.push(Number(t.record))
    if (t.copied) copied.add(turns.get(Number(t.id))!)
    else if (t.git_branch) branched.add(Number(t.record))
  }
  const calls = new Map<number, ParsedApiCall>()
  for (const row of st.calls(...callArgs)) {
    const [callId, , turnId] = row
    const call = callFromRow(s.provider, row)
    turns.get(turnId)!.assistantCalls.push(call)
    calls.set(callId, call)
  }
  const sequence = new Map<number, ToolCall>()
  for (const row of st.tools(...toolArgs)) {
    const [toolId, callId, kind, stepIndex, position, name, file, command, bash, cwd, at, ms, chars, exitCode, cause] = row
    const c = calls.get(callId)!
    if (kind === 'bash') c.bashCommands.push(String(bash))
    else if (kind === 'name') {
      c.tools.push(name)
      if (name.startsWith('mcp__')) c.mcpTools.push(name)
      if (at === null && ms === null && chars === null && exitCode === null && cause === null) continue
      const step: ToolStep = {}
      if (at !== null) step.at = at
      if (ms !== null) step.ms = ms
      if (chars !== null) step.chars = chars
      if (exitCode !== null) step.exitCode = exitCode
      if (cause !== null) step.cause = cause
      ;(c.toolSteps ??= [])[position] = step
    } else {
      const item: ToolCall = { tool: name }
      if (file !== null) item.file = file
      if (command !== null) item.command = command
      if (cwd !== null) item.cwd = cwd
      const steps = (c.toolSequence ??= [])
      while (steps.length <= stepIndex) steps.push([])
      steps[stepIndex].push(item)
      sequence.set(toolId, item)
    }
  }
  for (const r of each(st.refs, ...toolArgs)) {
    const item = sequence.get(Number(r.tool_call_id))!
    const key = r.kind === 'commit' ? 'commits' : 'printed'
    ;(item[key] ??= []).push(String(r.value))
  }
  for (const r of each(st.skills, ...toolArgs)) calls.get(Number(r.call_id))!.skills.push(String(r.skill))
  for (const r of each(st.agents, ...toolArgs)) {
    calls.get(Number(r.call_id))!.subagentTypes.push(String(r.subagent_type))
    if (r.spawn_tool_use_id) (turns.get(Number(r.turn_id))!.spawnToolUseIds ??= []).push(String(r.spawn_tool_use_id))
  }
  for (const r of each(st.prs, id)) {
    ;(turns.get(Number(r.turn_id))!.prRefs ??= []).push(String(r.url))
  }
  return {
    turns: [...turns.values()],
    copied,
    records,
    branched,
    mcp: st.mcp(id).map(([name]) => name),
    links: st.links.all(id),
  }
}

function projectSlice(st: ReturnType<typeof statements>, s: Slice, data: ReturnType<typeof loadSession>) {
  const turns = data.turns.slice(s.first_ordinal, s.first_ordinal + s.turn_count).filter(turn => !data.copied.has(turn))
  const source = s.source_kind
    ? { kind: s.source_kind, id: s.source_key, path: s.source_path, label: s.source_label }
    : undefined
  const out = buildSessionSummary(s.native_id, s.name, turns, data.mcp.length ? data.mcp : undefined, source)
  if (s.title !== null) out.title = s.title
  if (s.working_directory) out.workingDirectory = s.working_directory
  if (s.agent_id) out.agentId = s.agent_id
  if (s.agent_type) out.agentType = s.agent_type
  if (s.agent_name) out.agentName = s.agent_name
  if (s.agent_started_at !== null) out.agentStartedAt = new Date(s.agent_started_at).toISOString()
  if (s.is_sidechain) out.isSidechain = true
  // parentSessionId is the Claude sidechain marker. Other tools report
  // parentage only through lineage and must retain their own provider.
  if (s.is_sidechain && s.parent_native_id) out.parentSessionId = s.parent_native_id
  if (s.retained_since !== null) out.retained = { since: toDateString(new Date(s.retained_since)) }
  if (s.lineage_role)
    out.lineage = {
      role: s.lineage_role,
      evidence: 'provider-recorded',
      ...(s.parent_native_id && { parentSessionId: s.parent_native_id }),
    }
  // The full-history correlation can link a session to a launcher outside
  // this range. Start with native evidence and correlate after date slicing.
  const transcript: string[] = []
  const sets: Record<string, string[]> = Object.create(null)
  for (const [spawn, url] of st.transcript(s.project_position, s.position)) {
    if (!spawn) transcript.push(String(url))
    else {
      const urls = (sets[spawn] ??= [])
      if (url !== null) urls.push(url)
    }
  }
  if (transcript.length) {
    out.prAttributionSource = 'transcript'
    out.prLinks = transcript
  }
  if (Object.keys(sets).length) out.spawnPrSets = sets
  // As the reader of the logs says it: of a whole log of Claude, whichever folder its turns are in, and of no other tool.
  if (s.provider === 'claude' && data.branched.has(data.records[s.first_ordinal]!)) out.everHadBranch = true
  if (s.account_key) out.identity = { hash: s.account_key, label: s.account_label, ...(s.plan && { plan: s.plan }) }
  if (s.is_primary !== null)
    out.projectSplit = {
      primaryProject: s.primary_project,
      primaryProjectPath: s.primary_path,
      primary: !!s.is_primary,
    }
  for (const link of data.links) {
    if (link.ambiguous) (out.ambiguousSpawnAgentIds ??= []).push(String(link.agent_id))
    else (out.agentSpawnLinks ??= Object.create(null))[String(link.agent_id)] = String(link.tool_use_id)
  }
  return out
}

/** Compatibility path for reports that consume classified turns. Keep the
 * matching turns and pre-range PR evidence for the existing slicer. */
export function readProjects(db: DatabaseSync, range?: DateRange, provider = 'all', includeAggregateOnly = false) {
  // Legacy session shards cover UTC months and keep one prior month for
  // parent PR anchors. Future parents must not create empty project rows.
  const anchorFloor = range
    ? Date.UTC(range.start.getUTCFullYear(), range.start.getUTCMonth() - 1, 1)
    : Number.MIN_SAFE_INTEGER
  const anchorCeiling = range
    ? Date.UTC(range.end.getUTCFullYear(), range.end.getUTCMonth() + 1, 1)
    : Number.MAX_SAFE_INTEGER
  // The range-specific naming rule applies only to Claude. Other tools
  // retain the labels already recorded in report_projects/report_slices.
  const claude = provider === 'all' || provider === 'claude'
    ? db.prepare("SELECT id FROM providers WHERE name='claude'").get()?.id
    : undefined
  if (claude !== undefined) {
    prepareNames(db, range ? dayKey(range.start) : 0, range ? dayKey(range.end) : 99991231, Number(claude))
  }
  // Discard irrelevant sessions before joining the per-project details.
  // CROSS JOIN pins eligible as the outer loop, so ORDER BY cannot turn a
  // narrow lookup into an ordered scan of every report slice. Recheck
  // spawn_anchor on the actual record when a session has multiple records.
  const slices = db
    .prepare(
      `WITH candidates AS MATERIALIZED (
      SELECT s.id, EXISTS (SELECT 1 FROM calls c WHERE c.session_id=s.id AND c.ts BETWEEN ? AND ? AND c.counted=1) in_range, s.first_ts, s.last_ts
      FROM sessions s ${provider === 'all' ? '' : 'WHERE s.provider_id IN (SELECT id FROM providers WHERE name IN (SELECT value FROM json_each(?)))'}
    ), eligible AS MATERIALIZED (
      SELECT id,in_range FROM candidates x WHERE in_range OR
      (last_ts>=? AND first_ts<? AND EXISTS (SELECT 1 FROM session_records a WHERE a.session_id=x.id AND a.spawn_anchor))
    )
    SELECT r.*,s.native_id,sr.title,s.working_directory,sr.agent_type,s.agent_name,s.agent_started_at,
      s.is_sidechain,sr.parent_native_id,CASE WHEN s.retained_since IS NULL OR ${KEPT_BY_WRITER} THEN NULL ELSE s.retained_since END retained_since,s.lineage_role,p.name provider,x.in_range,
      a.account_key,a.label account_label,a.plan,j.name project_name,j.path,sl.own,
      ${claude !== undefined ? 'rn.name' : 'NULL'} range_name,sr.own_name
    FROM eligible x CROSS JOIN sessions s ON s.id=x.id JOIN providers p ON p.id=s.provider_id
    CROSS JOIN report_slices r ON r.session_id=s.id JOIN report_projects j ON j.position=r.project_position
    LEFT JOIN accounts a ON a.id=r.account_id
    LEFT JOIN turns t ON t.session_id=s.id AND t.ordinal=r.first_ordinal
    LEFT JOIN session_records sr ON sr.session_id=s.id AND sr.record=t.record
    LEFT JOIN session_slices sl ON sl.session_id=s.id AND sl.record=t.record AND sl.project_id=t.project_id
    ${claude !== undefined ? 'LEFT JOIN rn ON rn.provider_id=p.id AND rn.project_id=t.project_id' : ''}
    WHERE x.in_range OR (sr.spawn_anchor AND sl.own)
    ORDER BY r.project_position,r.position`,
    )
    .all(
      range?.start.getTime() ?? Number.MIN_SAFE_INTEGER,
      range?.end.getTime() ?? Number.MAX_SAFE_INTEGER,
      ...(provider === 'all' ? [] : [JSON.stringify(readersOf(provider))]),
      anchorFloor,
      anchorCeiling,
    ) as (Slice & { range_name: string | null; own_name: string | null })[]
  const st = statements(db, range)
  const projects = new Map<number, ProjectSummary>()
  const shared = new Map<number, ReturnType<typeof loadSession>>()
  const seen = new Set<number>()
  const repeated = new Set<number>()
  for (const s of slices) {
    if (seen.has(s.session_id)) repeated.add(s.session_id)
    seen.add(s.session_id)
  }
  for (const s of slices) {
    const data = shared.get(s.session_id) ?? loadSession(st, s)
    if (repeated.has(s.session_id)) shared.set(s.session_id, data)
    if (s.provider === 'claude' && s.range_name) {
      s.project_name = s.range_name
      s.name = s.own ? (s.own_name ?? s.name) : s.range_name
    }
    const session = projectSlice(st, s, data)
    if (
      range &&
      s.in_range &&
      !session.turns.some(t =>
        t.assistantCalls.some(c => {
          const at = Date.parse(c.timestamp)
          return at >= +range.start && at <= +range.end
        }),
      )
    )
      continue
    let project = projects.get(s.project_position)
    if (!project) {
      project = summarizeProject(s.project_name, s.path, [])
      projects.set(s.project_position, project)
    }
    project.sessions.push(session)
  }
  const result = [...projects.values()].map(p => summarizeProject(p.project, p.projectPath, p.sessions))
  const filtered = range ? result.flatMap(project => filterProjectsByDateRange([project], range)) : result
  reconcileSlices(filtered)
  // Merge only after filtering. A provider with no rows in this period
  // must not supply another provider's folder label or change addition order.
  const selected = [...mergeProjectsByCrossProviderKey(filtered).values()]
  for (const project of selected) {
    project.totalProxiedCostUSD = isProxiedPath(project.projectPath) ? project.totalCostUSD : 0
  }
  selected.sort((a, b) => b.totalCostUSD - a.totalCostUSD)
  correlateCrossProviderPrSessions(selected)
  return includeAggregateOnly ? selected : excludeAggregateOnlyProjects(selected, provider)
}

// The parser chooses the primary project after date slicing. A session
// that only visits one folder during the window is no longer split.
export function reconcileSlices(projects: ProjectSummary[]) {
  const splits = new Map<string, { session: SessionSummary; path: string }[]>()
  for (const project of projects) {
    for (const session of project.sessions) {
      if (!session.projectSplit) {
        addTurnReferences([session])
        continue
      }
      const key = session.sessionId + '\0' + session.projectSplit.primaryProjectPath
      const group = splits.get(key) ?? []
      group.push({ session, path: project.projectPath })
      splits.set(key, group)
    }
  }
  for (const entries of splits.values()) {
    const best = mainPart(entries, e => e.session)
    for (const { session } of entries) {
      if (entries.length === 1) delete session.projectSplit
      else
        session.projectSplit = {
          primaryProject: best.session.project,
          primaryProjectPath: best.path,
          primary: session === best.session,
        }
    }
    addTurnReferences(entries.map(e => e.session))
  }
}

/** Of the parts of a session that worked in several folders, the one with the most cost, of equal ones the one it worked in first. */
export function mainPart<T>(parts: T[], sessionOf: (part: T) => SessionSummary): T {
  return parts.reduce((best, part) => {
    const [a, b] = [sessionOf(best), sessionOf(part)]
    return b.totalCostUSD > a.totalCostUSD || (b.totalCostUSD === a.totalCostUSD && b.firstTimestamp < a.firstTimestamp) ? part : best
  })
}

function addTurnReferences(sessions: SessionSummary[]) {
  const links = new Set(sessions.flatMap(s => s.prLinks ?? []))
  const transcript = links.size > 0
  for (const s of sessions) for (const t of s.turns) for (const url of t.prRefs ?? []) links.add(url)
  if (!links.size) return
  const sorted = [...links].sort()
  for (const s of sessions) {
    s.prLinks = sorted
    s.prAttributionSource = transcript ? 'transcript' : 'explicit-reference'
  }
}
