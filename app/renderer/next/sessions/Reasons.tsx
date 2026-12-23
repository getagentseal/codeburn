import { t } from '../../i18n'
import { formatStepDuration } from '../../lib/story'
import type { WhyRules } from '../../lib/types'
import { Card } from '../overview/Card'
import { percentText } from '../text'
import { amountOf } from './Prompts'
import { LITTLE_CACHE, many, tokensText, type Reason } from './why'

export const FIRST = 3

/** The biggest reasons for what a session cost, then everything else that stood out. */
export function Reasons({ reasons, rules, onShow }: { reasons: Reason[]; rules: WhyRules; onShow: (reason: Reason) => void }) {
  const paid = reasons.filter(reason => reason.amount !== null).slice(0, FIRST)
  // With no cost to name, it heads the card.
  const head = paid.length ? undefined : reasons.find(reason => reason.id === 'cache'), rest = reasons.filter(reason => reason !== head && !paid.includes(reason))
  const row = (reason: Reason) => (
    <div key={reason.id} className="cb-reason">
      <b>{amountOf(reason)}</b>
      <div><b>{reason.title}</b>{(reason.line || reason.share) && <p className="cb-hint">{[reason.share && reason.line ? reason.line.replace(/[^.。!?]$/, '$&.') : reason.line, reason.share].filter(Boolean).join(' ')}</p>}</div>
      {reason.turn !== undefined && <button type="button" className="cb-link" onClick={() => onShow(reason)}>{t('next.sess.why.show', { n: reason.turn })}</button>}
    </div>
  )
  const share = (value: number) => percentText(value), seconds = (ms: number) => formatStepDuration(ms)
  const rule: Array<[name: string, text: string]> = [
    ['hotspot', t('next.sess.rule.hotspot', { top: share(rules.hotspotTopShare), times: rules.hotspotMedianX, min: share(rules.hotspotMinShare) })],
    ['helpers', t('next.sess.rule.helpers', { share: share(rules.helperShare) })],
    ['coordination', t('next.sess.rule.coordination', { share: share(rules.coordinationToolShare), calls: rules.coordinationMinCalls })],
    ['reread', t('next.sess.rule.reread', { share: share(rules.rereadShare), calls: rules.rereadMinCalls })],
    ['cache', t('next.sess.rule.cache', { share: share(LITTLE_CACHE.share), calls: LITTLE_CACHE.calls, tokens: tokensText(LITTLE_CACHE.tokens) })],
    ['carry', t('next.sess.rule.carry', { tokens: tokensText(rules.carryTokens) })],
    ['prefix', t('next.sess.rule.prefix', { tokens: tokensText(rules.prefixTokens) })],
    ['failed', t('next.sess.rule.failed')],
    ['time', t('next.sess.rule.time', { idle: seconds(rules.idleMs), slow: seconds(rules.slowCallMs) })],
    ['alt', t('next.sess.rule.alt')],
    ['prices', t('next.sess.rule.prices')],
  ]
  return (
    <Card title={head ? head.title : t(paid.length ? 'next.sess.why' : 'next.sess.why.none')} hint={head ? head.line : paid.length ? many('why.hint', paid.length) : rest.length ? many('why.few', rest.length) : t('next.sess.why.none.hint')} className="cb-reasons">
      {paid.map(row)}
      {!paid.length && rest.map(row)}
      {paid.length > 0 && rest.length > 0 && <details className="cb-more"><summary>{many('why.more', rest.length)}</summary>{rest.map(row)}</details>}
      <details className="cb-more"><summary>{t('next.sess.rules')}</summary><dl className="cb-terms">{rule.map(([name, text]) => <div key={name}><dt>{t(`next.sess.rule.${name}.name`)}</dt><dd>{text}</dd></div>)}</dl></details>
    </Card>
  )
}
