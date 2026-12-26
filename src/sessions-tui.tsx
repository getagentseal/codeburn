import React, { useEffect, useMemo, useState } from 'react'
import { Box, Text, render, useApp, useInput, useWindowSize } from 'ink'

import { formatTokens, isEstimatedCost, localMinute, markEstimated } from './format.js'
import { patchStdoutForWindows } from './ink-win.js'
import { maxOf } from './math-utils.js'
import { startUserTimingGuard } from './user-timing-guard.js'
import {
  cacheHitLabel,
  sessionCostLabel,
  sessionDisplayName,
  sessionModelLabel,
  sessionProjectLabel,
  shortSessionId,
  UNDER,
  underStarter,
  type SessionRow,
} from './sessions-report.js'
import { plural } from './terminal/draw/numbers.js'
import { cut, textWidth } from './terminal/draw/text.js'

const ORANGE = '#FF8C42'
const MUTED = '#71717A'
const BORDER = '#3F3F46'

type Column = {
  key: 'started' | 'session' | 'project' | 'provider' | 'models' | 'cost' | 'cache' | 'calls' | 'turns'
  label: string
  width: number
  right?: boolean
}

function pad(value: string, width: number, right = false): string {
  const text = cut(value, width), fill = ' '.repeat(width - textWidth(text))
  return right ? fill + text : text + fill
}

function startedLabel(value: string): string {
  return localMinute(value) || '—'
}

function durationLabel(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '<1m'
  const minutes = Math.round(ms / 60_000)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest ? `${hours}h ${rest}m` : `${hours}h`
}

/// A line of the list. `folded` are the sub sessions it stands for, `group` the session above whose sub sessions can be
/// folded, `at` how many sessions the list has down to here.
type Line = { row: SessionRow; started: boolean; at: number; group?: string; folded?: SessionRow[] }

/// Two or more sub sessions of a session are one line until somebody opens them, or `unfolded`, while searching.
export function linesOf(rows: SessionRow[], open: ReadonlySet<string>, unfolded = false): Line[] {
  const lines: Line[] = [], list = underStarter(rows)
  for (let i = 0; i < list.length;) {
    const { row } = list[i]!, from = ++i
    while (list[i]?.started) i++
    const runs = list.slice(from, i).map(run => run.row), group = runs.length > 1 && !unfolded ? row.sessionId : undefined
    lines.push({ row, started: false, at: from, group })
    if (group && !open.has(group)) lines.push({ row: runs[0]!, started: true, at: i, group, folded: runs })
    else runs.forEach((run, j) => lines.push({ row: run, started: true, at: from + j + 1, group }))
  }
  return lines
}

const sum = (rows: SessionRow[], of: (row: SessionRow) => number): number => rows.reduce((total, row) => total + of(row), 0)

function costText(rows: SessionRow[]): string {
  const cost = sum(rows, row => row.cost), text = sessionCostLabel(cost)
  return markEstimated(text, rows.length === 1 ? rows[0]!.isEstimated : isEstimatedCost(cost, sum(rows.filter(row => row.isEstimated), row => row.cost), text))
}

/// In a window too small for all three, the name of a session gives way down to 40 columns, then projects and models
/// down to these, then whichever is widest.
const LEAST: Partial<Record<Column['key'], number>> = { session: 40, project: 18, models: 14 }

export function columnsFor(lines: Line[], width: number): Column[] {
  const fit = (key: Column['key'], label: string, most: number): Column => ({ key, label, width: Math.min(most, maxOf(lines.map(line => textWidth(cellText(line, key))), label.length)) })
  const all: Column[] = [
    { key: 'started', label: 'STARTED', width: 16 },
    fit('session', 'SESSION', 120),
    fit('project', 'PROJECT', 30),
    fit('provider', 'PROVIDER', 14),
    fit('models', 'MODELS', 32),
    { ...fit('cost', 'COST', 12), right: true },
    { key: 'cache', label: 'CACHE', width: 6, right: true },
    { key: 'calls', label: 'CALLS', width: 7, right: true },
    { key: 'turns', label: 'TURNS', width: 7, right: true },
  ]
  const hidden: Array<Column['key']> = width >= 150 ? []
    : width >= 115 ? ['turns', 'calls']
    : width >= 88 ? ['turns', 'calls', 'provider']
    : ['turns', 'calls', 'provider', 'cache', 'models']
  const columns = all.filter(({ key }) => !hidden.includes(key))
  const names = columns.filter(({ key }) => LEAST[key]), session = names.filter(({ key }) => key === 'session'), others = names.filter(({ key }) => key !== 'session')
  const over = columns.reduce((sum, column) => sum + column.width + 2, -2) - (width - 4)
  for (let i = 0; i < over; i++) {
    const giving = [session, others].map(group => group.filter(({ key, width: now }) => now > LEAST[key]!)).find(group => group.length) ?? names
    giving.reduce((widest, column) => column.width > widest.width ? column : widest).width--
  }
  return columns
}

function cellText({ row, started, folded }: Line, key: Column['key']): string {
  const rows = folded ?? [row]
  switch (key) {
    case 'started': return startedLabel(row.startedAt)
    case 'session': return (started ? UNDER : '') + (folded ? `+${plural(folded.length, 'sub session')}` : sessionDisplayName(row))
    case 'project': return folded ? '' : sessionProjectLabel(row)
    case 'provider': return folded ? '' : row.provider
    case 'models': return folded ? '' : sessionModelLabel(row.models)
    case 'cost': return costText(rows)
    case 'cache': return folded ? '' : cacheHitLabel(row.cacheHitPercent)
    case 'calls': return sum(rows, one => one.calls).toLocaleString('en-US')
    case 'turns': return sum(rows, one => one.turns).toLocaleString('en-US')
  }
}

export function tableLine(line: Line, columns: Column[]): string {
  return columns.map(({ key, width, right }) => {
    const text = cellText(line, key), models = text.split(', '), isCut = textWidth(text) > width
    return pad(isCut && key === 'session' && line.folded ? `${UNDER}+${line.folded.length} more` : isCut && key === 'models' && models.length > 1 ? `${models[0]} +${models.length - 1}` : text, width, right)
  }).join('  ')
}

function headerLine(columns: Column[]): string {
  return columns.map(column => pad(column.label, column.width, column.right)).join('  ')
}

function searchText(row: SessionRow): string {
  return [row.sessionId, sessionDisplayName(row), row.project, sessionProjectLabel(row), row.provider, ...row.models, sessionModelLabel(row.models)]
    .join(' ')
    .toLowerCase()
}

function DetailPanel({ line: { row, folded }, starter, width }: { line: Line; starter?: SessionRow; width: number }) {
  const rows = folded ?? [row], cost = costText(rows), room = Math.max(30, width - 8)
  const tokens = sum(rows, one => one.inputTokens + one.outputTokens + one.cacheReadTokens + one.cacheWriteTokens)
  const title = folded ? plural(folded.length, 'sub session') : sessionDisplayName(row)
  const context = folded ? `started by ${starter ? sessionDisplayName(starter) : 'the session above'}`
    : [shortSessionId(row.sessionId), sessionProjectLabel(row), row.provider, sessionModelLabel(row.models)].join('  ·  ')
  const metrics = [
    cost.startsWith('~') ? 'estimated cost' : 'cost', plural(sum(rows, one => one.calls), 'call'), plural(sum(rows, one => one.turns), 'turn'),
    ...(folded ? [] : [durationLabel(row.durationMs)]), ...(width < 100 ? [] : [`${formatTokens(tokens)} tokens`, `${folded ? 'last one ' : ''}${startedLabel(row.startedAt)}`]),
  ]
  return (
    <Box borderStyle="round" borderColor={BORDER} paddingX={1} flexDirection="column" width={width - 2}>
      <Text bold>{cut(title, room)}</Text>
      <Text color={MUTED}>{cut(context, room)}</Text>
      <Text>
        <Text color={ORANGE} bold>{cost}</Text>
        <Text color={MUTED}>{cut(`  ${metrics.join('   ')}`, Math.max(24, width - 7 - textWidth(cost)))}</Text>
      </Text>
    </Box>
  )
}

/// As many keys as fit beside `place`: what moves goes first, then what everybody finds anyway.
function keysLine(line: Line | undefined, isOpen: boolean, showDetails: boolean, room: number): string {
  const sub = line?.group && !line.folded ? `s ${isOpen ? 'folds' : 'opens'} sub sessions` : '', enter = line?.folded ? 'enter opens them' : `enter ${showDetails ? 'hides' : 'shows'} details`
  return [
    ['↑↓/jk move', 'pgup/pgdn jump', '/ search', 'p provider', sub, enter, 'q quit'],
    ['↑↓ move', '/ search', 'p provider', sub, enter, 'q quit'],
    ['↑↓ move', '/ search', sub, enter, 'q quit'],
    ['/ search', sub, enter, 'q quit'],
    [sub, enter, 'q quit'],
    [sub || enter, 'q quit'],
  ].map(keys => keys.filter(Boolean).join('  ·  ')).find(keys => textWidth(keys) <= room) ?? ''
}

function SessionsTui({ rows, period, initialProvider }: { rows: SessionRow[]; period: string; initialProvider: string }) {
  const { exit } = useApp()
  const { columns: terminalWidth, rows: terminalHeight } = useWindowSize()
  const width = Math.max(60, terminalWidth)
  const [cursor, setCursor] = useState(0)
  const [query, setQuery] = useState('')
  const [searching, setSearching] = useState(false)
  const [provider, setProvider] = useState(initialProvider)
  const [showDetails, setShowDetails] = useState(true)

  const providers = useMemo(() => ['all', ...new Set(rows.map(row => row.provider).filter(Boolean))], [rows])
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set())
  const needle = query.trim().toLowerCase()
  const filtered = useMemo(() => rows.filter(row => (provider === 'all' || row.provider === provider) && (!needle || searchText(row).includes(needle))), [rows, provider, needle])
  const lines = useMemo(() => linesOf(filtered, open, !!needle), [filtered, open, needle])

  useEffect(() => {
    setCursor(current => Math.min(current, Math.max(0, lines.length - 1)))
  }, [lines.length])

  const selected = lines[cursor]
  const detailLines = showDetails && selected ? 5 : 0
  const pageSize = Math.max(4, terminalHeight - 10 - detailLines)
  const first = Math.max(0, Math.min(cursor - Math.floor(pageSize / 2), lines.length - pageSize))
  const visible = lines.slice(first, first + pageSize)
  // Opening a group must not move the columns.
  const tableColumns = useMemo(() => columnsFor([...linesOf(rows, new Set()), ...linesOf(rows, new Set(), true)], width), [rows, width])
  const place = selected ? `${selected.at.toLocaleString('en-US')} / ${filtered.length.toLocaleString('en-US')}` : ''

  const fold = (group: string, folded: boolean): void => {
    setOpen(now => new Set(folded ? [...now].filter(one => one !== group) : [...now, group]))
    if (folded && selected?.started) setCursor(lines.findIndex(line => line.group === group) + 1)
  }

  useInput((input, key) => {
    if (searching) {
      if (key.escape) {
        setSearching(false)
        setQuery('')
      } else if (key.return) {
        setSearching(false)
      } else if (key.backspace || key.delete) {
        setQuery(value => value.slice(0, -1))
        setCursor(0)
      } else if (input && !key.ctrl && !key.meta) {
        setQuery(value => value + input.replace(/[\r\n]/g, ''))
        setCursor(0)
      }
      return
    }

    if (input === 'q' || key.escape) return exit()
    if (input === '/') {
      setSearching(true)
      return
    }
    if (key.upArrow || input === 'k') setCursor(value => Math.max(0, value - 1))
    if (key.downArrow || input === 'j') setCursor(value => Math.max(0, Math.min(lines.length - 1, value + 1)))
    if (key.pageUp) setCursor(value => Math.max(0, value - pageSize))
    if (key.pageDown) setCursor(value => Math.max(0, Math.min(lines.length - 1, value + pageSize)))
    if (key.home || input === 'g') setCursor(0)
    if (key.end || input === 'G') setCursor(Math.max(0, lines.length - 1))
    if (selected?.group && (input === 's' || key.rightArrow || key.leftArrow || (key.return && selected.folded))) {
      return fold(selected.group, key.leftArrow || (input === 's' && open.has(selected.group)))
    }
    if (key.return || input === ' ') setShowDetails(value => !value)
    if (input === 'p' || key.tab) {
      setProvider(value => providers[(providers.indexOf(value) + 1) % providers.length] ?? 'all')
      setCursor(0)
    }
    if (input === 'c') {
      setQuery('')
      setCursor(0)
    }
  })

  return (
    <Box flexDirection="column" paddingX={1} paddingTop={1} width={width}>
      <Box justifyContent="space-between">
        <Text><Text color={ORANGE}>●</Text>  <Text bold>Sessions</Text>  <Text color={MUTED}>{period}</Text></Text>
        <Text color={MUTED}>{plural(filtered.length, 'session')}  ·  <Text color="white" bold>{sessionCostLabel(sum(filtered, row => row.cost))}</Text> total</Text>
      </Box>
      <Box marginTop={1} marginBottom={1}>
        <Text color={MUTED}>Provider </Text>
        <Text backgroundColor="#27272A" bold> {provider === 'all' ? 'All providers' : provider} </Text>
        <Text color={MUTED}>   Search </Text>
        <Text color={query || searching ? 'white' : MUTED}>{searching ? `/${query}▌` : query || 'press /'}</Text>
        {query && !searching ? <Text color={MUTED}>  ·  c clear</Text> : null}
      </Box>

      <Text color={MUTED} bold>{`  ${headerLine(tableColumns)}`}</Text>
      <Text color={BORDER}>{'─'.repeat(Math.min(width - 2, headerLine(tableColumns).length + 2))}</Text>
      {visible.map((line, index) => {
        const absoluteIndex = first + index
        const active = absoluteIndex === cursor
        return (
          <Text key={`${line.folded ? 'folded' : line.row.provider}:${line.row.sessionId}:${line.row.startedAt}`} backgroundColor={active ? '#27272A' : undefined} color={active ? 'white' : undefined} bold={active}>
            <Text color={active ? ORANGE : MUTED}>{active ? '› ' : '  '}</Text>{tableLine(line, tableColumns)}
          </Text>
        )
      })}
      {filtered.length === 0 ? <Text color={MUTED}>  No sessions match this filter.</Text> : null}

      <Box marginTop={1}>
        {selected && showDetails ? <DetailPanel line={selected} starter={lines[cursor - 1]?.row} width={width} /> : null}
      </Box>
      <Box marginTop={1} justifyContent="space-between">
        <Text color={MUTED}>{keysLine(selected, open.has(selected?.group ?? ''), showDetails, width - place.length - 4)}</Text>
        <Text color={MUTED}>{place}</Text>
      </Box>
    </Box>
  )
}

export async function runSessionsTui(rows: SessionRow[], opts: { period: string; provider: string }): Promise<void> {
  patchStdoutForWindows()
  const stopUserTimingGuard = startUserTimingGuard()
  try {
    const instance = render(<SessionsTui rows={rows} period={opts.period} initialProvider={opts.provider} />)
    await instance.waitUntilExit()
  } finally {
    stopUserTimingGuard()
  }
}
