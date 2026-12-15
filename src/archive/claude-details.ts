import { hash } from 'node:crypto'
import { cleanUuid, shortHash } from '../claude-identity.js'
import type { DetailTable, Row } from './schema.js'

type Fields = Record<string, unknown>
type Values = Record<string, unknown>

export type LineDetail = {
  prompt?: Values
  interrupt?: true
  turnEnd?: Values
  permissionMode?: string
  owner?: string
  rateLimit?: string
  call?: Values
  names?: { hash: string; name: string }[]
  results?: { id: string; tool: Values; edit?: Values }[]
  facts?: { [T in DetailTable]?: Row[] }
  meta?: { key: string; value: string; event?: true }[]
}

const BUILTIN_COMMANDS = new Set(('clear compact model resume context cost usage config init review mcp plugin login logout exit status help memory '
  + 'agents hooks permissions rewind export doctor ide add-dir bashes todos output-style statusline plan fast effort loop schedule stats '
  + 'skills tasks btw copy feedback upgrade vim').split(' '))
const HUMAN = new Set(['human', 'typed', 'suggestion_accepted', 'queued', 'sdk', 'unmarked'])

const object = (value: unknown): value is Fields => !!value && typeof value === 'object' && !Array.isArray(value)
const num = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : undefined
const int = (value: unknown) => num(value) === undefined ? undefined : Math.round(value as number)
const flag = (value: unknown) => value === true ? 1 : value === false ? 0 : undefined
const word = (value: unknown) => typeof value === 'string' && /^[A-Za-z][\w.:-]{0,63}$/.test(value) ? value : undefined
const name = (value: unknown) => typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[\n\r\x00-\x1f]/.test(value) ? value : undefined
const defined = (fields: Values) => {
  const out: Values = {}
  for (const [key, value] of Object.entries(fields)) if (value !== undefined) out[key] = value
  return Object.keys(out).length ? out : undefined
}

export const nameHash = (value: string) => hash('sha256', value).slice(0, 12)

function text(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(block => object(block) && block.type === 'text' && typeof block.text === 'string' ? block.text : '').join('')
}

function images(content: unknown): number {
  if (!Array.isArray(content)) return 0
  return content.filter(block => object(block) && (block.type === 'image' || block.type === 'image_stub')).length
}

function bytes(content: unknown): number {
  if (typeof content === 'string') {
    const trimmed = /\[trimmed bytes=(\d+) /.exec(content)
    return trimmed ? Number(trimmed[1]) : Buffer.byteLength(content)
  }
  if (Array.isArray(content)) return content.reduce((sum: number, block) => sum + bytes(block), 0)
  if (!object(content)) return 0
  if (content.type === 'file_read_stub' || content.type === 'image_stub') return int(content.bytes) ?? 0
  return bytes(content.text ?? content.content ?? '')
}

function repository(url: unknown) {
  const match = typeof url === 'string' ? /^https?:\/\/([\w.-]+)\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/.exec(url) : null
  return match ? { host: match[1], repository: match[2] } : {}
}

export function identityOf(owner: Fields): string | undefined {
  const account = cleanUuid(owner.accountUuid)
  if (!account) return undefined
  const org = cleanUuid(owner.organizationUuid)
  return org ? shortHash(org).slice(0, 6) + shortHash(account).slice(0, 6) : shortHash(account)
}

function promptOrigin(entry: Fields, body: string) {
  if (entry.type === 'attachment') {
    const attachment = object(entry.attachment) ? entry.attachment : {}
    const kind = object(attachment.origin) ? word(attachment.origin.kind) : undefined
    const mode = word(attachment.commandMode)
    return kind ?? (attachment.humanTurn === true || mode === 'prompt' ? 'human' : mode ?? 'unmarked')
  }
  if (body.startsWith('[Request interrupted by user')) return 'interrupt'
  if (entry.isCompactSummary === true) return 'compact-summary'
  if (entry.isMeta === true) return 'meta'
  const kind = object(entry.origin) ? word(entry.origin.kind) : undefined
  if (kind) return kind
  if (typeof entry.turnOrigin === 'string') return /^[a-z_-]{1,32}$/.test(entry.turnOrigin) ? entry.turnOrigin : 'other'
  const source = word(entry.promptSource)
  if (source) return source
  if (body.startsWith('<task-notification')) return 'task-notification'
  if (body.startsWith('<local-command-')) return 'local-command'
  return 'unmarked'
}

function prompt(entry: Fields): Values {
  const message = object(entry.message) ? entry.message : {}
  const attachment = object(entry.attachment) ? entry.attachment : undefined
  const content = attachment ? attachment.prompt : message.content
  const body = text(content)
  const origin = promptOrigin(entry, body)
  const command = /<command-name>\/?([\w:.-]+)<\/command-name>/.exec(body)?.[1]
  const pasted = Array.isArray(entry.imagePasteIds) ? entry.imagePasteIds.length : 0
  return defined({
    origin, human: +HUMAN.has(origin), queued: +!!attachment,
    prompt_chars: body.length, images: images(content) || pasted,
    permission_mode: word(entry.permissionMode),
    slash_command: command ? BUILTIN_COMMANDS.has(command) ? command : 'custom' : undefined,
  })!
}

function rateLimitWindow(entry: Fields) {
  const params = object(entry.apiErrorParams) ? entry.apiErrorParams.rate_limit_info : undefined
  const info = [entry.quotaLimits, params, entry.rate_limit_info].find(object)
  return info ? word(info.rateLimitType) : undefined
}

function toolResult(entry: Fields, block: Fields, single: boolean) {
  const tool: Values = { outcome: block.is_error === true ? 'error' : 'ok', result_bytes: bytes(block.content) }
  const out: NonNullable<LineDetail['results']>[number] = { id: String(block.tool_use_id), tool }
  const decision = object(entry.permissionDecision) ? entry.permissionDecision : {}
  Object.assign(tool, defined({
    permission_decision: word(decision.decision), permission_source: word(decision.source),
    permission_reason_type: word(decision.reasonType), denial_kind: word(entry.toolDenialKind),
  }))
  const result = single && object(entry.toolUseResult) ? entry.toolUseResult : undefined
  if (!result) return { out }
  const seconds = num(result.durationSeconds)
  Object.assign(tool, defined({
    duration_ms: int(result.durationMs) ?? (seconds === undefined ? undefined : Math.round(seconds * 1000)) ?? int(result.totalDurationMs),
    interrupted: flag(result.interrupted), timed_out_ms: int(result.timedOutAfterMs), agent_model: name(result.resolvedModel),
  }))
  if (Array.isArray(result.structuredPatch)) {
    let added = 0
    let removed = 0
    for (const hunk of result.structuredPatch) {
      for (const line of object(hunk) && Array.isArray(hunk.lines) ? hunk.lines : []) {
        if (typeof line !== 'string') continue
        if (line.startsWith('+')) added++
        else if (line.startsWith('-')) removed++
      }
    }
    out.edit = { lines_added: added, lines_removed: removed }
  }
  const facts: LineDetail['facts'] = {}
  const names: { hash: string; name: string }[] = []
  const branch = (value: unknown) => {
    const branchName = name(value)
    if (!branchName) return undefined
    const branchHash = nameHash(branchName)
    names.push({ hash: branchHash, name: branchName })
    return branchHash
  }
  const git = object(result.gitOperation) ? result.gitOperation : undefined
  if (git) {
    const rows: Row[] = []
    if (object(git.pr)) rows.push({ event_id: null, kind: 'pr', action: word(git.pr.action), pr_number: int(git.pr.number), ...repository(git.pr.url) })
    if (object(git.commit)) rows.push({ event_id: null, kind: 'commit', action: word(git.commit.kind), branch: branch(git.commit.branch) })
    if (object(git.push)) rows.push({ event_id: null, kind: 'push', branch: branch(git.push.branch) })
    if (object(git.branch)) rows.push({ event_id: null, kind: 'branch', action: word(git.branch.action) })
    facts.git_ops = rows.map((row, i) => ({ ...row, event_id: `${out.id}:git:${i}` }))
  }
  const diff = object(result.bashEditDiff) ? result.bashEditDiff : undefined
  if (diff && Array.isArray(diff.files)) {
    facts.bash_edits = diff.files.filter(object).map((file, i) => {
      const hunks = Array.isArray(file.hunks) ? file.hunks.filter(object) : []
      return {
        event_id: `${out.id}:bash-edit:${i}`, tool_use_id: out.id, path: typeof file.filePath === 'string' ? file.filePath : null,
        hunks: hunks.length, old_lines: hunks.reduce((sum, hunk) => sum + (int(hunk.oldLines) ?? 0), 0),
        new_lines: hunks.reduce((sum, hunk) => sum + (int(hunk.newLines) ?? 0), 0),
        created: flag(file.created) ?? 0, deleted: flag(file.deleted) ?? 0,
      }
    })
  }
  if (Array.isArray(result.failed_mcp_servers)) {
    facts.mcp_failures = result.failed_mcp_servers.filter(object).map((server, i) => ({
      event_id: `${out.id}:mcp:${i}`, server: name(server.name), error_code: word(server.errorCode),
    }))
  }
  return { out, facts, names }
}

function push<T extends DetailTable>(detail: LineDetail, table: T, rows: Row[] | undefined) {
  if (!rows?.length) return
  detail.facts ??= {}
  ;((detail.facts as Record<string, Row[]>)[table] ??= []).push(...rows)
}

export function lineDetail(entry: Fields, isPrompt: boolean): LineDetail | undefined {
  const detail: LineDetail = {}
  const uuid = typeof entry.uuid === 'string' ? entry.uuid : null
  const message = object(entry.message) ? entry.message : {}
  const attachment = entry.type === 'attachment' && object(entry.attachment) ? entry.attachment : undefined
  const body = text(message.content)

  if (isPrompt) detail.prompt = prompt(entry)
  if (typeof entry.interruptedMessageId === 'string' || entry.type === 'user' && body.startsWith('[Request interrupted by user')) detail.interrupt = true
  if (entry.type === 'permission-mode') detail.permissionMode = word(entry.permissionMode)
  if (entry.type === 'session-owner') detail.owner = identityOf(entry)
  const window = rateLimitWindow(entry)
  if (window && /^(?:five_hour|seven_day)/.test(window)) detail.rateLimit = window
  if (typeof entry.version === 'string' && /^\d[\w.-]{0,31}$/.test(entry.version)) (detail.meta ??= []).push({ key: 'version', value: entry.version })

  if (entry.type === 'assistant' && object(message.usage)) {
    const usage = message.usage
    const creation = object(usage.cache_creation) ? usage.cache_creation : {}
    const details = object(usage.output_tokens_details) ? usage.output_tokens_details : {}
    const server = object(usage.server_tool_use) ? usage.server_tool_use : {}
    const diagnostics = object(message.diagnostics) && object(message.diagnostics.cache_miss_reason) ? message.diagnostics.cache_miss_reason : {}
    const branch = name(entry.gitBranch)
    if (branch) detail.names = [{ hash: nameHash(branch), name: branch }]
    detail.call = defined({
      effort: word(entry.effort), thinking_ms: int(entry.thinkingDurationMs), thinking_tokens: int(details.thinking_tokens),
      stop_reason: word(message.stop_reason), cache_miss_reason: word(diagnostics.type), cache_missed_tokens: int(diagnostics.cache_missed_input_tokens),
      cache_write_1h: int(creation.ephemeral_1h_input_tokens), cache_write_5m: int(creation.ephemeral_5m_input_tokens),
      requested_model: name(entry.requestedModel), attribution_skill: name(entry.attributionSkill),
      attribution_mcp_server: name(entry.attributionMcpServer), attribution_agent: name(entry.attributionAgent),
      attribution_plugin: name(entry.attributionPlugin), git_branch: branch && nameHash(branch), tool_input_ms: int(entry.toolInputStreamMs),
      speed: word(usage.speed), inference_geo: word(usage.inference_geo), web_search_requests: int(server.web_search_requests),
      web_fetch_requests: int(server.web_fetch_requests), thinking_display: word(entry.thinkingDisplay),
    })
  }
  if (entry.type === 'assistant' && (entry.isApiErrorMessage === true || entry.error !== undefined || entry.apiErrorStatus !== undefined)
    || entry.type === 'rate_limit_event') {
    const params = object(entry.apiErrorParams) ? entry.apiErrorParams.rate_limit_info : undefined
    const info = [entry.quotaLimits, params, entry.rate_limit_info].find(object) ?? {}
    push(detail, 'api_errors', [{
      event_id: uuid, error: word(entry.error) ?? (entry.type === 'rate_limit_event' ? 'rate_limit_event' : undefined),
      api_error: word(entry.apiError), status: int(entry.apiErrorStatus), api_error_type: word(entry.apiErrorType),
      rate_limit_type: word(info.rateLimitType), resets_at: int(info.resetsAt), overage_status: word(info.overageStatus),
    }])
  }

  if (entry.type === 'user' && Array.isArray(message.content)) {
    const blocks = message.content.filter(block => object(block) && block.type === 'tool_result' && typeof block.tool_use_id === 'string') as Fields[]
    for (const block of blocks) {
      const { out, facts, names } = toolResult(entry, block, blocks.length === 1)
      ;(detail.results ??= []).push(out)
      for (const [table, rows] of Object.entries(facts ?? {}) as [DetailTable, Row[]][]) push(detail, table, rows)
      if (names?.length) (detail.names ??= []).push(...names)
    }
  }

  if (entry.type === 'system') {
    if (entry.subtype === 'turn_duration') detail.turnEnd = defined({ duration_ms: int(entry.durationMs), message_count: int(entry.messageCount) })
    const metadata = object(entry.compactMetadata) ? entry.compactMetadata : undefined
    if (entry.subtype === 'compact_boundary' && metadata) {
      push(detail, 'compactions', [{
        event_id: uuid, trigger: word(metadata.trigger), pre_tokens: int(metadata.preTokens), post_tokens: int(metadata.postTokens),
        duration_ms: int(metadata.durationMs), cumulative_dropped: int(metadata.cumulativeDroppedTokens),
      }])
    }
    if (entry.subtype === 'stop_hook_summary' && Array.isArray(entry.hookInfos)) {
      push(detail, 'hook_runs', entry.hookInfos.filter(object).map((info, i) => ({
        event_id: uuid && `${uuid}:${i}`, event: 'Stop', duration_ms: int(info.durationMs), prevented_continuation: flag(entry.preventedContinuation),
      })))
    }
    if (entry.subtype === 'scheduled_task_fire') (detail.meta ??= []).push({ key: 'scheduled-fire', value: word(entry.taskKind) ?? 'fire', event: true })
    if (entry.subtype === 'agents_killed') (detail.meta ??= []).push({ key: 'agents-killed', value: '1', event: true })
    if (entry.subtype === 'model_refusal_no_fallback') (detail.meta ??= []).push({ key: 'model-refusal', value: word(entry.apiRefusalCategory) ?? '1', event: true })
  }
  if (entry.type === 'continued-in') (detail.meta ??= []).push({ key: 'continued-in', value: '1', event: true })
  if (entry.type === 'isolation-latch') (detail.meta ??= []).push({ key: 'isolation', value: word(entry.side) ?? '1', event: true })
  if (entry.type === 'pr-link') {
    const repo = typeof entry.prRepository === 'string' && /^[\w.-]+\/[\w.-]+$/.test(entry.prRepository) ? entry.prRepository : undefined
    const number = int(entry.prNumber)
    const host = repository(entry.prUrl).host
    if (repo && number !== undefined) push(detail, 'git_ops', [{ event_id: `pr-link:${host ?? ''}/${repo}#${number}`, kind: 'pr-link', host, repository: repo, pr_number: number }])
  }
  if (entry.type === 'cost-state' && object(entry.modelUsage)) {
    const totals = {
      total_cost: num(entry.totalCostUSD), api_ms: int(entry.totalAPIDuration), api_ms_without_retries: int(entry.totalAPIDurationWithoutRetries),
      tool_ms: int(entry.totalToolDuration), duration_ms: int(entry.totalDuration), lines_added: int(entry.totalLinesAdded),
      lines_removed: int(entry.totalLinesRemoved), unknown_model_cost: flag(entry.hasUnknownModelCost),
    }
    push(detail, 'cost_snapshots', Object.entries(entry.modelUsage).filter(([, usage]) => object(usage)).map(([model, usage]) => {
      const u = usage as Fields
      return {
        event_id: null, ...totals, model: name(model), model_cost: num(u.costUSD), input_tokens: int(u.inputTokens), output_tokens: int(u.outputTokens),
        cache_read_tokens: int(u.cacheReadInputTokens), cache_write_tokens: int(u.cacheCreationInputTokens),
        thinking_tokens: int(u.thinkingTokens), web_search_requests: int(u.webSearchRequests),
      }
    }))
  }

  if (attachment) {
    const type = attachment.type
    if (type === 'queued_command' && object(attachment.usage)) {
      const origin = object(attachment.origin) ? attachment.origin : {}
      push(detail, 'subagent_runs', [{
        event_id: typeof attachment.source_uuid === 'string' ? attachment.source_uuid : uuid,
        command_mode: word(attachment.commandMode), origin: word(origin.kind), duration_ms: int(attachment.usage.durationMs),
        tool_uses: int(attachment.usage.toolUses), total_tokens: int(attachment.usage.totalTokens),
      }])
    }
    if (type === 'hook_success' || type === 'hook_blocking_error') {
      push(detail, 'hook_runs', [{
        event_id: uuid, event: word(attachment.hookEvent), hook: name(attachment.hookName), duration_ms: int(attachment.durationMs),
        exit_code: int(attachment.exitCode), blocking: +(type === 'hook_blocking_error'),
      }])
    }
    if (type === 'deferred_tools_delta' && Array.isArray(attachment.failedMcpServers)) {
      push(detail, 'mcp_failures', attachment.failedMcpServers.filter(object).map((server, i) => ({
        event_id: uuid && `${uuid}:${i}`, server: name(server.name), error_code: word(server.errorCode),
      })))
    }
    if (type === 'model' && object(attachment.identity) && name(attachment.identity.modelId)) {
      (detail.meta ??= []).push({ key: 'model', value: name(attachment.identity.modelId)! })
    }
    if (type === 'environment' && object(attachment.snapshot)) {
      const snapshot = attachment.snapshot
      for (const [key, value] of [['worktree', flag(snapshot.isWorktree)], ['git-repo', flag(snapshot.isGitRepo)], ['platform', word(snapshot.platform)]] as const) {
        if (value !== undefined) (detail.meta ??= []).push({ key, value: String(value) })
      }
    }
  }
  return Object.keys(detail).length ? detail : undefined
}

export function toolDetail(name: string | null, input: Fields | undefined): Values {
  const value = (key: string) => input?.[key]
  return defined({
    background: name === 'Bash' ? +(value('run_in_background') === true || value('run_in_background') === 'true') : undefined,
    timeout_ms: int(value('timeout')),
    agent_type: name === 'Agent' || name === 'Task' ? word(value('subagent_type')) : undefined,
    mcp_server: name?.startsWith('mcp__') ? name.split('__')[1] || undefined : undefined,
    skill: name === 'Skill' ? word(value('skill')) : undefined,
  }) ?? {}
}
