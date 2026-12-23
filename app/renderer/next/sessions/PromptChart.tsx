import { t } from '../../i18n'
import { tightTicks } from '../../lib/chartAxis'
import { formatMoney, moneyTicks } from '../../lib/format'
import { formatStepDuration } from '../../lib/story'
import type { SessionWhy } from '../../lib/types'
import { Columns, type Tick } from '../charts/Columns'
import { Segments } from '../frame/Segments'
import { Card } from '../overview/Card'
import { useKept } from '../place'
import { paidTip, textOf } from './Prompts'
import { costParts, paidText, sizeOf, sum, timeParts, tokensText } from './why'

const VIEWS = ['cost', 'time', 'size'] as const
type Shown = typeof VIEWS[number]
const STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 14_400, 28_800, 86_400].map(seconds => seconds * 1000)
const SAID = 90

const timeText = (ms: number) => ms === 0 ? '0' : ms < 60_000 ? `${ms / 1000}s` : ms < 3_600_000 ? `${ms / 60_000}m` : `${ms / 3_600_000}h`

export function timeTicks(top: number): Tick[] {
  const step = STEPS.find(one => top / one <= 4) ?? Math.ceil(top / 4 / 86_400_000) * 86_400_000
  return Array.from({ length: Math.max(1, Math.ceil(top / step)) + 1 }, (_, i) => ({ at: i * step, text: timeText(i * step) }))
}

/** Every prompt as a column. A click shows it below. */
export function PromptChart({ why, flagged, turn, replaying, onTurn }: { why: SessionWhy; flagged: ReadonlySet<number>; turn: number; replaying: boolean; onTurn: (turn: number) => void }) {
  const { turns } = why
  const sizes = turns.map(one => sizeOf(one))
  const views = VIEWS.filter(one => one === 'cost' ? turns.some(turn => turn.cost + turn.helperCost > 0) : one !== 'size' || sizes.some(size => size !== null))
  const [chosen, setView] = useKept<Shown>('prompts', 'cost')
  const view = views.includes(chosen) ? chosen : views[0]!
  const parts = view === 'cost' ? costParts(turns) : view === 'time' ? timeParts(turns) : [{ name: t('next.sess.chart.size'), color: 'var(--series-2)', hatched: false, values: sizes.map(size => size ?? 0) }]
  const sums = turns.map((one, i) => view === 'cost' ? one.cost + one.helperCost : view === 'time' ? one.wallMs : sizes[i] ?? 0)
  const amount = (value: number) => view === 'cost' ? formatMoney(value) : view === 'time' ? formatStepDuration(value) : t('next.sess.tokens', { tokens: tokensText(value) })
  const text = (i: number) => view === 'size' && sizes[i] === null ? t('next.over.unknown') : view === 'cost' ? paidText(turns[i]!) : amount(sums[i]!)
  const top = Math.max(...sums)
  const ticks = view === 'cost' ? moneyTicks(top) : view === 'time' ? timeTicks(top) : tightTicks(top).map(at => ({ at, text: tokensText(at) }))
  const flags = view === 'cost' && turns.some(one => flagged.has(one.i))
  return (
    <Card title={t(`next.sess.chart.${view}`)} className="cb-per-prompt" action={<Segments look="small" label={t('next.sess.chart.by')} value={view} onChange={setView} options={views.map(value => ({ value, label: t(`next.sess.chart.by.${value}`) }))} />}>
      <Columns
        label={t(`next.sess.chart.${view}`)} ticks={ticks} average={null} from="start" area={view === 'size'} colors={parts}
        columns={turns.map((one, i) => {
          const said = textOf(one), name = t('next.sess.nthPrompt', { n: one.i })
          return {
            key: one.i, values: parts.map(part => part.values[i]!), sum: sums[i]!, amount: '', tick: String(one.i), label: `${name}, ${text(i)}. ${flags && flagged.has(one.i) ? `${t('next.sess.chart.flag')}. ` : ''}${said}`,
            on: one.i === turn, unknown: view === 'size' && sizes[i] === null, flag: flags && flagged.has(one.i), pale: replaying && one.i > turn, onOpen: () => onTurn(one.i),
            tip: () => ({
              ...view === 'cost' ? paidTip(one) : { name, amount: text(i), lines: view === 'time' && parts.length > 1 ? parts.map(part => ({ name: part.name, amount: formatStepDuration(part.values[i]!), color: part.color, hatched: part.hatched })) : [] },
              note: said.length > SAID ? `${said.slice(0, SAID)}…` : said,
            }),
          }
        })}
      />
      {view === 'size' ? <p className="cb-hint">{t('next.sess.chart.size.why')}</p> : (
        <ul className="cb-legend">
          {parts.map(part => <li key={part.name}><i className={part.hatched ? 'cb-dot cb-hatch' : 'cb-dot'} style={{ '--c': part.color }} />{part.name}{part.hint && <span className="cb-sub"> {part.hint}</span>} <b>{amount(sum(part.values, value => value))}</b></li>)}
          {flags && <li className="cb-sub"><i className="cb-flag" />{t('next.sess.chart.flag')}</li>}
        </ul>
      )}
    </Card>
  )
}
