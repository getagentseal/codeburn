import React, { useEffect, useMemo, useState } from 'react'
import { Box, Text, render, useApp, useInput, useWindowSize } from 'ink'

import { formatTokens, localMinute, markEstimated } from './format.js'
import { patchStdoutForWindows } from './ink-win.js'
import { maxOf } from './math-utils.js'
import { startUserTimingGuard } from './user-timing-guard.js'
import {
  cacheHitLabel,
  sessionDisplayName,
  sessionModelLabel,
  sessionProjectLabel,
  shortSessionId,
  UNDER,
  underStarter,
  type SessionRow,
} from './sessions-report.js'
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

/// Projects and models take what they need, session names the rest of the window.
function columnsFor(rows: SessionRow[], width: number): Column[] {
  const fit = (key: Column['key'], label: string, most: number): Column => ({ key, label, width: Math.min(most, maxOf(rows.map(row => textWidth(cellText(row, !!row.startedBy, key))), label.length)) })
  const all: Column[] = [
    { key: 'started', label: 'STARTED', width: 16 },
    fit('session', 'SESSION', 60),
    fit('project', 'PROJECT', 30),
    { key: 'provider', label: 'PROVIDER', width: 9 },
    fit('models', 'MODELS', 32),
    { key: 'cost', label: 'COST', width: 9, right: true },
    { key: 'cache', label: 'CACHE', width: 6, right: true },
    { key: 'calls', label: 'CALLS', width: 7, right: true },
    { key: 'turns', label: 'TURNS', width: 7, right: true },
  ]
  const hidden: Array<Column['key']> = width >= 150 ? []
    : width >= 115 ? ['turns', 'calls']
    : width >= 88 ? ['turns', 'calls', 'provider']
    : ['turns', 'calls', 'provider', 'cache', 'models']
  const columns = all.filter(({ key }) => !hidden.includes(key))
  const names = columns.filter(({ key }) => ['session', 'project', 'models'].includes(key))
  let over = columns.reduce((sum, column) => sum + column.width + 2, -2) - (width - 4)
  for (; over > 0; over--) names.reduce((widest, column) => column.width > widest.width ? column : widest).width--
  return columns
}

function rowValue(row: SessionRow, key: Column['key']): string {
  switch (key) {
    case 'started': return startedLabel(row.startedAt)
    case 'session': return sessionDisplayName(row)
    case 'project': return sessionProjectLabel(row)
    case 'provider': return row.provider
    case 'models': return sessionModelLabel(row.models)
    case 'cost': return markEstimated(`$${row.cost.toFixed(2)}`, row.isEstimated)
    case 'cache': return cacheHitLabel(row.cacheHitPercent)
    case 'calls': return row.calls.toLocaleString('en-US')
    case 'turns': return row.turns.toLocaleString('en-US')
  }
}

const cellText = (row: SessionRow, started: boolean, key: Column['key']): string => (started && key === 'session' ? UNDER : '') + rowValue(row, key)

function tableLine(row: SessionRow, started: boolean, columns: Column[]): string {
  return columns.map(column => pad(cellText(row, started, column.key), column.width, column.right)).join('  ')
}

function headerLine(columns: Column[]): string {
  return columns.map(column => pad(column.label, column.width, column.right)).join('  ')
}

function searchText(row: SessionRow): string {
  return [row.sessionId, sessionDisplayName(row), row.project, sessionProjectLabel(row), row.provider, ...row.models, sessionModelLabel(row.models)]
    .join(' ')
    .toLowerCase()
}

function DetailPanel({ row, width }: { row: SessionRow; width: number }) {
  const compact = width < 100
  const tokens = row.inputTokens + row.outputTokens + row.cacheReadTokens + row.cacheWriteTokens
  const context = `${shortSessionId(row.sessionId)}  ·  ${sessionProjectLabel(row)}  ·  ${row.provider}  ·  ${sessionModelLabel(row.models)}`
  const metrics = `${row.calls.toLocaleString('en-US')} calls   ${row.turns.toLocaleString('en-US')} turns   ${durationLabel(row.durationMs)}${compact ? '' : `   ${formatTokens(tokens)} tokens   ${startedLabel(row.startedAt)}`}`
  return (
    <Box borderStyle="round" borderColor={BORDER} paddingX={1} flexDirection="column" width={width - 2}>
      <Text bold>{cut(sessionDisplayName(row), Math.max(30, width - 8))}</Text>
      <Text color={MUTED}>{cut(context, Math.max(30, width - 8))}</Text>
      <Text>
        <Text color={ORANGE} bold>{markEstimated(`$${row.cost.toFixed(2)}`, row.isEstimated)}</Text>
        <Text color={MUTED}>{cut(`  ${row.isEstimated ? 'estimated cost' : 'cost'}   ${metrics}`, Math.max(24, width - 18))}</Text>
      </Text>
    </Box>
  )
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
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return underStarter(rows.filter(row => (provider === 'all' || row.provider === provider) && (!needle || searchText(row).includes(needle))))
  }, [rows, provider, query])

  useEffect(() => {
    setCursor(current => Math.min(current, Math.max(0, filtered.length - 1)))
  }, [filtered.length])

  const selected = filtered[cursor]?.row
  const detailLines = showDetails && selected ? 5 : 0
  const pageSize = Math.max(4, terminalHeight - 10 - detailLines)
  const first = Math.max(0, Math.min(cursor - Math.floor(pageSize / 2), filtered.length - pageSize))
  const visible = filtered.slice(first, first + pageSize)
  const tableColumns = useMemo(() => columnsFor(rows, width), [rows, width])
  const totalCost = filtered.reduce((sum, { row }) => sum + row.cost, 0)
  const details = `enter ${showDetails ? 'hides' : 'shows'} details`
  const place = filtered.length ? `${cursor + 1} / ${filtered.length}` : ''
  const help = [
    `↑↓/jk move  ·  pgup/pgdn jump  ·  / search  ·  p provider  ·  ${details}  ·  q quit`,
    `↑↓ move  ·  / search  ·  p provider  ·  ${details}  ·  q quit`,
    `↑↓ move  ·  / search  ·  ${details}  ·  q quit`,
    `/ search  ·  ${details}  ·  q quit`,
  ].find(keys => textWidth(keys) + place.length + 4 <= width) ?? ''

  useInput((input, key) => {
    if (searching) {
      if (key.escape) {
        setSearching(false)
        setQuery('')
      } else if (key.return) {
        setSearching(false)
      } else if (key.backspace || key.delete) {
        setQuery(value => value.slice(0, -1))
      } else if (input && !key.ctrl && !key.meta) {
        setQuery(value => value + input.replace(/[\r\n]/g, ''))
      }
      return
    }

    if (input === 'q' || key.escape) return exit()
    if (input === '/') {
      setSearching(true)
      return
    }
    if (key.upArrow || input === 'k') setCursor(value => Math.max(0, value - 1))
    if (key.downArrow || input === 'j') setCursor(value => Math.max(0, Math.min(filtered.length - 1, value + 1)))
    if (key.pageUp) setCursor(value => Math.max(0, value - pageSize))
    if (key.pageDown) setCursor(value => Math.max(0, Math.min(filtered.length - 1, value + pageSize)))
    if (key.home || input === 'g') setCursor(0)
    if (key.end || input === 'G') setCursor(Math.max(0, filtered.length - 1))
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
        <Text color={MUTED}>{filtered.length.toLocaleString('en-US')} sessions  ·  <Text color="white" bold>${totalCost.toFixed(2)}</Text> total</Text>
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
      {visible.map(({ row, started }, index) => {
        const absoluteIndex = first + index
        const active = absoluteIndex === cursor
        return (
          <Text key={`${row.provider}:${row.sessionId}:${row.startedAt}`} backgroundColor={active ? '#27272A' : undefined} color={active ? 'white' : undefined} bold={active}>
            <Text color={active ? ORANGE : MUTED}>{active ? '› ' : '  '}</Text>{tableLine(row, started, tableColumns)}
          </Text>
        )
      })}
      {filtered.length === 0 ? <Text color={MUTED}>  No sessions match this filter.</Text> : null}

      <Box marginTop={1}>
        {selected && showDetails ? <DetailPanel row={selected} width={width} /> : null}
      </Box>
      <Box marginTop={1} justifyContent="space-between">
        <Text color={MUTED}>{help}</Text>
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
