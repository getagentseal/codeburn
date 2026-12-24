import { Fragment, useLayoutEffect, type RefObject } from 'react'

import { t } from '../../i18n'
import { formatStepDuration, offset, storyMarkdown, storyOf } from '../../lib/story'
import type { SessionWhy, WhyTurn } from '../../lib/types'
import { useBeside } from '../Beside'
import { tipOn, type TipText } from '../charts/Tip'
import { Segments } from '../frame/Segments'
import { KIND_COLORS, kindName, tokenKinds } from '../kinds'
import { clockText } from '../text'
import { Copy } from '../Copy'
import { Helpers } from './Helpers'
import { Shortened, Steps, type StepKind } from './Steps'
import { callsOf, fineMoney, HELPERS, many, paidText, sizeOf, standoutsOf, sum, tokensText, type Reason } from './why'

export type View = {
  /** The number of the prompt that is shown. */
  turn: number
  step: string | null
  look: 'steps' | 'helpers' | 'story'
  helper: string | null
  kind: StepKind
  query: string
  newest: boolean
  /** Only prompts there is a reason to look at. */
  worth: boolean
}

/** Empty when no time was recorded. */
export const timeAt = (turn: WhyTurn) => Date.parse(turn.ts) > 0 ? clockText(new Date(turn.ts)) : ''
export const textOf = (turn: WhyTurn) => turn.prompt.text || t('next.sess.prompt.empty')

/** Whatever is unusual about how a prompt came in or ran. */
function tagsOf(turn: WhyTurn): string[] {
  return [
    turn.prompt.kind !== 'text' ? t(`next.sess.prompt.${turn.prompt.kind}`) : '', turn.mode ? t(`sessions.why.prompts.mode.${turn.mode}`) : '',
    turn.attempts !== undefined ? t('next.sess.prompt.attempts', { count: turn.attempts }) : '',
  ].filter(Boolean)
}

/** What a prompt was paid for, with the tokens. */
export function paidTip(turn: WhyTurn): TipText {
  return {
    name: t('next.sess.nthPrompt', { n: turn.i }), amount: paidText(turn),
    lines: [
      ...tokenKinds().map(({ kind, name, color }) => ({ name: t('next.sess.kind.tokens', { kind: name, tokens: tokensText(turn.tokens[kind]) }), amount: fineMoney(turn.parts[kind]), color })),
      ...turn.parts.webSearch > 0 ? [{ name: kindName('web'), amount: fineMoney(turn.parts.webSearch), color: KIND_COLORS.web }] : [],
      ...turn.helperCost > 0 ? [{ name: t('next.sess.kind.helpers'), amount: fineMoney(turn.helperCost), color: HELPERS }] : [],
    ],
  }
}

export function Prompts({ why, reasons, view, onView, onTurn, replaying, box, jump }: {
  why: SessionWhy
  reasons: ReadonlyMap<number, Reason[]>
  view: View
  onView: (change: Partial<View>) => void
  onTurn: (turn: number) => void
  replaying: boolean
  box: RefObject<HTMLDivElement | null>
  /** Set when something elsewhere on the page opened a step, which must then be on screen. */
  jump: RefObject<boolean>
}) {
  const turn = why.turns.find(one => one.i === view.turn) ?? why.turns[0]!
  const worth = view.worth && reasons.size > 0
  const [tile, beside] = useBeside()

  useLayoutEffect(() => {
    if (box.current) box.current.scrollTop = 0
    const row = tile.current!.querySelector<HTMLElement>('[aria-current]'), room = tile.current!.querySelector<HTMLElement>('.cb-prompt-list')!
    if (!row) return
    const top = row.getBoundingClientRect().top - room.getBoundingClientRect().top
    if (top < 0 || top + row.offsetHeight > room.clientHeight / (beside ? 1 : 2)) room.scrollTop += top - room.clientHeight / 3
  }, [turn.i])
  useLayoutEffect(() => {
    if (!jump.current) return
    jump.current = false
    const [mark, name] = view.look === 'helpers' ? ['helper', view.helper] : ['step', view.step]
    const at = name === null ? null : [...box.current?.querySelectorAll<HTMLElement>(`[data-${mark}]`) ?? []].find(row => row.dataset[mark] === name)
    const target = at ?? box.current
    const calm = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    target?.scrollIntoView?.({ block: at && mark === 'step' ? 'center' : 'start', behavior: calm ? 'auto' : 'smooth' })
    target?.focus({ preventScroll: true })
  })

  const details = (
    <div ref={box} className={beside ? 'cb-one cb-detail' : 'cb-in cb-detail'} tabIndex={-1} aria-label={t('next.sess.nthPrompt', { n: turn.i })} role="region">
      <Detail key={turn.i} turn={turn} why={why} reasons={reasons.get(turn.i) ?? []} view={view} onView={onView} onStep={k => { jump.current = true; onView({ look: 'steps', kind: 'all', query: '', step: String(k) }) }} onHelper={helper => { jump.current = true; onView({ look: 'helpers', helper }) }} />
    </div>
  )
  return (
    <section ref={tile} className={beside ? 'cb-tile cb-prompts cb-beside long' : 'cb-tile cb-prompts'} aria-label={t('next.sess.prompts')}>
      <div className="cb-prompt-list">
        <Segments look="small" label={t('next.sess.prompts.which')} value={worth ? 'worth' : 'all'} onChange={value => onView({ worth: value === 'worth' })} options={[
          { value: 'all', label: t('next.sess.prompts.all', { count: why.turns.length }) },
          { value: 'worth', label: t('next.sess.prompts.worth', { count: reasons.size }), off: reasons.size ? undefined : t('next.sess.prompts.noWorth') },
        ]} />
        {why.turns.map(one => {
          const its = reasons.get(one.i), words = [...new Set(its?.map(reason => reason.word))], open = one.i === turn.i && !beside
          return (!worth || its || open) && <Fragment key={one.i}>
            <button type="button" className={`cb-prompt${its ? ' worth' : ''}${replaying && one.i > turn.i ? ' later' : ''}`} aria-current={one.i === turn.i || undefined} onClick={() => onTurn(one.i)}>
              <i>{one.i}</i><span className="cb-two">{textOf(one)}</span><b>{paidText(one)}</b>
              <small><span>{[timeAt(one), formatStepDuration(one.wallMs)].filter(Boolean).join(', ')}</span><span className="cb-cut">{[...words.slice(0, 2), ...words.length > 2 ? [`+${words.length - 2}`] : [], ...tagsOf(one)].join(', ')}</span></small>
            </button>
            {open && details}
          </Fragment>
        })}
      </div>
      {beside && details}
    </section>
  )
}

function Detail({ turn, why, reasons, view, onView, onStep, onHelper }: { turn: WhyTurn; why: SessionWhy; reasons: Reason[]; view: View; onView: (change: Partial<View>) => void; onStep: (k: number) => void; onHelper: (id: string) => void }) {
  const look = view.look === 'helpers' && turn.helpers.length === 0 ? 'steps' : view.look
  const size = sizeOf(turn), calls = callsOf(turn), paid = paidText(turn)
  const story = look === 'story' ? storyOf(turn, why.rules.idleMs, 'next.sess') : null
  const steps = turn.steps.length + sum(turn.helpers, helper => helper.steps.length) > 0
  return (
    <>
      <p className="cb-sub">{[t(timeAt(turn) ? 'next.sess.prompt.where' : 'next.sess.prompt.of', { n: turn.i, count: why.turns.length, time: timeAt(turn) }), ...tagsOf(turn)].join(', ')}</p>
      <h3 className="cb-h">{textOf(turn)}</h3>
      <p className="cb-facts">
        <span tabIndex={0} {...tipOn(() => paidTip(turn))}><b>{paid}</b>{/\d/.test(paid) && ` ${t('next.sess.fact.cost')}`}</span>
        <span><b>{formatStepDuration(turn.wallMs)}</b> {t('next.sess.fact.time')}</span>
        <span><b>{calls}</b> {t(calls === 1 ? 'next.sess.fact.calls.one' : 'next.sess.fact.calls.other')}</span>
        {size !== null && <span><b>{tokensText(size)}</b> {t('next.sess.fact.size')}</span>}
      </p>
      {reasons.length > 0 && (
        <ul className="cb-worth">
          {reasons.map(reason => <li key={reason.id}><b>{reason.title}</b><span>{amountOf(reason)}</span>{reason.line && <p>{reason.line}</p>}{reason.more.map((line, i) => <p key={i}>{line}</p>)}</li>)}
        </ul>
      )}
      {steps && (
        <div className="cb-tools">
          <Segments look="tabs" label={t('next.sess.look')} value={look} onChange={value => onView({ look: value })} options={[
            { value: 'steps', label: t('next.sess.look.steps') }, ...turn.helpers.length ? [{ value: 'helpers' as const, label: t('next.sess.look.helpers', { count: turn.helpers.length }) }] : [], { value: 'story', label: t('next.sess.look.story') },
          ]} />
          {look === 'steps' && <>
            <Segments look="small" label={t('next.sess.steps.which')} value={view.kind} onChange={kind => onView({ kind })} options={(['all', 'model', 'tools'] as const).map(value => ({ value, label: t(`next.sess.steps.${value}`) }))} />
            <input type="search" className="cb-field" aria-label={t('next.sess.steps.filter')} placeholder={t('next.sess.steps.filter')} value={view.query} onChange={event => onView({ query: event.target.value })} />
            <button type="button" className="cb-link" onClick={() => onView({ newest: !view.newest })}>{t(view.newest ? 'next.sess.steps.oldest' : 'next.sess.steps.newest')}</button>
          </>}
          {story && <Copy look="link" label={t('next.sess.copy')} text={() => storyMarkdown(story)} />}
        </div>
      )}
      {!!turn.truncatedSteps && <p className="cb-hint">{many('steps.missing', turn.truncatedSteps)}</p>}
      {look === 'steps' && <>
        <Standouts turn={turn} onStep={onStep} />
        <Shortened turn={turn} />
        <Steps turn={turn} open={view.step} onOpen={step => onView({ step })} onHelper={onHelper} kind={view.kind} query={view.query} newest={view.newest} omitted={why.detailsOmitted} />
      </>}
      {look === 'helpers' && <Helpers turn={turn} chosen={view.helper} onChoose={helper => onView({ helper })} open={view.step} onOpen={step => onView({ step })} omitted={why.detailsOmitted} />}
      {story && <>
        <ol className="cb-story">
          {story.lines.map((line, i) => <li key={i}><span className="cb-sub">{offset(line.at)}</span>{line.step === undefined ? <p>{line.text}</p> : <button type="button" onClick={() => onStep(line.step!)}>{line.text}</button>}</li>)}
        </ol>
        <p className="cb-hint">{t('next.sess.story.source')}</p>
      </>}
    </>
  )
}

export function amountOf(reason: Reason): string {
  if (reason.amount === null) return reason.time === undefined ? '' : formatStepDuration(reason.time)
  return `${reason.guess ? '~' : ''}${fineMoney(reason.amount)}`
}

function Standouts({ turn, onStep }: { turn: WhyTurn; onStep: (k: number) => void }) {
  const list = standoutsOf(turn)
  if (!list.length) return null
  return (
    <div className="cb-stood">
      {list.map(line => <button key={line.key} type="button" onClick={() => onStep(line.k)}><span>{t(`next.sess.stood.${line.key}`)}</span><b className={line.alert && 'cb-alert'}>{line.value}</b><small className="cb-cut">{line.note}</small></button>)}
    </div>
  )
}
