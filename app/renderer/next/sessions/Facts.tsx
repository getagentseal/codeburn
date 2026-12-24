import type { ReactNode } from 'react'

import { buildBreakdowns } from '../../components/SessionDrawer'
import { localeTag, t } from '../../i18n'
import { formatMoney, isEstimatedCost } from '../../lib/format'
import { codeburn } from '../../lib/ipc'
import { formatStepDuration } from '../../lib/story'
import type { SessionDrillRow, SessionRow, SessionWhy } from '../../lib/types'
import { tokenKinds } from '../kinds'
import { Card } from '../overview/Card'
import { percentText, plainDay, shortDay } from '../text'
import { pullName } from './chips'
import { Copy } from './Copy'
import { projectOf, resultOf, type Results, typicalIn } from './rows'
import { allOf, cacheOf, fineMoney, helperName, listDiffers, many, roomOf, sum, tokensText, type Used, usedIn } from './why'

/** What the tools that say what fills a conversation call its parts. */
const ROOM_COLORS: Record<string, string> = { conversation: 'var(--series-1)', summarized_conversation: 'var(--series-2)', system_prompt: 'var(--series-4)', tools: 'var(--series-5)', mcp: 'var(--series-5)', rules: 'var(--series-3)', skills: 'var(--series-3)', subagents: 'var(--series-2)' }
const MOST = 12
const HELPERS_SHOWN = 20

export const hasRoom = (why: SessionWhy) => why.context ? why.context.used > 0 : roomOf(why) !== null

/** How full the conversation was at the last call. */
export function Room({ why, toolName }: { why: SessionWhy; toolName: string }) {
  const told = why.context, own = told ? null : roomOf(why)
  if (!told?.used && !own) return null
  const used = told?.used || own!.used, window = told?.window ?? null
  const parts = told
    ? told.parts.map(part => ({ id: part.id, name: part.id in ROOM_COLORS ? t(`next.sess.room.part.${part.id}`) : part.label, tokens: part.tokens, color: ROOM_COLORS[part.id] ?? 'var(--series-rest)' }))
    : own!.start === null ? [] : [{ id: 'start', name: t('next.sess.room.start'), tokens: own!.start, color: 'var(--series-4)' }, { id: 'since', name: t('next.sess.room.since'), tokens: used - own!.start, color: 'var(--series-1)' }]
  const room = Math.max(window ?? 0, used)
  return (
    <Card title={window ? t('next.sess.room.share', { share: percentText(used / window) }) : t('next.sess.room.held', { tokens: tokensText(used) })} hint={window ? t('next.sess.room.of', { used: tokensText(used), window: tokensText(window) }) : [t('next.sess.room.last'), own?.shortened ? many('room.shortened', own.shortened) : ''].filter(Boolean).join(' ')}>
      {parts.length > 0 && <>
        <div className={window ? 'cb-share big room' : 'cb-share big'} aria-hidden="true">{parts.map(part => part.tokens > 0 && <i key={part.id} style={{ '--v': `${part.tokens / room * 100}%`, '--c': part.color }} />)}</div>
        <dl className="cb-sums">{parts.map(part => part.tokens > 0 && <div key={part.id}><dt><i className="cb-dot" style={{ '--c': part.color }} /><span>{part.name}</span></dt><dd>{tokensText(part.tokens)}{told && <> <span className="cb-sub">{percentText(part.tokens / used)}</span></>}</dd></div>)}</dl>
      </>}
      {(!told || parts.length === 0) && <p className="cb-hint">{t('next.sess.room.total', { tool: toolName })}</p>}
    </Card>
  )
}

const listText = (list: Used, name = (key: string) => key) => list.length > MOST
  ? [...list.slice(0, MOST).map(([key, count]) => `${name(key)} ${count}`), t('next.sess.fact.others', { count: list.length - MOST })].join(', ')
  : list.map(([key, count]) => `${name(key)} ${count}`).join(', ')

export function Facts({ row, rows, why, results, workName, onOpen, half }: { row: SessionDrillRow; rows: SessionRow[]; why: SessionWhy | null; results: Results | null; workName: (key: string) => string; onOpen: (key: string) => void; half: boolean }) {
  const split = buildBreakdowns(row), used = why && usedIn(why), found = results && resultOf(results, row)
  const tokens = why ? allOf(why) : { input: row.inputTokens, output: row.outputTokens, cacheRead: row.cacheReadTokens, cacheWrite: row.cacheWriteTokens }
  const typical = row.cost > 0 ? typicalIn(rows, row) : null, times = typical ? row.cost / typical : 0
  const hint = !typical ? undefined : t(times > 1.15 ? 'next.sess.typical.more' : times < 0.85 ? 'next.sess.typical.less' : 'next.sess.typical.same', { times: (times < 10 ? Math.round(times * 10) / 10 : Math.round(times)).toLocaleString(localeTag()), project: projectOf(row), amount: formatMoney(typical) })
  const amount = (cost: number) => `${isEstimatedCost(row.cost, row.estimatedCost) ? '~' : ''}${fineMoney(cost)}`
  const money = (list: Array<{ label: string; cost: number }>, most = MOST) => {
    const paid = list.filter(entry => entry.cost > 0), rest = paid.slice(most)
    return [...paid.slice(0, most).map(entry => `${entry.label} ${amount(entry.cost)}`), ...rest.length ? [`${t('next.sess.fact.others', { count: rest.length })} ${amount(sum(rest, entry => entry.cost))}`] : []].join(', ')
  }
  const paid = sum(split.categories, entry => entry.cost), names = new Map<string, string>(tokenKinds().map(({ kind, name }) => [kind, name]))
  const part = listDiffers(row, why), models = why && (part || !split.models.length) ? modelsOf(why) : split.models
  const cache = cacheOf(row, why)
  const helpers = [...row.subagents ?? []].sort((a, b) => b.cost - a.cost), sent = why ? why.turns.flatMap(turn => turn.helpers) : []
  // The id of one that went on in a forked session ends in that session's.
  const told = new Map(sent.map(helper => [helper.id, helperName(helper)]))
  const nameOf = (helper: SessionRow) => helper.title || helper.opening || told.get(helper.sessionId.split('@')[0]!) || ''
  const named = helpers.filter(helper => helper.cost > 0 && nameOf(helper)), nameless = helpers.filter(helper => !nameOf(helper))
  const lines: Array<[key: string, text: ReactNode]> = [
    ['work', split.categories.map(entry => paid > 0 ? `${workName(entry.key)} ${t('next.sess.stood.cost', { amount: amount(entry.cost), share: percentText(entry.cost / paid) })}` : workName(entry.key)).join(', ')],
    ['input', t('next.sess.tokens', { tokens: tokensText(tokens.input) })],
    ['cacheWrite', tokens.cacheWrite > 0 && t('next.sess.tokens', { tokens: tokensText(tokens.cacheWrite) })],
    ['cacheRead', tokens.cacheRead > 0 && `${t('next.sess.tokens', { tokens: tokensText(tokens.cacheRead) })}${cache === null ? '' : `, ${t('next.sess.fact.ofInput', { share: percentText(cache / 100) })}`}`],
    ['output', t('next.sess.tokens', { tokens: tokensText(tokens.output) })],
    ['commands', used && listText(used.commands)],
    ['models', money(models) || (row.models.length > 1 && row.models.join(', '))],
    ['branches', money(split.branches)],
    ['days', split.days.length > 1 && money([...split.days].sort((a, b) => a.key < b.key ? -1 : 1).map(entry => ({ label: shortDay(entry.key), cost: entry.cost })))],
    ['helpers', helpers.length > 0 ? (named.length > 0 ? money([...named, ...nameless].map(helper => ({ label: nameOf(helper), cost: helper.cost })), Math.min(HELPERS_SHOWN, named.length)) : helpers[0]!.cost > 0 && many('fact.helpers.sum', helpers.length, { amount: amount(sum(helpers, helper => helper.cost)) })) || many('helpers', helpers.length) : why && sent.length > 0 && many('fact.helpers.sum', sent.length, { amount: amount(why.helperCost) })],
    ['skills', used && listText(used.skills)],
    ['servers', used && listText(used.servers)],
    ['firstEdit', used?.firstEdit != null && t('next.sess.fact.after', { time: formatStepDuration(used.firstEdit) })],
    ['saved', row.savingsUSD > 0 && t('next.sess.fact.saved.text', { amount: formatMoney(row.savingsUSD) })],
    ['account', row.identity?.label],
    ['folder', <code>{why?.project || row.project}</code>],
    ['file', row.retained ? t('next.sess.gone.hint', { day: plainDay(row.retained.since) }) : ''],
    ['result', found?.reason && t(`next.sess.reason.${found.reason}`)],
    ['id', <><code>{row.sessionId}</code> <Copy look="link" label={t('next.sess.copy.short')} text={() => row.sessionId} /></>],
    ['parent', row.isSidechain && row.parentSessionId && (rows.some(one => one.sessionId === row.parentSessionId) ? <button type="button" className="cb-link" onClick={() => onOpen(row.parentSessionId!)}>{row.parentSessionId.slice(0, 18)}</button> : <code>{row.parentSessionId.slice(0, 18)}</code>)],
  ]
  return (
    <Card wide={half ? 'three' : undefined} title={t('next.sess.facts')} hint={part ? t('next.sess.facts.part', { amount: formatMoney(row.cost) }) : hint}>
      <dl className="cb-terms">{lines.map(([key, text]) => text && <div key={key}><dt>{names.get(key) ?? t(`next.sess.fact.${key}.name`)}</dt><dd>{text}</dd></div>)}</dl>
    </Card>
  )
}

function modelsOf(why: SessionWhy): Array<{ label: string; cost: number }> {
  const all = new Map(why.models.map(({ model, cost }) => [model, cost]))
  for (const helper of why.turns.flatMap(turn => turn.helpers)) all.set(helper.model, (all.get(helper.model) ?? 0) + helper.cost)
  return [...all].map(([label, cost]) => ({ label, cost })).sort((a, b) => b.cost - a.cost)
}

export const pullsOf = (row: SessionDrillRow, why: SessionWhy | null) => [...new Set([...row.contributions?.segments.flatMap(segment => segment.prs) ?? [], ...why?.prWork?.opened.map(pull => pull.url) ?? []])]

/** What of the session went into pull requests, which ones it opened, and what reviews cost. */
export function Pulls({ row, why }: { row: SessionDrillRow; why: SessionWhy | null }) {
  const { prs, unattributedPrCost } = buildBreakdowns(row), work = why?.prWork
  const urls = pullsOf(row, why)
  const loose = prs.length > 0 && unattributedPrCost >= 0.005 ? unattributedPrCost : 0
  return (
    <Card title={t('next.sess.pulls')} hint={work && work.reviewCost > 0 ? t('next.sess.pulls.reviews', { amount: formatMoney(work.reviewCost) }) : undefined}>
      <div className="cb-list" style={{ '--cols': 'minmax(0, 1fr) max-content max-content' }}>
        {urls.map(url => {
          const pull = prs.find(one => one.url === url), opened = work?.opened.find(one => one.url === url)
          const after = !opened || opened.followUpRounds === null ? '' : opened.followUpRounds === 0 ? t('next.sess.pulls.quiet') : `${many('pulls.rounds', opened.followUpRounds)}, ${many('pulls.pushes', opened.followUpPushes)}`
          return <div key={url} className="cb-row"><div><b className="cb-cut">{pullName(url)}</b><small className="cb-hint">{[opened && t('next.sess.pulls.opened'), after].filter(Boolean).join('. ')}</small></div><b>{pull ? `${pull.approx ? '~' : ''}${fineMoney(pull.cost)}` : ''}</b><button type="button" className="cb-link" onClick={() => void codeburn.openExternal(url)}>{t('next.sess.pulls.open')}</button></div>
        })}
        {work?.reviewRuns.map(run => <div key={run.helperId} className="cb-row"><div><b className="cb-cut">{run.description || t('next.sess.pulls.review')}</b><small className="cb-hint">{[t('next.sess.pulls.review'), run.models.join(', '), run.pr !== null && `#${run.pr}`].filter(Boolean).join(', ')}</small></div><b>{fineMoney(run.cost)}</b><span /></div>)}
        {loose > 0 && <div className="cb-row"><b>{t('next.sess.pulls.loose')}</b><b>{fineMoney(loose)}</b><span /></div>}
      </div>
    </Card>
  )
}
