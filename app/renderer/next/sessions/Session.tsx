import { SharedConversation } from '../sync/Conversation'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { cliErrorDisplay } from '../../components/CliErrorPanel'
import { localeTag, t } from '../../i18n'
import { formatDuration, formatMoney, isEstimatedCost } from '../../lib/format'
import { contributeRow, filtersActive, type InvestigationFilters } from '../../lib/investigation'
import { codeburn, normalizeCliError } from '../../lib/ipc'
import { formatStepDuration } from '../../lib/story'
import type { CliError, DateRange, Period, SessionDrillRow, SessionWhy } from '../../lib/types'
import { sessionRowKey } from '../../sections/Sessions'
import { hasSessionView } from '../../sections/SessionView'
import type { Check } from '../check'
import { CheckButton } from '../Checked'
import { useRoom } from '../Figures'
import { Icon } from '../icons'
import { Again } from '../notices/Trouble'
import { Card, Ghost } from '../overview/Card'
import { useKept } from '../place'
import { asOfText, clockText, costText, longDay, percentText, whenText } from '../text'
import { pullName } from './chips'
import { Copy } from '../Copy'
import { Facts, hasRoom, Pulls, pullsOf, Room } from './Facts'
import { costOf, OutcomeMark } from './List'
import { PromptChart } from './PromptChart'
import { amountOf, Prompts, textOf, type View } from './Prompts'
import { FIRST, Reasons } from './Reasons'
import { useReplay } from './Replay'
import { allTokens, dayKey, nameOf, outcomeOf, ownPrompts, projectOf, resultOf, type Results, type ToolName } from './rows'
import { allOf, cacheOf, callsOf, listDiffers, many, paidText, reasonsOf, sum, tokensText, workedIn, type Reason } from './why'

export type SessionPageProps = {
  row: SessionDrillRow
  rows: SessionDrillRow[]
  filters: InvestigationFilters
  toolName: ToolName
  workName: (key: string) => string
  work: Check
  results: Results | null
  unpriced: readonly string[]
  period: Period
  provider: string
  /** The Claude account the list is limited to. */
  limit: string | null
  range: DateRange | null
  onBack: () => void
  onOpen: (key: string | null) => void
}

type Steps = { why: SessionWhy | null; error: CliError | null; reading: boolean }

/** The steps of one session. They hold what was typed and answered, so they are never stored. */
function useSteps(row: SessionDrillRow, can: boolean): Steps & { again: () => void } {
  const [state, setState] = useState<Steps>({ why: null, error: null, reading: can })
  const [tries, setTries] = useState(0)
  useEffect(() => {
    if (!can) return
    let live = true
    setState(before => ({ ...before, reading: true }))
    codeburn.getSessionWhy(row.sessionId).then(
      why => { if (live) setState({ why, error: null, reading: false }) },
      reason => { if (live) setState(before => ({ why: before.why, error: normalizeCliError(reason), reading: false })) },
    )
    return () => { live = false }
    // More calls: the session has gone on.
  }, [row.sessionId, row.calls, can, tries])
  return { ...state, again: () => setTries(count => count + 1) }
}

/** The row with what it was spent on. The plain list doesn't have that, and an older command line tool can't say. */
function useParts(row: SessionDrillRow, period: Period, provider: string, limit: string | null, range: DateRange | null): SessionDrillRow {
  const [parts, setParts] = useState<SessionDrillRow | null>(null)
  const known = !!row.contributions
  useEffect(() => {
    if (known) return
    let live = true
    codeburn.getSessionParts(row.sessionId, period, provider, range ?? undefined, limit).then(
      found => { if (live) setParts(found.find(one => one.sessionId === row.sessionId && one.provider === row.provider && one.project === row.project && one.account === row.account) ?? null) },
      () => {},
    )
    return () => { live = false }
  }, [known, row.sessionId, row.provider, row.project, row.account, row.calls, period, provider, limit, range?.from, range?.to])
  return known || !parts ? row : { ...row, contributions: parts.contributions, isSidechain: parts.isSidechain, parentSessionId: parts.parentSessionId }
}

function startView(reasons: Reason[]): View {
  const first = reasons.find(reason => reason.turn !== undefined)
  return { turn: first?.turn ?? 1, step: first?.step === undefined ? null : String(first.step), look: 'steps', helper: null, kind: 'all', query: '', newest: false, worth: false }
}

export function SessionPage(props: SessionPageProps) {
  const { rows, toolName, workName, results, period, provider, range, onBack, onOpen } = props
  const can = !props.row.synced && hasSessionView(props.row)
  const row = useParts(props.row, period, provider, props.limit, range)
  const { why, error, reading, again } = useSteps(props.row, can)
  const steps = why && why.turns.length > 0 ? why : null
  const reasons = useMemo(() => why ? reasonsOf(why) : [], [why])
  const byTurn = useMemo(() => {
    const map = new Map<number, Reason[]>()
    for (const reason of reasons) if (reason.turn !== undefined) map.set(reason.turn, [...map.get(reason.turn) ?? [], reason])
    return map
  }, [reasons])
  const flagged = useMemo(() => new Set(reasons.filter(reason => reason.amount !== null).slice(0, FIRST).flatMap(reason => reason.turn ?? [])), [reasons])

  const [picked, setPicked] = useKept<View | null>('view', null)
  const view = picked ?? startView(reasons)
  const change = (next: Partial<View>) => setPicked({ ...view, ...next })
  const toTurn = useCallback((turn: number) => setPicked(before => ({ ...before ?? startView([]), turn, step: null, helper: null })), [])
  const box = useRef<HTMLDivElement>(null), jump = useRef(false)
  const replay = useReplay(steps, view.turn, toTurn, box)
  const choose = (turn: number) => { replay.stop(); toTurn(turn) }
  const show = (reason: Reason) => {
    replay.stop()
    jump.current = true
    change({ turn: reason.turn!, step: reason.step === undefined ? null : String(reason.step), look: 'steps', helper: null, kind: 'all', query: '' })
  }

  // Before anything else hears it: whatever is on top closes itself with the same key.
  const leave = useRef(onBack)
  leave.current = replay.on ? replay.stop : onBack
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || (event.target as Element).matches?.('input, select') || document.querySelector('[role="dialog"], .cb-tip.on')) return
      leave.current()
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [])

  // Only what the app has words for: anything else is the reason the tool gave.
  const told = error && cliErrorDisplay(error).message !== error.message ? cliErrorDisplay(error) : null
  const room = !!why && hasRoom(why), pulls = pullsOf(row, why).length > 0 || !!why?.prWork?.reviewRuns.length
  return (
    <>
      <Head {...props} row={row} why={why} old={!!error || reading} waiting={reading && !why} reasons={reasons} onReplay={steps && !replay.on ? replay.start : undefined} />
      {replay.bar}
      {error && why && <Card title={t('next.sess.unread')} hint={t('next.sess.note.old')} action={<Again disabled={reading} onAgain={again} />} />}
      {reading && !why && <Ghost label={t('next.sess.reading')} hint={t('next.sess.reading.hint')} />}
      {error && !why && (
        <Card title={t('next.sess.unread')} hint={told ? told.title : t('next.sess.unread.hint')} action={<Again disabled={reading} onAgain={again} />}>
          <p>{told ? told.message : <code>{error.message}</code>}</p>
        </Card>
      )}
      {steps && <>
        <Reasons reasons={reasons} rules={steps.rules} onShow={show} />
        <PromptChart why={steps} flagged={flagged} turn={view.turn} replaying={replay.on} onTurn={choose} />
        <Prompts why={steps} reasons={byTurn} view={view} onView={change} onTurn={choose} replaying={replay.on} box={box} jump={jump} />
      </>}
      {row.synced?.actions?.length ? <section><h3>{localeTag().startsWith('fr')?'Actions des outils':'Tool actions'}</h3>
        <ul>{row.synced.actions.map(a=><li key={a.group+':'+a.name}>{a.group} · {a.name} × {a.count.toLocaleString(localeTag())}{a.cost>0?' · '+formatMoney(a.cost):''}</li>)}</ul>
      </section> : null}
      {row.synced && <SharedConversation key={row.synced.id+row.synced.key} source={row.synced} />}
      {!row.synced && (!can || (why && !steps)) && <Card title={t('next.sess.noSteps')} hint={t(can ? 'next.sess.noSteps.none' : row.isSidechain ? 'next.sess.noSteps.helper' : 'next.sess.noSteps.tool', { tool: toolName(row.provider) })} />}
      <div className="cb-halves">
        <div>{room && <Room why={why} toolName={toolName(row.provider)} />}{pulls && <Pulls row={row} why={why} />}</div>
        <div><Facts row={row} rows={rows} why={why} results={results} workName={workName} onOpen={id => { const parents = rows.filter(one => one.sessionId === id), parent = parents.find(one => one.account === row.account) ?? parents[0]; if (parent) onOpen(sessionRowKey(parent)) }} /></div>
      </div>
    </>
  )
}

const NAMES = 3
const few = (names: string[]) => names.length > NAMES ? `${names.slice(0, NAMES).join(', ')} +${names.length - NAMES}` : names.join(', ')

function Head({ row, filters, toolName, work, results, unpriced, period, range, onBack, why, old, waiting, reasons, onReplay }: SessionPageProps & { why: SessionWhy | null; /** The steps are from before the last calls. */ old: boolean; /** The steps are still to come. */ waiting: boolean; reasons: Reason[]; onReplay?: () => void }) {
  const turns = why?.turns ?? [], number = (count: number) => count.toLocaleString(localeTag())
  const total = why ? why.cost + why.helperCost : row.cost, guess = isEstimatedCost(row.cost, row.estimatedCost)
  const paid = why && total > 0 ? { text: costText(total, isEstimatedCost(total, row.estimatedCost)) } : costOf(row, row.cost, unpriced)
  const prompts = why ? turns.length : ownPrompts(row), calls = why ? why.calls + sum(turns, turn => sum(turn.helpers, helper => helper.requests)) : row.calls
  const worked = workedIn(turns) ?? 0, all = why ? allOf(why) : null
  const tokens = all ? all.input + all.output + all.cacheRead + all.cacheWrite : allTokens(row)
  const outcome = outcomeOf(results, row), result = results && resultOf(results, row)
  const whole = why && dayKey(why.startedAt) !== null ? why : row, lasted = whole === row ? row.durationMs : Date.parse(whole.endedAt) - Date.parse(whole.startedAt)
  const start = dayKey(whole.startedAt), from = new Date(whole.startedAt), to = new Date(whole.endedAt), cache = cacheOf(row, why)
  const pulls = pullsOf(row, why)
  const someDays = range !== null || period !== 'lifetime'
  const partly = !old && listDiffers(row, why) && total > row.cost && someDays && t('next.sess.head.ofIt', { amount: costText(row.cost, guess), when: whenText(period, range, null) })
  const each = prompts > 1 && total > 0 && t('next.sess.head.each', { amount: costText(total / prompts, paid.text.startsWith('~')) })
  const line = [
    projectOf(row), toolName(row.provider), few(row.models),
    start === null ? t('next.sess.noDay') : lasted > 0 ? t(dayKey(whole.endedAt) === start ? 'next.sess.from' : 'next.sess.from.days', { day: longDay(start), from: clockText(from), to: clockText(to), end: longDay(dayKey(whole.endedAt) ?? start) }) : t('next.sess.at', { day: longDay(start), time: clockText(from) }),
    row.branches?.length ? t(row.branches.length === 1 ? 'next.sess.branch.one' : 'next.sess.branch.other', { names: few(row.branches) }) : '',
    pulls.length ? t(pulls.length === 1 ? 'next.sess.pull.one' : 'next.sess.pull.other', { names: few(pulls.map(pullName)) }) : '',
  ].filter(Boolean).join(', ')
  const chosen = filtersActive(filters) ? contributeRow(row, filters) : null
  const notes = [
    why?.goal && `${t(`sessions.why.goal.status.${why.goal.status}`)} ${why.goal.objective} (${[t('sessions.why.goal.active', { duration: formatStepDuration(why.goal.activeMs) }), why.goal.continuations > 0 ? t(`sessions.why.goal.continued.${why.goal.continuations === 1 ? 'one' : 'other'}`, { count: why.goal.continuations }) : ''].filter(Boolean).join(', ')})`,
    why?.backgroundCost !== undefined && t('next.sess.note.background', { amount: formatMoney(why.backgroundCost) }),
    !old && !partly && (listDiffers(row, why) ? t(total > row.cost ? 'next.sess.note.list.copied' : 'next.sess.note.list', { amount: costText(row.cost, guess) }) : why && ownPrompts(row) > turns.length && t('next.sess.note.prompts', { count: number(ownPrompts(row)) })),
    chosen && chosen.cost < row.cost - 0.005 && t('next.sess.note.chosen', { amount: costText(chosen.cost, guess) }),
    why?.forkedFrom && t('next.sess.note.forked', { id: why.forkedFrom.slice(0, 8) }),
    why?.copiedItems ? many('copied', why.copiedItems) : '',
    why?.detailsOmitted && t('next.sess.note.omitted'),
  ].filter(Boolean) as string[]
  const figures: Array<[name: string, value: React.ReactNode, under: React.ReactNode, asText?: string | false]> = [
    [t('next.sess.col.cost'), paid.text, 'hint' in paid && paid.hint ? paid.hint : waiting && someDays ? t('next.sess.head.waiting', { when: whenText(period, range, null) }) : partly ? <>{partly}{each && <p>{each}</p>}</> : each || t('next.sess.head.prices'), partly && [partly, each].filter(Boolean).join(', ')],
    [t('next.sess.col.turns'), number(prompts), many('head.calls', calls)],
    [t('next.sess.head.time'), lasted > 0 ? formatDuration(lasted) : t('next.over.unknown'), worked > 0 ? t('next.sess.head.worked', { time: formatDuration(Math.min(worked, lasted > 0 ? lasted : worked)) }) : t('next.sess.head.wall')],
    [t('next.sess.col.tokens'), tokensText(tokens), cache === null ? t('next.sess.head.noCache') : t('next.sess.head.cached', { share: percentText(cache / 100) })],
    [t('next.sess.col.result'), <span className="word">{outcome ? <OutcomeMark outcome={outcome} /> : t('next.sess.result.unchecked')}</span>, result
      ? <>{result.commitCount > 0 && outcome === 'committed' ? many('head.commits', result.commitCount) : result.state ? t(`next.sess.state.${result.state}`) : result.reason ? t(`next.sess.reason.${result.reason}`) : ''}{work.old && <p>{asOfText(work.at)}</p>}</>
      : <CheckButton check={work} />],
  ]
  const text = () => [
    `# ${nameOf(row, toolName)}`, '', line, '',
    ...figures.slice(0, 4).map(([name, value, under, asText]) => `- ${name}: ${value}${under ? ` (${asText || under})` : ''}`), `- ${t('next.sess.col.result')}: ${outcome ? t(`next.over.result.${outcome}`) : t('next.sess.result.unchecked')}`, ...notes.length ? ['', ...notes] : [],
    ...reasons.length ? ['', `## ${t('next.sess.why')}`, '', ...reasons.map(reason => `- ${[amountOf(reason), reason.title].filter(Boolean).join(': ')}. ${[reason.line, reason.share].filter(Boolean).join(' ')}${reason.turn === undefined ? '' : ` (${t('next.sess.nthPrompt', { n: reason.turn })})`}`)] : [],
    ...turns.length ? ['', `## ${t('next.sess.col.turns')}`, '', `| | ${t('next.sess.prompt')} | ${t('next.sess.col.cost')} | ${t('next.sess.head.time')} | ${t('next.sess.fact.calls.other')} |`, '|---|---|---|---|---|', ...turns.map(turn => `| ${turn.i} | ${textOf(turn).replace(/[|\n]+/g, ' ')} | ${paidText(turn)} | ${formatStepDuration(turn.wallMs)} | ${callsOf(turn)} |`)] : [],
  ].join('\n')
  // The row that was clicked is gone, and the keyboard would start over at the top of the window.
  const back = useRef<HTMLButtonElement>(null)
  useEffect(() => back.current?.focus({ preventScroll: true }), [])
  return (
    <section className="cb-tile">
      <p className="cb-back"><button ref={back} type="button" className="cb-link" onClick={onBack}><Icon name="back" />{t('next.sess.one.back')}</button></p>
      <div className="cb-title">
        <div><h2>{nameOf(row, toolName)}</h2><p className="cb-sub">{line}</p>{notes.map(note => <p key={note} className="cb-hint">{note}</p>)}</div>
        <div className="cb-acts"><Copy look="button" label={t('next.sess.copy')} text={text} />{onReplay && <button type="button" className="cb-button plain" onClick={onReplay}>{t('next.sess.play')}</button>}</div>
      </div>
      <dl ref={useRoom()} className="cb-figures" style={{ '--n': 5, '--first-3': 2, '--first-2': 2 }}>{figures.map(([name, value, under]) => <div key={name}><dt>{name}</dt><dd>{value}</dd><dd>{under}</dd></div>)}</dl>
    </section>
  )
}
