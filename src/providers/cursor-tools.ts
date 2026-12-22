import { extractBashCommands } from '../bash-utils.js'
import { ownValue } from '../models.js'
import { BASH_COMMAND_CAP, FILE_PATH_CAP, type ToolCall } from '../types.js'

// The tools the app offers its models, by the name a model calls, under the name
// CodeBurn uses for the same tool elsewhere. Every other name is kept as it is.
const SHARED_NAMES: Record<string, string> = {
  Shell: 'Bash',
  StrReplace: 'Edit',
  MultiStrReplace: 'Edit',
  ApplyPatch: 'Edit',
  EditNotebook: 'NotebookEdit',
  Task: 'Agent',
}
export const sharedToolName = (name: string) => ownValue(SHARED_NAMES, name) ?? name

const FILE_TOOLS = new Set(['Read', 'Write', 'Edit', 'NotebookEdit', 'Delete'])
const FILE_ARGS = ['path', 'file_path', 'target_file', 'target_notebook']

export type CursorTool = { name: string; call?: ToolCall; bash: string[]; subagentType?: string }

const asText = (value: unknown) => (typeof value === 'string' && value ? value : undefined)

/// A tool call as the model wrote it (Cursor's older desktop and terminal records).
export function cursorTool(toolName: string, input: unknown): CursorTool {
  const args = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>
  // Wrappers that call a tool by name: the app's own, or an MCP server's.
  if (toolName === 'CallDynamicTool' || toolName === 'CallMcpTool') {
    const inner = asText(args['toolName'])
    const server = asText(args['namespace']) ?? asText(args['server'])
    if (inner && server === 'cursor') return cursorTool(inner, args['arguments'])
    if (inner && server) return { name: `mcp__${server}__${inner}`, bash: [] }
  }
  const name = sharedToolName(toolName)
  if (name === 'Bash') {
    const command = asText(args['command'])?.slice(0, BASH_COMMAND_CAP)
    const cwd = asText(args['working_directory'])?.slice(0, FILE_PATH_CAP)
    return command ? { name, call: { tool: name, command, ...(cwd ? { cwd } : {}) }, bash: extractBashCommands(command) } : { name, bash: [] }
  }
  if (name === 'Agent') {
    const subagentType = asText(args['subagent_type'])
    return { name, bash: [], ...(subagentType ? { subagentType } : {}) }
  }
  const file = FILE_TOOLS.has(name) ? FILE_ARGS.map(key => asText(args[key])).find(Boolean)?.slice(0, FILE_PATH_CAP) : undefined
  return { name, bash: [], ...(file ? { call: { tool: name, file } } : {}) }
}

/// The tool fields of the call that made these.
export function cursorToolDetails(tools: readonly CursorTool[]) {
  const calls = tools.flatMap(tool => tool.call ?? [])
  const subagentTypes = tools.flatMap(tool => tool.subagentType ?? [])
  return {
    tools: tools.map(tool => tool.name),
    bashCommands: tools.flatMap(tool => tool.bash),
    ...(subagentTypes.length ? { subagentTypes } : {}),
    ...(calls.length ? { toolSequence: calls.map(call => [call]) } : {}),
  }
}
