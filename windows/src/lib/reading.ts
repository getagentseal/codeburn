/// How far the CLI is with the session files, added up over all tools from its progress lines.
/// Port of mac/.../Data/SessionReading.swift.

export type ReadAmount = { done: number; total: number }

export type Reading = {
  /// In bytes, for each tool.
  tools: Record<string, ReadAmount>
  /// Everything is read, because nothing was saved before.
  isFirst: boolean
  heardAt: number
}

export const NO_READING: Reading = { tools: {}, isFirst: false, heardAt: 0 }

type ProgressLine = {
  kind: string
  cold?: boolean
  provider?: string
  state?: string
  /// Of each tool for `providers`, `done` and `total` for `tick`.
  bytes?: Record<string, number>
}

/// The CLI writes a line every ten seconds while it works, so a long reading is not a stuck one.
const SILENCE_MS = 45_000

export const isAlive = (reading: Reading, now = Date.now()): boolean => now - reading.heardAt < SILENCE_MS

/// Null unless it is the first reading. A CLI that does not say how much there is stays silent here.
export function amountRead({ tools, isFirst }: Reading): ReadAmount | null {
  const sum = Object.values(tools).reduce((sum, { done, total }) => ({ done: sum.done + done, total: sum.total + total }), { done: 0, total: 0 })
  return isFirst && sum.total > 0 ? sum : null
}

export function hear(reading: Reading, line: string, now = Date.now()): Reading {
  const heard = { ...reading, heardAt: now }
  let said: ProgressLine
  try {
    said = JSON.parse(line)
  } catch {
    return heard
  }
  const { kind, cold, provider = '', state, bytes } = said
  // Two periods can be read at once, and the bar follows the one that is further.
  const amount = (tool: string, done: number, total: number) => {
    const known = reading.tools[tool]
    return { done: known?.total === total ? Math.max(known.done, done) : done, total }
  }
  if (kind === 'providers') {
    const tools = Object.entries(bytes ?? {}).map(([tool, total]) => [tool, amount(tool, 0, total)])
    return { ...heard, isFirst: cold === true, tools: Object.fromEntries(tools) }
  }
  if (kind === 'tick' && bytes) {
    return { ...heard, tools: { ...reading.tools, [provider]: amount(provider, bytes.done, bytes.total) } }
  }
  const known = reading.tools[provider]
  if (kind === 'provider' && state !== 'start' && known) {
    return { ...heard, tools: { ...reading.tools, [provider]: { ...known, done: known.total } } }
  }
  return heard
}
