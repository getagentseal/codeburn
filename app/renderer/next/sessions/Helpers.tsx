import { useState } from 'react'

import { t } from '../../i18n'
import { formatMoney } from '../../lib/format'
import { at, context, formatStepDuration, tookOf, type ModelStep } from '../../lib/story'
import type { WhyAgent, WhyTurn } from '../../lib/types'
import { tokenKinds } from '../kinds'
import { percentText } from '../text'
import { Steps } from './Steps'
import { asTurn, costByAgent, fineMoney, helperName, HELPERS, helperTime, helperTree, lengthOf, many, rowsOf, stateOf, tokensText } from './why'

/** Helpers past these share the color of helpers in the chart. */
const COLORS = ['var(--series-2)', 'var(--series-3)', 'var(--series-4)']
const GROWN = 4

/** Who cost what in one prompt, and every helper from start to finish. */
export function Helpers({ turn, chosen, onChoose, open, onOpen, omitted }: { turn: WhyTurn; chosen: string | null; onChoose: (id: string | null) => void; open: string | null; onOpen: (key: string | null) => void; omitted: boolean }) {
  const total = turn.cost + turn.helperCost, by = costByAgent(turn), tree = helperTree(turn.helpers), length = lengthOf(turn, rowsOf(turn))
  const color = new Map(turn.helpers.map((helper, i) => [helper.id, COLORS[i] ?? HELPERS]))
  const share = (amount: number) => total > 0 ? percentText(amount / total) : ''
  const rows = [
    { id: 'main', name: t('next.sess.helpers.main'), amount: by.main, color: 'var(--series-1)' },
    ...turn.helpers.map(helper => ({ id: helper.id, name: helperName(helper), amount: by.helpers.get(helper.id) ?? 0, color: color.get(helper.id)! })),
    ...by.reports > 0 ? [{ id: 'reports', name: t('next.sess.helpers.reports'), amount: by.reports, color: 'var(--series-rest)' }] : [],
  ]
  const kinds = new Map<string, number>()
  for (const helper of turn.helpers) kinds.set(helper.agentType || t('next.sess.helper'), (kinds.get(helper.agentType || t('next.sess.helper')) ?? 0) + helper.cost)
  return (
    <div className="cb-helpers">
      <p className="cb-sub">{total > 0 ? many('helpers.cost', turn.helpers.length, { amount: fineMoney(turn.helperCost), share: share(turn.helperCost) }) : many('helpers', turn.helpers.length)}</p>
      {total > 0 && <><div className="cb-share big" aria-hidden="true">{rows.map(row => row.amount > 0 && <i key={row.id} className={row.id === 'reports' ? 'cb-hatch' : undefined} style={{ '--v': `${row.amount / total * 100}%`, '--c': row.color }} />)}</div>
      <dl className="cb-sums">
        {rows.map(row => <div key={row.id}><dt><i className={row.id === 'reports' ? 'cb-dot cb-hatch' : 'cb-dot'} style={{ '--c': row.color }} /><span>{row.name}</span></dt><dd>{row.id === 'reports' ? '~' : ''}{fineMoney(row.amount)} <span className="cb-sub">{share(row.amount)}</span></dd></div>)}
      </dl></>}
      {total > 0 && kinds.size > 1 && <p className="cb-hint">{t('next.sess.helpers.kinds', { list: [...kinds].map(([name, amount]) => `${name} ${fineMoney(amount)}`).join(', ') })}</p>}
      {tree.map(({ helper, depth }) => <Helper key={helper.id} turn={turn} helper={helper} inside={depth > 0} color={color.get(helper.id)!} length={length} shown={chosen === helper.id} onShow={() => onChoose(chosen === helper.id ? null : helper.id)} open={open} onOpen={onOpen} omitted={omitted} />)}
    </div>
  )
}

function Helper({ turn, helper, inside, color, length, shown, onShow, open, onOpen, omitted }: { turn: WhyTurn; helper: WhyAgent; inside: boolean; color: string; length: number; shown: boolean; onShow: () => void; open: string | null; onOpen: (key: string | null) => void; omitted: boolean }) {
  const [task, setTask] = useState(false), total = turn.cost + turn.helperCost
  const [from, to] = helperTime(turn, helper), started = at(turn.ts)
  const after = (iso: string | null) => Number.isFinite(at(iso) - started) ? t('next.sess.helpers.after', { time: formatStepDuration(Math.max(0, at(iso) - started)) }) : ''
  const calls = helper.steps.filter((step): step is ModelStep => step.kind === 'model'), first = calls[0], read = context(helper.tokens)
  const grown = calls.map(call => tokensText(context(call.tokens)))
  const paid = tokenKinds().flatMap(({ kind, name }) => helper.parts[kind] > 0 ? [`${name} ${fineMoney(helper.parts[kind])}`] : [])
  const state = stateOf(helper)
  const life: Array<[name: string, time: string, text: string | false]> = [
    ['handed', after(helper.delegatedAt), helper.taskTokensEst > 0 && t('next.sess.life.handed', { tokens: tokensText(helper.taskTokensEst) })],
    ['started', after(helper.firstCallAt), first ? t('next.sess.life.started', { tokens: tokensText(context(first.tokens)), saved: tokensText(first.tokens.cacheWrite) }) : helper.truncatedSteps ? '' : t('next.sess.life.noCall')],
    ['worked', after(helper.lastCallAt), [
      t('next.sess.life.worked', { calls: many('calls', helper.requests), commands: many('commands', helper.toolCalls), share: percentText(read > 0 ? helper.tokens.cacheRead / read : 0) }),
      grown.length > 1 ? t(grown.length > GROWN ? 'next.sess.life.grew.on' : 'next.sess.life.grew', { sizes: grown.slice(0, GROWN).join(', '), last: grown.at(-1)! }) : '',
    ].filter(Boolean).join(' ')],
    [helper.handedBackAt ? 'reported' : state === 'done' ? 'ended' : state, after(helper.handedBackAt ?? helper.lastCallAt), helper.handedBackAt
      ? t(helper.handedBackIn === null ? 'next.sess.life.report' : 'next.sess.life.report.read', { tokens: tokensText(helper.reportTokensEst), n: helper.handedBackIn ?? 0 })
      : t(`next.sess.life.${state}.text`)],
    ['cost', '', [paid.join(', '), helper.cacheSaving > 0 ? t('next.sess.life.saved', { amount: fineMoney(helper.cacheSaving) }) : ''].filter(Boolean).join('. ')],
  ]
  return (
    <div className={inside ? 'cb-helper in' : 'cb-helper'} data-helper={helper.id} tabIndex={-1} data-from={from} data-to={to}>
      <div className="cb-helper-head"><h4>{helperName(helper)}</h4><span className="cb-sub">{[helper.description && helper.agentType, helper.models.join(', ') || helper.model, t(`next.sess.helpers.${state}`, { time: formatStepDuration(tookOf(helper)) })].filter(Boolean).join(', ')}</span><b>{total > 0 ? formatMoney(helper.cost) : ''}</b></div>
      <span className="cb-lane"><i style={{ '--x': `${from / length * 100}%`, '--w': `${(to - from) / length * 100}%`, '--c': color }} /></span>
      <ol className="cb-life">
        {life.map(([name, time, text]) => text && (
          <li key={name}>
            <b>{t(`next.sess.life.${name}.name`)}</b><span className="cb-sub">{time}</span>
            <span>{text}{name === 'handed' && helper.task && <> <button type="button" className="cb-link" aria-expanded={task} onClick={() => setTask(!task)}>{t(task ? 'next.sess.life.task.hide' : 'next.sess.life.task')}</button>{task && <span className="cb-task">{helper.task}</span>}</>}</span>
          </li>
        ))}
      </ol>
      {!!helper.copiedItems && <p className="cb-hint">{many('copied', helper.copiedItems)}</p>}
      {!!helper.truncatedSteps && <p className="cb-hint">{many('steps.missing', helper.truncatedSteps)}</p>}
      {helper.steps.length > 0 && <button type="button" className="cb-link" aria-expanded={shown} onClick={onShow}>{shown ? t('next.sess.helpers.hide') : many('helpers.steps', helper.steps.length)}</button>}
      {shown && helper.steps.length > 0 && <div className="cb-own"><Steps turn={asTurn(turn, helper)} open={open} onOpen={onOpen} kind="all" query="" newest={false} of={`${helper.id}/`} omitted={omitted} /></div>}
    </div>
  )
}
