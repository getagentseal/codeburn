import { Fragment } from 'react'

import { localeTag, t } from '../../i18n'
import { formatCount } from '../../lib/format'
import { prFilters } from '../../lib/investigation'
import { codeburn } from '../../lib/ipc'
import { dayOf, rangeText } from '../frame/dates'
import { Icon } from '../icons'
import { kindOfWork } from '../names'
import type { Ways } from '../overview/open'
import { useKept } from '../place'
import { clockText, percentText } from '../text'
import { costText, isGuess, moneyText, otherWork, splitOf, storyOf, titleOf, type Happened, type Pull, type Worked } from './rules'
import { many } from '../sessions/why'
import { counted, dayKeyOf, stateSentence } from './words'

export const PARTS = [['building', 'var(--series-1)'], ['review', 'var(--series-2)'], ['after', 'var(--series-3)']] as const
const KINDS = 5
/** What the command line tool calls the cost it has no prompts for. */
const NO_PROMPTS = 'Legacy estimate (no per-turn detail)'

/** What one pull request cost, in which sessions, and what happened when. */
export function One({ pull, id, lines, head, unpriced, ways }: { pull: Pull; id: { repo: string; number: string }; /** How much of the story is there at first. */ lines: number; /** Not needed right under its row. */ head: boolean; unpriced: readonly string[]; ways: Ways }) {
  const name = titleOf(pull), cost = costText(pull), split = cost.words ? null : splitOf(pull)
  const github = pull.url.startsWith('https://github.com/')
  return (
    <div className="cb-pulls-one" role="region" aria-label={`${id.repo} ${id.number}`.trim()}>
      <div>
        {head && <h3 tabIndex={-1}>{id.repo} {id.number}</h3>}
        {head && name && <p className="cb-two" dir="auto">{name}</p>}
        <p className="cb-hint">{stateSentence(pull)}</p>
        {split?.reviewed && <span className="cb-share big" aria-hidden="true">{PARTS.map(([part, color]) => split[part] > 0 && <i key={part} style={{ '--v': `${split[part] / pull.cost * 100}%`, '--c': color }} />)}</span>}
        <dl className="cb-sums">
          {split?.reviewed && PARTS.map(([part, color]) => <div key={part}><dt><i className="cb-dot" style={{ '--c': color }} />{t(`next.pulls.split.${part}`)}</dt><dd>{split[part] > 0 ? moneyText(split[part], isGuess(pull)) : <span className="cb-sub">{t(pull.approx ? 'next.pulls.after.unknown' : 'next.pulls.after.nothing')}</span>}</dd></div>)}
          <div><dt>{t('next.pulls.one.all', { sessions: formatCount(pull.sessions, 'session') })}</dt><dd>{cost.words ? <span className="cb-sub">{cost.text}</span> : <b>{cost.text}</b>}</dd></div>
        </dl>
        {!cost.words && (!split?.reviewed || pull.approx) && <p className="cb-hint">{t(pull.approx ? split ? 'next.pulls.one.part' : 'next.pulls.one.even' : split ? 'next.pulls.one.unreviewed' : 'next.pulls.one.noSplit')}</p>}
      </div>
      <Story pull={pull} lines={lines} ways={ways} />
      <div>
        <Terms pull={pull} unpriced={unpriced} />
        <p className="cb-pulls-acts">
          <button type="button" className="cb-button plain" onClick={() => void codeburn.openExternal(pull.url)}><Icon name="outside" />{t(github ? 'next.pulls.one.github' : 'next.pulls.one.browser')}</button>
          <button type="button" className="cb-link" onClick={() => ways.sessions(prFilters(pull.url))}>{t('next.pulls.one.sessions')}</button>
        </p>
      </div>
    </div>
  )
}

function Story({ pull, lines, ways }: { pull: Pull; lines: number; ways: Ways }) {
  const [all, setAll] = useKept(`pull.${pull.url}.all`, false)
  const story = storyOf(pull), shown = all ? story : story.slice(0, lines)
  if (!story.length) return <div />
  let day: string | null | undefined
  return (
    <div>
      <ol className="cb-pulls-story">
        {shown.map((entry, i) => {
          const key = dayKeyOf(entry.at), first = key !== day
          day = key
          return (
            <Fragment key={i}>
              {first && <li className="day">{key ? dayText(key) : t('next.over.unknown')}</li>}
              <li className={entry.kind === 'session' ? 'work' : undefined}>
                <time>{key ? clockText(new Date(entry.at)) : ''}</time>
                {entry.kind === 'session' ? <Session entry={entry} ways={ways} /> : <span>{happenedText(entry)}</span>}
              </li>
            </Fragment>
          )
        })}
      </ol>
      {story.length > lines && <p><button type="button" className="cb-link" onClick={() => setAll(!all)}>{all ? t('next.pulls.fewer') : t('next.pulls.one.whole', { count: story.length.toLocaleString(localeTag()) })}</button></p>}
    </div>
  )
}

const dayText = (key: string) => dayOf(key).toLocaleDateString(localeTag(), { weekday: 'short', month: 'short', day: 'numeric', ...(key.startsWith(`${new Date().getFullYear()}`) ? {} : { year: 'numeric' }) })

function Session({ entry, ways }: { entry: Worked; ways: Ways }) {
  const name = entry.name ?? t('next.over.sessions.untitled'), { open } = entry
  return (
    <>
      <span>
        {open ? <button type="button" className="cb-link cb-cut" dir="auto" onClick={() => ways.sessions(open.filters, open.key)}>{name}</button> : <span className="cb-cut" dir="auto">{name}</span>}
        <small>{[t(`next.pulls.why.${entry.reason}`), entry.helpers > 0 && many('helpers', entry.helpers)].filter(Boolean).join(', ')}</small>
      </span>
      <b>{entry.cost > 0 ? moneyText(entry.cost) : ''}</b>
    </>
  )
}

function happenedText(entry: Happened): string {
  if (entry.kind === 'round') return t('next.pulls.happened.round', { count: entry.n })
  if (entry.kind === 'review') return entry.model ? t('next.pulls.happened.review', { model: entry.model }) : t('next.pulls.happened.review.plain')
  if (entry.kind === 'yours') return t(`next.pulls.happened.yours.${entry.verdict === 'approve' || entry.verdict === 'request-changes' ? entry.verdict : 'review'}`)
  return t(`next.pulls.happened.${entry.kind}`)
}

function Terms({ pull, unpriced }: { pull: Pull; unpriced: readonly string[] }) {
  const { followUpRounds: rounds, reviewRuns: reviews, categories = [], models = [] } = pull
  const helpers = pull.runList?.filter(run => run.kind === 'subagent').length ?? 0, other = otherWork(pull)
  const agents = reviews?.filter(run => run.kind === 'agent') ?? [], yours = (reviews?.length ?? 0) - agents.length
  const by = [...new Set(agents.flatMap(run => run.model ?? []))].join(', ')
  const from = dayKeyOf(pull.firstStarted), to = dayKeyOf(pull.lastEnded)
  const priceless = pull.cost > 0 ? models.filter(model => unpriced.includes(model)) : []
  const known = categories.filter(kind => kind.name !== NO_PROMPTS), kinds = known.slice(0, KINDS).map(kind => [kindOfWork(kind.name), kind.cost] as const)
  const rest = pull.cost - kinds.reduce((sum, [, cost]) => sum + cost, 0)
  const terms = [
    pull.oneShot !== undefined && ['rounds', rounds == null ? t('next.pulls.rounds.untracked') : pull.oneShot === null ? counted('rounds.yours', rounds) : rounds === 0 ? t('next.pulls.rounds.nothing') : `${counted('rounds', rounds)}, ${counted('pushes', pull.followUpPushes ?? rounds)}`],
    reviews && ['reviews', reviews.length === 0 ? t('next.pulls.after.unseen') : [agents.length > 0 && (by ? counted('reviews.by', agents.length, { models: by }) : counted('reviews', agents.length)), yours > 0 && counted('reviews.yours', yours)].filter(Boolean).join(', ')],
    other > 0 && ['other', t('next.pulls.other', { amount: moneyText(other) })],
    pull.linkEvidence === 'pr-link-only' && ['tie', t('next.pulls.tie')],
    priceless.length > 0 && ['price', t('next.pulls.priceless', { models: priceless.join(', ') })],
  ].filter(Boolean) as Term[]
  const more = [
    from && to && ['when', rangeText({ from, to })],
    ['work', [helpers > 0 && many('helpers', helpers), formatCount(pull.calls, 'call')].filter(Boolean).join(', ')],
    models.length > 0 && ['models', models.join(', ')],
    kinds.length > 0 && pull.cost > 0 && ['kinds', [...kinds, ...(rest > pull.cost / 200 ? [[t('next.pulls.kinds.rest'), rest] as const] : [])].map(([name, cost]) => t('next.pulls.kinds.one', { name, share: percentText(cost / pull.cost) })).join(', ')],
  ].filter(Boolean) as Term[]
  return (
    <>
      <TermList terms={terms} />
      <details className="cb-more"><summary>{t('next.pulls.one.more')}</summary><TermList terms={more} /></details>
    </>
  )
}

type Term = [name: string, text: string]
const TermList = ({ terms }: { terms: Term[] }) => terms.length > 0 && <dl className="cb-terms">{terms.map(([term, text]) => <div key={term}><dt>{t(`next.pulls.term.${term}`)}</dt><dd>{text}</dd></div>)}</dl>
