// MCP calls are stored as `<server>_<tool>`, the shape of a built-in tool with
// an underscore in its name, so those built-ins have to be listed. Names are
// the ones the OpenCode and KiloCode sources register.

const SHARED = new Set([
  'plan_enter', 'plan_exit', 'task_status', 'repo_clone', 'repo_overview', 'generate_image',
  'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource',
  // Run by the model's provider and stored under the provider's name.
  'web_search_preview', 'web_extractor', 'x_search', 'file_search', 'code_interpreter', 'code_execution',
  'computer_use', 'image_generation', 'video_read', 'reasoning_deadline', 'current_time_reminder',
])

// OpenCode 2.x only: `<namespace>.<tool>` in code mode, `<namespace>_<tool>` as a direct call.
const OPENCODE_2_NAMESPACED = Object.entries({
  automation: ['create', 'update', 'list', 'pause', 'resume', 'delete'],
  machine: ['list', 'copy', 'move', 'forward', 'unforward'],
  console_watch: ['watch', 'unwatch', 'watches', 'events'],
  browser: [
    'tabs_list', 'tabs_open', 'tabs_focus', 'tabs_close', 'navigate', 'back', 'forward', 'reload', 'stop', 'preview',
    'frames', 'snapshot', 'find', 'evaluate', 'click', 'hover', 'drag', 'fill', 'fill_form', 'select', 'check', 'press',
    'scroll', 'wait', 'screenshot', 'dialog', 'files_upload', 'files_drop', 'files_list', 'files_get', 'console',
    'network_list', 'network_get', 'trace_start', 'trace_stop', 'trace_analyze', 'cpu_start', 'cpu_stop', 'cpu_analyze',
    'heap_snapshot', 'heap_summary', 'heap_query', 'heap_object', 'heap_compare', 'lighthouse',
  ],
}).flatMap(([namespace, tools]) => tools.map((tool) => `${namespace}.${tool}`))
const OPENCODE_2_PATHS = new Set(['agent.start', ...OPENCODE_2_NAMESPACED])
const OPENCODE_2_TOOLS = new Set([
  'generate_video', 'experimental_image_generate', 'experimental_video_generate', 'request_secret', 'structured_output',
  ...OPENCODE_2_NAMESPACED.map((path) => path.replace('.', '_')),
])

const KILO_CODE = new Set([
  'agent_manager', 'agent_manager_models', 'background_process', 'board_post', 'board_read', 'browser_open',
  'cancel_wakeup', 'codebase_search', 'cron_create', 'cron_delete', 'cron_list', 'get_context_info', 'goal_report',
  'interactive_terminal', 'kilo_local_recall', 'kilo_memory_recall', 'kilo_memory_save', 'link_pr', 'notebook_edit',
  'notebook_execute', 'notebook_read', 'notify_user', 'open_plan', 'schedule_wakeup', 'semantic_search', 'send_file',
])

// OpenCode 2.x adds to its own namespace in most releases, so all of it is built in.
export function isBuiltInTool(providerName: string, name: string, opencode2 = false): boolean {
  return SHARED.has(name)
    || (providerName === 'kilo-code' && KILO_CODE.has(name))
    || (opencode2 && (OPENCODE_2_TOOLS.has(name) || name.startsWith('opencode_')))
}

export function isOpenCode2Path(path: string): boolean {
  return OPENCODE_2_PATHS.has(path) || path.startsWith('opencode.')
}
