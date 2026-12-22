import { mkdtemp, rm } from 'fs/promises'
import { mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { isSqliteAvailable } from '../../src/sqlite.js'
import { createKiloCodeProvider } from '../../src/providers/kilo-code.js'
import { createOpenCodeProvider } from '../../src/providers/opencode.js'
import { buildAssistantCall, type PartData } from '../../src/providers/session-message.js'
import type { ParsedProviderCall } from '../../src/providers/types.js'

const T0 = 1_790_000_000_000
const TOKENS = { input: 1000, output: 200, reasoning: 0, cache: { read: 0, write: 0 } }

function toolsOf(providerName: string, parts: PartData[]): string[] {
  return buildAssistantCall({
    providerName, dedupKey: 'k', sessionId: 's', data: { role: 'assistant', modelID: 'claude-sonnet-4-6', tokens: TOKENS },
    parts, timeCreatedMs: T0, userMessage: '',
  })!.tools
}

type Tool = 'opencode 1.x' | 'opencode 2.x' | 'kilo-code'
const partOf = (tool: Tool, part: PartData): PartData => (tool === 'opencode 2.x' ? { ...part, opencode2: true } : part)
const direct = (tool: Tool, ...names: string[]) =>
  toolsOf(tool.split(' ')[0]!, names.map((name) => partOf(tool, { type: 'tool', tool: name })))
const script = (tool: Tool, ...paths: unknown[]) =>
  toolsOf(tool.split(' ')[0]!, [partOf(tool, { type: 'tool', tool: 'execute', state: { metadata: { toolCalls: paths.map((path) => ({ tool: path, status: 'completed' })) } } })])

describe('OpenCode and KiloCode built-in tools', () => {
  it.each(['opencode 1.x', 'opencode 2.x', 'kilo-code'] as const)('%s: a built-in with an underscore is not an MCP tool', (tool) => {
    const names = [
      'plan_enter', 'plan_exit', 'task_status', 'repo_clone', 'repo_overview', 'generate_image',
      'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource',
      'web_search_preview', 'web_extractor', 'x_search', 'file_search', 'code_interpreter', 'code_execution',
      'computer_use', 'image_generation', 'video_read', 'reasoning_deadline', 'current_time_reminder',
    ]
    expect(direct(tool, ...names)).toEqual(names)
    expect(direct(tool, 'apply_patch', 'web_search', 'web_fetch')).toEqual(['Patch', 'WebSearch', 'WebFetch'])
  })

  it('opencode 2.x: its namespaced tools called directly are not MCP tools', () => {
    const names = [
      'opencode_session_search', 'opencode_list_mcp_resources', 'opencode_added_in_a_later_release',
      'automation_create', 'automation_update', 'automation_list', 'automation_pause', 'automation_resume', 'automation_delete',
      'machine_list', 'machine_copy', 'machine_move', 'machine_forward', 'machine_unforward',
      'console_watch_watch', 'console_watch_unwatch', 'console_watch_watches', 'console_watch_events',
      'browser_tabs_open', 'browser_fill_form', 'browser_click', 'browser_lighthouse',
      'generate_video', 'experimental_image_generate', 'experimental_video_generate', 'request_secret', 'structured_output',
    ]
    expect(direct('opencode 2.x', ...names)).toEqual(names)
  })

  it('kilo-code: its own tools are not MCP tools', () => {
    const names = [
      'agent_manager', 'agent_manager_models', 'background_process', 'board_post', 'board_read', 'browser_open', 'cancel_wakeup',
      'codebase_search', 'cron_create', 'cron_delete', 'cron_list', 'get_context_info', 'goal_report', 'interactive_terminal',
      'kilo_local_recall', 'kilo_memory_recall', 'kilo_memory_save', 'link_pr', 'notebook_edit', 'notebook_execute',
      'notebook_read', 'notify_user', 'open_plan', 'schedule_wakeup', 'semantic_search', 'send_file',
    ]
    expect(direct('kilo-code', ...names)).toEqual(names)
  })

  it('keeps a server that shares a name with a built-in of another tool or version', () => {
    const others = ['browser_click', 'machine_copy', 'automation_list', 'opencode_docs']
    const servers = ['mcp__browser__click', 'mcp__machine__copy', 'mcp__automation__list', 'mcp__opencode__docs']
    expect(direct('opencode 1.x', ...others)).toEqual(servers)
    expect(direct('kilo-code', ...others)).toEqual(servers)
    expect(direct('opencode 2.x', 'machine_restart', 'browser_navigate_page', 'agent_start', 'cron_list', 'generate_report', 'apply_changes')).toEqual([
      'mcp__machine__restart', 'mcp__browser__navigate_page', 'mcp__agent__start', 'mcp__cron__list', 'mcp__generate__report', 'mcp__apply__changes',
    ])
  })
})

describe('MCP calls inside code mode', () => {
  it('counts each call for its server, whatever its outcome, and keeps the execute call', () => {
    expect(toolsOf('opencode', [
      { type: 'tool', tool: 'rovo_getJiraIssue' },
      {
        type: 'tool', tool: 'execute',
        state: { metadata: { toolCalls: [
          { tool: 'rovo.getJiraIssue', status: 'completed', input: { key: 'A-1' } },
          { tool: 'rovo.getJiraIssue', status: 'error' },
          { tool: 'my_server.do_thing', status: 'interrupted' },
          { tool: 'rfs-cost.swarm_record_session', status: 'running' },
        ] } },
      },
    ])).toEqual([
      'mcp__rovo__getJiraIssue', 'execute', 'mcp__rovo__getJiraIssue', 'mcp__rovo__getJiraIssue',
      'mcp__my_server__do_thing', 'mcp__rfs-cost__swarm_record_session',
    ])
  })

  it('leaves out built-ins, the tool search and names without a server', () => {
    expect(script('opencode 2.x',
      'read', 'edit', 'shell', 'fetch', 'agent', 'agent.start', 'generate_image', 'opencode.models', 'opencode.session.search',
      'machine.copy', 'console_watch.watch', 'browser.click', 'browser.tabs.open', '$codemode.search', 'my_plugin.group.tool', 'math_add',
    )).toEqual(['execute'])
    expect(script('opencode 1.x', '$codemode.search', 'math_add')).toEqual(['execute'])
    expect(script('kilo-code', '$codemode.search', 'semantic_search')).toEqual(['execute'])
  })

  it('keeps a server whose path only looks like a built-in once joined', () => {
    expect(script('opencode 2.x', 'web.search', 'file.search', 'machine.restart', 'constructor.name')).toEqual([
      'execute', 'mcp__web__search', 'mcp__file__search', 'mcp__machine__restart', 'mcp__constructor__name',
    ])
    for (const tool of ['opencode 1.x', 'kilo-code'] as const) {
      expect(script(tool, 'cron.list', 'machine.copy', 'opencode.docs')).toEqual(['execute', 'mcp__cron__list', 'mcp__machine__copy', 'mcp__opencode__docs'])
    }
  })

  it('ignores a list it cannot read, and a list on any other tool', () => {
    expect(script('opencode 2.x', undefined, 7, '', '.', 'rovo.', '.get')).toEqual(['execute'])
    for (const metadata of [null, {}, { toolCalls: null }, { toolCalls: 'rovo.get' }, { toolCalls: [null, 'rovo.get'] }]) {
      expect(toolsOf('opencode', [{ type: 'tool', tool: 'execute', state: { metadata } } as PartData])).toEqual(['execute'])
    }
    expect(toolsOf('opencode', [{ type: 'tool', tool: 'read', state: { metadata: { toolCalls: [{ tool: 'rovo.get' }] } } }])).toEqual(['Read'])
  })
})

const TOOL_CALLS = [
  { tool: 'rovo.getJiraIssue', status: 'completed', input: { key: 'A-1' } },
  { tool: 'my_server.do_thing', status: 'error' },
  { tool: 'machine.list', status: 'completed' },
]
// `machine` is a built-in namespace in 2.x and can only be a server elsewhere.
const EXPECTED = ['mcp__github__get_file_contents', 'Patch', 'mcp__machine__copy', 'execute', 'mcp__rovo__getJiraIssue', 'mcp__my_server__do_thing', 'mcp__machine__list']
const EXPECTED_2 = ['mcp__github__get_file_contents', 'Patch', 'machine_copy', 'execute', 'mcp__rovo__getJiraIssue', 'mcp__my_server__do_thing']
const state = (metadata?: object) => ({ status: 'completed', input: { code: 'x' }, ...(metadata ? { metadata } : {}) })
const STORED = [['github_get_file_contents', state()], ['apply_patch', state()], ['machine_copy', state()], ['execute', state({ toolCalls: TOOL_CALLS })]] as const
const MESSAGE = { cost: 0.01, tokens: TOKENS }

describe.skipIf(!isSqliteAvailable())('code mode in each storage format', () => {
  let root: string
  let xdg: string | undefined

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'opencode-tools-'))
    xdg = process.env['XDG_DATA_HOME']
    process.env['XDG_DATA_HOME'] = root
  })
  afterEach(async () => {
    if (xdg === undefined) delete process.env['XDG_DATA_HOME']
    else process.env['XDG_DATA_HOME'] = xdg
    await rm(root, { recursive: true, force: true })
  })

  function openDb(path: string, schema: string, fill: (insert: (table: string, row: Record<string, unknown>) => void) => void): void {
    mkdirSync(join(path, '..'), { recursive: true })
    const { DatabaseSync } = require('node:sqlite')
    const db = new DatabaseSync(path)
    db.exec(schema)
    fill((table, row) => {
      const values = Object.values(row).map((v) => (typeof v === 'object' ? JSON.stringify(v) : v))
      db.prepare(`INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${values.map(() => '?').join(', ')})`).run(...values)
    })
    db.close()
  }

  function writeV1(path: string): void {
    openDb(path, `
      CREATE TABLE session (id TEXT, parent_id TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE part (id TEXT, message_id TEXT, session_id TEXT, data TEXT);
    `, (insert) => {
      insert('session', { id: 's1', directory: '/home/user/app', title: 'app', time_created: T0, time_updated: T0 })
      insert('message', { id: 'm1', session_id: 's1', time_created: T0, data: { role: 'assistant', modelID: 'claude-sonnet-4-6', ...MESSAGE } })
      STORED.forEach(([tool, state], i) => insert('part', { id: `p${i}`, message_id: 'm1', session_id: 's1', data: { type: 'tool', tool, state } }))
    })
  }

  function writeV2(path: string, where: 'inline' | 'session_part' | 'both'): void {
    const parts = STORED.map(([name, state]) => ({ type: 'tool', name, state }))
    openDb(path, `
      CREATE TABLE session_v2 (id TEXT, parent_id TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT);
      CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INTEGER, data TEXT);
    `, (insert) => {
      insert('session_v2', { id: 's1', directory: '/home/user/app', title: 'app', time_created: T0, time_updated: T0 })
      // Beside `session_part`, the inline copy is an older one with only the first call.
      const content = where === 'session_part' ? [] : where === 'inline' ? parts
        : parts.map((p) => (p.name === 'execute' ? { ...p, state: state({ toolCalls: [{ ...TOOL_CALLS[0], status: 'running' }] }) } : p))
      insert('session_message', { id: 'm1', session_id: 's1', type: 'assistant', seq: 1, time_created: T0, data: { model: { id: 'claude-sonnet-4-6', providerID: 'anthropic' }, content, ...MESSAGE } })
      if (where !== 'inline') parts.forEach((data, ordinal) => insert('session_part', { message_id: 'm1', session_id: 's1', ordinal, data }))
    })
  }

  function writeFiles(dir: string): void {
    const write = (path: string, value: object) => {
      mkdirSync(join(dir, 'storage', path, '..'), { recursive: true })
      writeFileSync(join(dir, 'storage', path), JSON.stringify(value))
    }
    write('session/global/s1.json', { id: 's1', directory: '/home/user/app', time: { created: T0 } })
    write('message/s1/m1.json', { id: 'm1', role: 'assistant', modelID: 'claude-sonnet-4-6', time: { created: T0 }, ...MESSAGE })
    STORED.forEach(([tool, state], i) => write(`part/m1/p${i}.json`, { type: 'tool', tool, state }))
  }

  const db = (name: string) => join(root, name, `${name}.db`)
  it.each([
    ['opencode 1.x database', 'opencode', () => writeV1(db('opencode')), EXPECTED],
    ['opencode 2.x inline content', 'opencode', () => writeV2(db('opencode'), 'inline'), EXPECTED_2],
    ['opencode 2.4+ session_part', 'opencode', () => writeV2(db('opencode'), 'session_part'), EXPECTED_2],
    ['opencode 2.x part held in both places', 'opencode', () => writeV2(db('opencode'), 'both'), EXPECTED_2],
    ['opencode file store', 'opencode', () => writeFiles(join(root, 'opencode')), EXPECTED],
    ['kilo-code database', 'kilo-code', () => writeV1(db('kilo')), EXPECTED],
  ] as const)('%s', async (_label, providerName, write, tools) => {
    write()
    const provider = providerName === 'opencode' ? createOpenCodeProvider() : createKiloCodeProvider(join(root, 'no-tasks'))
    const calls: ParsedProviderCall[] = []
    for (const source of await provider.discoverSessions()) {
      for await (const call of provider.createSessionParser(source, new Set()).parse()) calls.push(call)
    }
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ provider: providerName, tools, inputTokens: 1000, outputTokens: 200, bashCommands: [], skills: [], subagentTypes: [] })
  })
})
