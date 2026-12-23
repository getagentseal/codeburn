import { useState } from 'react'

import { t } from '../../i18n'
import { added, context, formatStepDuration, requestsOf, span, toolName, type ModelStep, type ToolStep } from '../../lib/story'
import type { WhyStep, WhyTurn } from '../../lib/types'
import { KIND_COLORS, kindName } from '../kinds'
import { percentText } from '../text'
import { fineMoney, helperName, HELPERS, lengthOf, many, paidKinds, rowsOf, stateOf, sum, tokensText, VERBS, type StepRow } from './why'

const SHOWN = 300

const verbOf = (step: ToolStep) => { const verb = step.label && VERBS[step.name.toLowerCase()]; return verb ? t(`next.sess.did.${verb}`) : t('next.sess.did.used', { tool: toolName(step) }) }

function costText(step: ModelStep): string {
  if (step.basis === 'unpriced') return t('next.sess.unpriced')
  if (step.basis === 'included') return t('next.sess.included')
  return `${step.basis === 'estimated' ? '~' : ''}${fineMoney(step.cost)}`
}

export type StepKind = 'all' | 'model' | 'tools'

function matches(row: StepRow, words: string[], kind: StepKind): boolean {
  if (kind !== 'all' && (kind === 'model') !== (row.step?.kind === 'model')) return false
  if (!words.length) return true
  const { step, helper } = row
  const text = (helper ? [helperName(helper), helper.agentType, ...helper.models, t('next.sess.helper')] : step.kind === 'model' ? [step.model, t('next.sess.step.model', { model: step.model, tokens: '' })] : [verbOf(step), step.name, step.label, step.isError ? t('next.sess.step.failed') : '']).join('\n').toLowerCase()
  return words.every(word => text.includes(word))
}

export function Steps({ turn, open, onOpen, onHelper, kind, query, newest, of = '', omitted }: {
  turn: WhyTurn
  /** The session was too large to send every detail. */
  omitted: boolean
  open: string | null
  onOpen: (key: string | null) => void
  onHelper?: (id: string) => void
  kind: StepKind
  query: string
  newest: boolean
  /** The helper these steps belong to, in front of their keys. */
  of?: string
}) {
  const [most, setMost] = useState(SHOWN)
  const rows = rowsOf(turn), length = lengthOf(turn, rows), calls = new Map(requestsOf(turn).map(call => [call.k, call.n])), words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const found = rows.filter(row => matches(row, words, kind))
  if (newest) found.reverse()
  const count = Math.max(most, found.findIndex(row => of + row.key === open) + 1)
  if (!rows.length) return turn.truncatedSteps ? null : <p className="cb-empty">{t('next.sess.steps.none')}</p>
  return (
    <div className="cb-steps">
      <div className="cb-step head"><span>{t('next.sess.steps.step')}</span><div><span>0s</span><span>{formatStepDuration(length / 2)}</span><span>{formatStepDuration(length)}</span></div><span>{t('next.sess.steps.time')}</span><span>{t('next.sess.col.cost')}</span></div>
      {found.slice(0, count).map(row => <Row key={row.key} row={row} length={length} id={of + row.key} open={open === of + row.key} onOpen={onOpen} onHelper={onHelper} last={row.k === turn.steps.length - 1} n={calls.size > 1 ? calls.get(row.k ?? -1) : undefined} omitted={omitted} />)}
      {found.length === 0 && <p className="cb-empty">{t('next.sess.steps.noMatch')}</p>}
      {found.length > count && <p className="cb-further"><button type="button" className="cb-link" onClick={() => setMost(count + SHOWN)}>{t('next.sess.rest', { count: Math.min(SHOWN, found.length - count) })}</button></p>}
    </div>
  )
}

function Row({ row, length, id, open, onOpen, onHelper, last, n, omitted }: { row: StepRow; length: number; id: string; open: boolean; onOpen: (key: string | null) => void; onHelper?: (id: string) => void; last: boolean; n?: number; omitted: boolean }) {
  const { step, helper, from, to } = row
  const color = helper ? HELPERS : step.kind === 'model' ? 'var(--series-1)' : 'var(--series-2)'
  const lane = <span className="cb-lane"><i style={{ '--x': `${from / length * 100}%`, '--w': `${(to - from) / length * 100}%`, '--c': color }} /></span>
  if (helper) {
    const failed = !!step?.isError
    return (
      <>
      <button type="button" className={row.inside ? 'cb-step in' : 'cb-step'} aria-expanded={failed ? open : undefined} data-step={step && id} data-from={from} data-to={to} onClick={() => failed ? onOpen(open ? null : id) : onHelper?.(helper.id)}>
        <span className="cb-did"><span>{t('next.sess.did.helper')}</span><span className="cb-cut">{helperName(helper)}</span>{failed ? <span className="cb-alert">{t('next.sess.step.failed')}</span> : helper.state !== 'done' && <span className="cb-sub">{t(`next.sess.state.${stateOf(helper)}`)}</span>}</span>
        {lane}<span className="cb-sub">{formatStepDuration(to - from)}</span><span>{fineMoney(helper.cost)}</span>
      </button>
      {failed && open && <div className="cb-inside"><Used step={step} omitted={omitted} /><p><button type="button" className="cb-link" onClick={() => onHelper?.(helper.id)}>{t('next.sess.used.toHelper')}</button></p></div>}
      </>
    )
  }
  const failed = step.kind === 'model' ? step.failure !== undefined : step.isError
  return (
    <>
      <button type="button" className="cb-step" aria-expanded={open} data-step={id} data-from={from} data-to={to} onClick={() => onOpen(open ? null : id)}>
        <span className="cb-did">
          {step.kind === 'model' ? <><span className="cb-cut">{t('next.sess.step.model', { model: step.model, tokens: tokensText(step.tokens.output) })}</span>{n !== undefined && <span className="cb-sub">{t('next.sess.nth', { n })}</span>}</> : <><span>{verbOf(step)}</span>{step.label && <code className="cb-cut">{step.label}</code>}</>}
          {failed && <span className="cb-alert">{t('next.sess.step.failed')}</span>}
        </span>
        {lane}<span className="cb-sub">{formatStepDuration(to - from)}</span><span>{step.kind === 'model' ? costText(step) : ''}</span>
      </button>
      {open && <div className="cb-inside">{step.kind === 'model' ? <Call step={step} last={last} /> : <Used step={step} omitted={omitted} />}</div>}
    </>
  )
}

function Call({ step, last }: { step: ModelStep; last: boolean }) {
  const read = context(step.tokens), time = formatStepDuration(span(step)), asked = step.toolCalls ?? 0
  const share = step.cachedPct != null ? step.cachedPct / 100 : read > 0 ? step.tokens.cacheRead / read : null
  const known = step.basis !== 'unpriced' && step.basis !== 'included'
  const rows = [...paidKinds().map(({ kind, ...one }) => ({ ...one, tokens: step.tokens[kind], cost: step.parts[kind] })), ...step.parts.webSearch > 0 ? [{ name: kindName('web'), hint: undefined, color: KIND_COLORS.web, tokens: null, cost: step.parts.webSearch }] : []]
  return (
    <>
      <p>
        {step.failure ? t('next.sess.call.failed', { model: step.model, time, reason: t(`next.sess.call.reason.${step.failure === 'API error' ? 'error' : step.failure}`) }) : asked > 0 ? many('call.asked', asked, { model: step.model, time }) : t(step.answer || last ? 'next.sess.call.answer' : 'next.sess.call.none', { model: step.model, time })}
        {share !== null && ` ${t('next.sess.call.cache', { share: percentText(share) })}`}
      </p>
      <table className="cb-paid" aria-label={t('next.sess.paid')}>
        <thead><tr><th>{t('next.sess.paid')}</th><th>{t('next.sess.col.tokens')}</th><th>{t('next.sess.col.cost')}</th></tr></thead>
        <tbody>
          {rows.map(row => <tr key={row.name}><td><i className="cb-dot" style={{ '--c': row.color }} /> {row.name}{row.hint && <small className="cb-sub"> {row.hint}</small>}</td><td>{row.tokens === null ? '' : tokensText(row.tokens)}</td><td>{known ? fineMoney(row.cost) : ''}</td></tr>)}
          <tr><td>{t('next.sess.total')}</td><td>{tokensText(sum(rows, row => row.tokens ?? 0))}</td><td>{costText(step)}</td></tr>
        </tbody>
      </table>
    </>
  )
}

const lineKind = (line: string) => line.startsWith('@@') || line.startsWith('… ') ? 'dim' : line.startsWith('+') ? 'add' : line.startsWith('-') ? 'gone' : undefined

function Text({ text, diff, cause, end }: { text: string; diff?: boolean; cause?: string | null; end?: boolean }) {
  return (
    <div className="cb-code">
      <pre tabIndex={0} ref={box => { if (box && end) { const at = box.querySelector<HTMLElement>('.cause'); box.scrollTop = at ? Math.max(0, at.offsetTop - box.offsetTop - 48) : box.scrollHeight } }}>
        {text.split('\n').map((line, i) => <span key={i} className={cause && line.trim() === cause ? 'cause' : diff ? lineKind(line) : undefined}>{line || ' '}</span>)}
      </pre>
    </div>
  )
}

/** A command, a file or anything else that was used, with what came back. */
function Used({ step, omitted }: { step: ToolStep; omitted: boolean }) {
  const { detail, error, parallel } = step, verb = VERBS[step.name.toLowerCase()], tokens = added(step), cause = error?.cause
  const failed = error && (error.exitCode !== null || cause) && <p className="cb-alert">{[error.exitCode !== null ? t('next.sess.why.failed.code', { code: error.exitCode }) : '', cause ?? ''].filter(Boolean).join(' ')}</p>
  const after = (tokens > 0 || parallel) && <p className="cb-hint">{[tokens > 0 ? t('next.sess.used.added', { tokens: tokensText(tokens) }) : '', parallel ? t('next.sess.used.together', { index: parallel.index, of: parallel.of }) : ''].filter(Boolean).join(' ')}</p>
  if (!detail) return <>{step.label && <p><code>{step.label}</code></p>}{failed}<p className="cb-hint">{t(omitted ? 'next.sess.used.omitted' : 'next.sess.used.unknown')}</p>{after}</>
  const output = (name: string) => <><p className="cb-hint">{t(name)}</p>{detail.output ? <Text text={detail.output} cause={cause} end /> : <p className="cb-hint">{t('next.sess.used.nothing')}</p>}</>
  if (detail.helper) return <><p>{many('used.helper', detail.helper.calls, { name: helperName(detail.helper), models: detail.helper.models.join(', '), amount: fineMoney(detail.helper.cost) })}</p>{failed}{after}</>
  if (detail.command !== undefined) return <>{detail.description && <p>{detail.description}</p>}{failed}<Text text={detail.command} />{output('next.sess.used.output')}{after}</>
  if (detail.diff !== undefined || verb === 'edited' || verb === 'wrote') {
    return (
      <>
        <p><code>{detail.path ?? step.label}</code></p>{failed}
        {verb === 'wrote' && detail.lines !== undefined && <p className="cb-hint">{many('used.new', detail.lines)}</p>}
        {detail.diff && <Text text={detail.diff} diff />}{detail.output && <Text text={detail.output} cause={cause} end />}{after}
      </>
    )
  }
  if (verb === 'read' && detail.input === undefined) {
    return <><p><code>{detail.path ?? step.label}</code></p>{failed}{detail.lines !== undefined && <p className="cb-hint">{many('used.lines', detail.lines)}</p>}{detail.output && <Text text={detail.output} cause={cause} end />}{after}</>
  }
  return <>{failed}{detail.input && <><p className="cb-hint">{t('next.sess.used.input')}</p><Text text={detail.input} /></>}{output('next.sess.used.result')}{after}</>
}

/** Where the conversation was shortened, with its size before and after when both are known. */
export function Shortened({ turn }: { turn: WhyTurn }) {
  const calls = turn.steps.filter((step): step is Extract<WhyStep, { kind: 'model' }> => step.kind === 'model')
  return (turn.compactions ?? []).map(iso => {
    const ms = Date.parse(iso) - Date.parse(turn.ts), before = calls.filter(call => call.end <= ms).at(-1), after = calls.find(call => call.start >= ms)
    return <p key={iso} className="cb-hint">{before && after ? t('next.sess.shortened.sized', { from: tokensText(context(before.tokens)), to: tokensText(context(after.tokens)) }) : t('next.sess.shortened')}</p>
  })
}
