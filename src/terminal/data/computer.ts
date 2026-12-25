/// How busy this computer is, and how much of that is coding agents. Only asked while a screen shows it.

import { execFile } from 'node:child_process'
import { cpus, freemem, platform, totalmem } from 'node:os'
import { basename } from 'node:path'
import { promisify } from 'node:util'

export type ComputerView = {
  /// Load of each core since the last look, 0 to 1.
  cores: number[]
  memory: { used: number; total: number }
  /// The agents found by name, with everything they started. Null where it can't be told.
  agents: AgentUse | null
}
export type AgentUse = { names: string[]; cores: number; memory: number }
export type CoreTimes = Array<{ busy: number; total: number }>

const run = promisify(execFile)
const LOOK_LIMIT = { timeout: 2000, maxBuffer: 8 * 1024 * 1024 }
/// In lower case only: `Claude` is the desktop app, `claude` the coding agent.
const AGENTS = new Set(['claude', 'codex', 'gemini', 'grok', 'opencode', 'kimi', 'aider', 'goose', 'copilot', 'cursor-agent', 'amp', 'crush', 'qwen', 'droid'])

export function coreTimes(): CoreTimes {
  return cpus().map(({ times }) => {
    const total = Object.values(times).reduce((sum, value) => sum + value, 0)
    return { busy: total - times.idle, total }
  })
}

export function coreLoads(before: CoreTimes, after: CoreTimes): number[] {
  return after.map((now, i) => {
    const then = before[i], total = now.total - (then?.total ?? 0)
    return total > 0 ? Math.max(0, Math.min(1, (now.busy - (then?.busy ?? 0)) / total)) : 0
  })
}

/// What Activity Monitor calls "Memory Used". The free memory macOS reports leaves out what it would hand back at once.
export function usedFromVmStat(text: string): number | null {
  const page = Number(text.match(/page size of (\d+) bytes/)?.[1])
  const pages = (name: string): number => Number(text.match(new RegExp(`^${name}:\\s+(\\d+)`, 'm'))?.[1])
  const used = (pages('Anonymous pages') - pages('Pages purgeable') + pages('Pages wired down') + pages('Pages occupied by compressor')) * page
  return Number.isFinite(used) && used > 0 ? used : null
}

async function usedMemory(): Promise<number> {
  if (platform() === 'darwin') {
    const used = usedFromVmStat((await run('vm_stat', [], LOOK_LIMIT)).stdout)
    if (used !== null) return used
  }
  return totalmem() - freemem()
}

/// Sums the agents in a list of `pid ppid memory-in-KB cpu-percent command`, with everything they started.
export function agentsFrom(processes: string): AgentUse {
  const rows = processes.split('\n').flatMap(line => {
    const [, pid, parent, memory, cpu, command] = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+([\d.,]+)\s+(.+)$/) ?? []
    return pid ? [{ pid, parent: parent!, memory: Number(memory) * 1024, cores: Number(cpu!.replace(',', '.')) / 100, command: basename(command!.trim()) }] : []
  })
  const children = new Map<string, typeof rows>()
  for (const row of rows) children.set(row.parent, [...children.get(row.parent) ?? [], row])
  const waiting = rows.filter(row => AGENTS.has(row.command)), counted = new Set<string>()
  const sum: AgentUse = { names: [...new Set(waiting.map(row => row.command))].sort(), cores: 0, memory: 0 }
  while (waiting.length) {
    const row = waiting.pop()!
    if (counted.has(row.pid)) continue
    counted.add(row.pid)
    sum.cores += row.cores
    sum.memory += row.memory
    waiting.push(...children.get(row.pid) ?? [])
  }
  return sum
}

async function agents(): Promise<AgentUse | null> {
  if (platform() === 'win32') return null
  return agentsFrom((await run('ps', ['-Ao', 'pid=,ppid=,rss=,pcpu=,comm='], { ...LOOK_LIMIT, env: { ...process.env, LC_ALL: 'C' } })).stdout)
}

export async function readComputer(before: CoreTimes): Promise<{ view: ComputerView; times: CoreTimes }> {
  const [used, own] = await Promise.all([usedMemory().catch(() => totalmem() - freemem()), agents().catch(() => null)])
  const times = coreTimes()
  return { times, view: { cores: coreLoads(before, times), memory: { used, total: totalmem() }, agents: own } }
}
