import React, { useEffect, useState } from 'react'
import { render, Box, Text, useApp, useInput } from 'ink'

import { formatTokens } from './format.js'
import { patchStdoutForWindows } from './ink-win.js'
import { startUserTimingGuard } from './user-timing-guard.js'
import {
  CONTEXT_PROVIDER_LABELS,
  CONTEXT_PROVIDERS,
  contextSource,
  partRows,
  relativeAge,
  snapshotRows,
  type ContextProvider,
  type ContextTreeResult,
  type TitledSessionRef,
} from './context-tree.js'

type Scope = 'effective' | 'full'

const ORANGE = '#FF8C42'
const DIM = '#555555'
const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
const PROVIDERS = CONTEXT_PROVIDERS.map((key) => ({ key, label: CONTEXT_PROVIDER_LABELS[key] }))

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/// The primary label for a session row: its AI-generated title when present,
/// else a clear placeholder. The short id is demoted to the dim metadata
/// cluster, so a titled session reads by what it was about, not its hash.
export function sessionPrimaryLabel(title: string | undefined): string {
  const trimmed = (title ?? '').trim()
  return trimmed || 'untitled session'
}

async function loadSessions(provider: ContextProvider): Promise<TitledSessionRef[]> {
  return (await contextSource(provider)).list(15)
}

function TreeDetails({ tree, scope }: { tree: ContextTreeResult; scope: Scope }) {
  const view = scope === 'full' ? tree.full : tree.effective
  const parts = partRows(tree.parts ?? [])
  const rows = [...parts, ...snapshotRows(view)]
  const labelWidth = Math.max(...rows.map((r) => r.depth * 2 + r.label.length)) + 2
  const countWidth = Math.max(...rows.map((r) => `${r.count}x`.length)) + 1
  const tokenWidth = Math.max(...rows.map((r) => formatTokens(r.tokens).length)) + 2

  const headline: string[] = [`model ${tree.model}`, `messages ${view.messages.toLocaleString('en-US')}`, `est ${formatTokens(view.tokens)}`]
  if (tree.reported) {
    const { context, window } = tree.reported
    headline.push(window ? `context ${formatTokens(context)} / ${formatTokens(window)} (${Math.round((context / window) * 100)}%)` : `context ${formatTokens(context)} (exact)`)
  }
  if (tree.compactions > 0) headline.push(`${tree.compactions} compaction${tree.compactions === 1 ? '' : 's'}`)

  return (
    <Box flexDirection="column" marginLeft={4} marginBottom={1} paddingLeft={1} borderStyle="round" borderColor={DIM} width={72}>
      <Text color={DIM}>
        {headline.join(' · ')}
      </Text>
      <Text color={DIM}>
        showing <Text color={ORANGE}>{scope === 'effective' ? 'live window' : 'full history'}</Text> · press f to switch
      </Text>
      <Box height={1} />
      {rows.map((r, i) => (
        <React.Fragment key={i}>
          {parts.length > 0 && i === 0 && <Text color={DIM}>what fills it, as the app counts it</Text>}
          {parts.length > 0 && i === parts.length && <Text color={DIM}>{'\n'}the messages in it, estimated</Text>}
          <Text>
            {' '.repeat(r.depth * 2)}
            <Text bold={r.bold} color={r.bold ? undefined : DIM}>
              {(r.label + ' ').padEnd(labelWidth - r.depth * 2, r.bold ? ' ' : '·')}
            </Text>
            <Text color={DIM}>{(r.count === null ? '' : `${r.count.toLocaleString('en-US')}x`).padStart(countWidth)}</Text>
            <Text color={ORANGE} bold={r.bold}>
              {formatTokens(r.tokens).padStart(tokenWidth)}
            </Text>
          </Text>
        </React.Fragment>
      ))}
    </Box>
  )
}

function ContextTuiApp({ initialScope }: { initialScope: Scope }) {
  const { exit } = useApp()
  const [provider, setProvider] = useState<ContextProvider>('claude')
  const [sessions, setSessions] = useState<TitledSessionRef[] | null>(null)
  const [cursor, setCursor] = useState(0)
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [scope, setScope] = useState<Scope>(initialScope)
  const [building, setBuilding] = useState(false)
  const [frame, setFrame] = useState(0)
  const [trees, setTrees] = useState<Record<string, ContextTreeResult>>({})
  const [errors, setErrors] = useState<Record<string, string>>({})

  useEffect(() => {
    let alive = true
    setSessions(null)
    setCursor(0)
    setExpandedId(null)
    void loadSessions(provider).then((rows) => {
      if (alive) setSessions(rows)
    })
    return () => {
      alive = false
    }
  }, [provider])

  useEffect(() => {
    if (!building) return
    const t = setInterval(() => setFrame((f) => f + 1), 100)
    return () => clearInterval(t)
  }, [building])

  const toggleExpand = (session: TitledSessionRef) => {
    if (expandedId === session.sessionId) {
      setExpandedId(null)
      return
    }
    setExpandedId(session.sessionId)
    const key = `${provider}:${session.sessionId}:${session.mtimeMs}`
    if (trees[key]) return
    setBuilding(true)
    setErrors((e) => ({ ...e, [key]: '' }))
    void contextSource(provider)
      .then((source) => source.build(session))
      .then((tree) => setTrees((t) => ({ ...t, [key]: tree })))
      .catch((err: unknown) => setErrors((e) => ({ ...e, [key]: err instanceof Error ? err.message : String(err) })))
      .finally(() => setBuilding(false))
  }

  useInput((input, key) => {
    if (input === 'q' || key.escape) {
      exit()
      return
    }
    if (key.upArrow || input === 'k') setCursor((c) => Math.max(0, c - 1))
    if (key.downArrow || input === 'j') setCursor((c) => Math.min((sessions?.length ?? 1) - 1, c + 1))
    if (key.tab || key.rightArrow) setProvider((p) => CONTEXT_PROVIDERS[(CONTEXT_PROVIDERS.indexOf(p) + 1) % CONTEXT_PROVIDERS.length]!)
    if (key.leftArrow) setProvider((p) => CONTEXT_PROVIDERS.at(CONTEXT_PROVIDERS.indexOf(p) - 1)!)
    if (input === 'f') setScope((s) => (s === 'effective' ? 'full' : 'effective'))
    if ((key.return || input === ' ') && sessions && sessions[cursor]) toggleExpand(sessions[cursor])
  })

  const titleWidth = 46

  return (
    <Box flexDirection="column" paddingX={1} paddingY={1}>
      <Box>
        <Text bold color={ORANGE}>
          Context{' '}
        </Text>
        {PROVIDERS.map((p) => (
          <Text key={p.key}>
            {'  '}
            <Text bold={provider === p.key} color={provider === p.key ? undefined : DIM} inverse={provider === p.key}>
              {` ${p.label} `}
            </Text>
          </Text>
        ))}
        <Text color={DIM}>{'   ↑↓ move · enter expand · tab provider · f scope · q quit'}</Text>
      </Box>
      <Box height={1} />

      {!sessions && <Text color={DIM}>Loading sessions…</Text>}
      {sessions && sessions.length === 0 && <Text color={DIM}>No sessions found for this provider.</Text>}

      {sessions?.map((s, i) => {
        const selected = i === cursor
        const expanded = expandedId === s.sessionId
        const key = `${provider}:${s.sessionId}:${s.mtimeMs}`
        const tree = trees[key]
        const error = errors[key]
        return (
          <Box key={s.filePath} flexDirection="column">
            <Text>
              <Text color={ORANGE}>{selected ? '❯ ' : '  '}</Text>
              <Text bold={selected} color={selected ? ORANGE : undefined}>
                {truncate(sessionPrimaryLabel(s.title), titleWidth).padEnd(titleWidth)}
              </Text>
              <Text color={DIM}>
                {'  '}
                {s.sessionId.slice(0, 8)}  {truncate(s.project, 12).padEnd(12)} {relativeAge(s.mtimeMs).padStart(8)} {`${(s.sizeBytes / 1024 / 1024).toFixed(1)}MB`.padStart(8)}
              </Text>
            </Text>
            {expanded && error && (
              <Box marginLeft={4} marginBottom={1}>
                <Text color="red">could not read this session: {error}</Text>
              </Box>
            )}
            {expanded && !tree && !error && (
              <Box marginLeft={4} marginBottom={1}>
                <Text color={ORANGE}>{SPINNER[frame % SPINNER.length]} </Text>
                <Text color={DIM}>reading transcript ({(s.sizeBytes / 1024 / 1024).toFixed(0)}MB)…</Text>
              </Box>
            )}
            {expanded && tree && <TreeDetails tree={tree} scope={scope} />}
          </Box>
        )
      })}

      <Box height={1} />
      <Text color={DIM}>block tokens are estimates; context (exact) {provider === 'grok' ? "is the app's own count" : 'comes from API usage'}</Text>
    </Box>
  )
}

export async function runContextTui(opts: { initialScope?: Scope } = {}): Promise<void> {
  patchStdoutForWindows()
  const stopUserTimingGuard = startUserTimingGuard()
  try {
    const instance = render(<ContextTuiApp initialScope={opts.initialScope ?? 'effective'} />)
    await instance.waitUntilExit()
  } finally {
    stopUserTimingGuard()
  }
}
