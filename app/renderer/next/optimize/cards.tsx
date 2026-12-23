import { useContext } from 'react'

import { localeTag, t } from '../../i18n'
import { formatCompact, formatCount, formatMoney } from '../../lib/format'
import { categoryFilters, modelFilters } from '../../lib/investigation'
import type { ActReportJson, MenubarPayload, OptimizeJsonReport } from '../../lib/types'
import { tipOn } from '../charts/Tip'
import { Segments } from '../frame/Segments'
import { amountText, keepPair } from '../compare/pair'
import { Card } from '../overview/Card'
import type { Ways } from '../overview/open'
import { useKept } from '../place'
import { dayKey } from '../sessions/rows'
import { costText, Guess, percentText, shortDay } from '../text'
import { CopyText } from './CopyText'
import { changedAgain, firstOf, type Fix, reworkOf, type ReworkBy, roughIn } from './story'

type Current = MenubarPayload['current']

const ROWS = 5
const whole = (count: number) => count.toLocaleString(localeTag())

export function ReworkCard({ current, ways }: { current: Current; ways: Ways }) {
  const { retryTax } = current, guess = useContext(Guess)
  const both = !!retryTax.byWork?.length
  const [chosen, setChosen] = useKept<ReworkBy>('rework', 'work')
  const by = both ? chosen : 'model'
  const { rows, rest } = reworkOf(retryTax, by)
  const shown = firstOf(rows, ROWS)
  const others = rest + rows.slice(shown.length).reduce((sum, row) => sum + row.cost, 0)
  const counted = rows.some(row => row.edits !== undefined), title = t('next.optimize.rework.title', { amount: costText(retryTax.totalUSD, guess) })
  return (
    <Card title={title} hint={t('next.optimize.rework.hint')}>
      {both && <div className="cb-optimize-tabs"><Segments look="small" label={t('next.optimize.rework.by')} value={by} onChange={setChosen} options={(['work', 'model'] as const).map(value => ({ value, label: t(`next.over.split.${value}`) }))} /></div>}
      <table className="cb-table cb-optimize-rework" aria-label={title}>
        <thead><tr><th>{t(`next.over.split.${by}`)}</th>{counted && <th className="r">{t('next.optimize.rework.redone')}</th>}<th className="r">{t('next.over.cost')}</th></tr></thead>
        <tbody>
          {shown.map(row => (
            <tr key={row.key}>
              <td><button type="button" className="cb-named" onClick={() => ways.sessions(by === 'work' ? categoryFilters(row.key) : modelFilters([row.name]))} {...tipOn(() => ({ name: row.name, amount: costText(row.cost, guess), note: t('next.over.itsSessions') }))}><b className="cb-cut">{row.name}</b></button></td>
              {counted && <td className="r cb-sub">{row.edits === undefined ? '' : t('next.optimize.rework.of', { redone: whole(row.redone ?? 0), all: whole(row.edits) })}</td>}
              <td className="r">{amountText(row.cost, guess)}</td>
            </tr>
          ))}
          {others >= 0.005 && <tr><td className="cb-sub">{t('next.over.other')}</td>{counted && <td />}<td className="r">{costText(others, guess)}</td></tr>}
        </tbody>
      </table>
      {!!current.unpricedModels?.length && <p className="cb-hint cb-below">{t('next.optimize.rework.unpriced')}</p>}
    </Card>
  )
}

/** `act` is undefined while it is read, and null when it could not be. */
export function FixesCard({ fixes, act }: { fixes: Fix[]; act: ActReportJson | null | undefined }) {
  const [all, setAll] = useKept('fixes.all', false)
  const saved = act?.totals?.realizedCostUSD ?? 0
  const most = Math.max(...fixes.map(fix => Math.max(fix.expected, fix.saved ?? 0)))
  if (!fixes.length) return <Card className="cb-optimize-alone" title={t('next.optimize.fixes.none')} hint={t('next.optimize.fixes.none.hint')} />
  const shown = all ? fixes : firstOf(fixes, ROWS), judged = fixes.some(fix => fix.saved !== null)
  const reading = act === undefined && fixes.some(fix => fix.state === 'pending')
  const title = reading || judged || fixes.some(fix => fix.state === 'compared') ? 'title' : fixes.some(fix => ['young', 'waiting', 'pending'].includes(fix.state)) ? 'young' : 'nothing'
  return (
    <Card title={saved >= 0.005 ? t('next.optimize.fixes.saved', { amount: formatMoney(saved) }) : t(`next.optimize.fixes.${title}`)} hint={judged ? t(roughIn(fixes) ? 'next.optimize.fixes.rough' : 'next.optimize.fixes.hint') : undefined}>
      <div className="cb-list fold cb-optimize-fixes" style={{ '--cols': 'minmax(0, 1fr) minmax(90px, 160px) max-content', '--fold': 'minmax(0, 1fr) max-content' }}>
        {shown.map(fix => {
          const day = dayKey(fix.at), kind = t(`next.optimize.fixed.${fix.kind}`), named = kind !== `next.optimize.fixed.${fix.kind}`
          return (
            <div key={fix.id} className="cb-row">
              <span>
                <b>{named ? kind : fix.text ?? fix.kind}</b>
                <small>{[day && shortDay(day), !(reading && fix.state === 'pending') && t(`next.optimize.fix.${fix.state}`), fix.few && t('next.optimize.fix.few')].filter(Boolean).join(', ')}</small>
                {named && fix.text && <small className="cb-cut" lang="en">{fix.text}</small>}
              </span>
              <span className="pic">
                {fix.saved !== null && most > 0 && (
                  <span className="cb-joint" aria-hidden="true" style={{ '--x': `${Math.min(fix.saved, fix.expected) / most * 100}%`, '--w': `${Math.abs(fix.expected - fix.saved) / most * 100}%` }}>
                    <i className="way" /><i className="was" style={{ '--x': `${fix.expected / most * 100}%` }} /><i className="is" style={{ '--x': `${fix.saved / most * 100}%` }} />
                  </span>
                )}
                {fix.saved !== null ? <small className="r">{t('next.optimize.fix.of', { saved: formatCompact(fix.saved), expected: formatCompact(fix.expected) })}</small>
                  : fix.state !== 'pending' && <small>{fix.clean ? t('next.optimize.fix.compared.clean', { before: percentText(fix.clean[0]), after: percentText(fix.clean[1]) }) : t(`next.optimize.fix.${fix.state}.why`)}</small>}
              </span>
              {fix.state === 'undone' ? <span /> : <CopyText look="link" label={t('next.optimize.fix.undo')} text={fix.undo} tip={() => ({ name: fix.undo, note: t('next.optimize.step.safe.command') })} />}
            </div>
          )
        })}
      </div>
      {shown.length < fixes.length && <p className="cb-hint cb-optimize-rest"><button type="button" className="cb-link" onClick={() => setAll(true)}>{t('next.optimize.more', { count: whole(fixes.length - shown.length) })}</button></p>}
      {judged && <ul className="cb-legend"><li><i className="cb-was" />{t('next.optimize.fixes.expected')}</li><li><i className="cb-is" />{t('next.optimize.fixes.since')}</li></ul>}
      {act === null && <p className="cb-hint cb-below" role="status">{t('next.optimize.fixes.failed')}</p>}
    </Card>
  )
}

export function FilesCard({ files }: { files: NonNullable<OptimizeJsonReport['topReworkedFiles']> }) {
  const [all, setAll] = useKept('files.all', false)
  const again = changedAgain(files), top = again[0]
  if (!top) return null
  const shown = all ? again : firstOf(again, ROWS)
  const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1)
  const several = new Set(again.map(file => file.project)).size > 1, across = top.sessions > 1
  /** The folder says more than the project for a file outside of it, and its end more than its start. */
  const placeOf = ({ path, project }: typeof top) => {
    const folders = path.split('/').slice(0, -1), outside = /^(~|[A-Za-z]:)?$/.test(folders[0] ?? 'inside')
    const folder = folders.length > 3 ? `…/${folders.slice(-2).join('/')}` : folders.join('/')
    return [several && !outside && project, folder].filter(Boolean).join(', ')
  }
  return (
    <Card title={across && top.sessions > (again[1]?.sessions ?? 0) ? t('next.optimize.files.top', { name: nameOf(top.path), sessions: formatCount(top.sessions, 'session') }) : t('next.optimize.files.title')} hint={t(across ? 'next.optimize.files.hint' : 'next.optimize.files.hint.each')}>
      <table className="cb-table" aria-label={t('next.optimize.files.title')}>
        <thead><tr><th>{t('next.optimize.files.file')}</th>{across && <th className="r">{t('next.optimize.files.sessions')}</th>}<th className="r">{t('next.optimize.files.edits')}</th></tr></thead>
        <tbody>
          {shown.map((file, i) => (
            <tr key={`${i} ${file.path}`}>
              <td title={file.path}><b className="cb-cut">{nameOf(file.path)}</b>{placeOf(file) && <p className="cb-hint cb-cut">{placeOf(file)}</p>}</td>
              {across && <td className="r">{whole(file.sessions)}</td>}
              <td className="r">{whole(file.edits)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {shown.length < again.length && <p className="cb-hint cb-optimize-rest"><button type="button" className="cb-link" onClick={() => setAll(true)}>{t('next.optimize.more', { count: whole(again.length - shown.length) })}</button></p>}
    </Card>
  )
}

export function CheaperCard({ routing, ways }: { routing: Current['routingWaste']; ways: Ways }) {
  const rows = routing.byModel.filter(row => row.savingsUSD >= 0.005), guess = useContext(Guess)
  if (!rows.length) return null
  const most = Math.max(...rows.map(row => row.actualUSD)), model = routing.baselineModel
  return (
    <Card title={t('next.optimize.cheaper.title', { model, amount: amountText(routing.baselineCostPerEdit, guess) })} hint={t('next.optimize.cheaper.hint')} action={<button type="button" className="cb-link" onClick={() => { keepPair({ a: rows[0]!.name, b: model }); ways.go('compare') }}>{t('next.over.models.compare')}</button>}>
      <div className="cb-list fold" style={{ '--cols': 'minmax(0, 1fr) minmax(80px, 150px) max-content max-content', '--fold': 'minmax(0, 1fr) max-content max-content' }}>
        <p className="cb-cols"><span>{t('next.over.split.model')}</span><span className="pic" /><span className="r">{t('next.optimize.cheaper.was')}</span><span className="r">{t('next.optimize.cheaper.would')}</span></p>
        {rows.map(row => (
          <div key={row.name} className="cb-row">
            <span><b className="cb-cut">{row.name}</b><small>{t('next.optimize.cheaper.each', { prompts: formatCount(row.editTurns, 'prompt'), amount: amountText(row.costPerEdit, guess) })}</small></span>
            <span className="pic"><span className="cb-joint" aria-hidden="true" style={{ '--x': `${row.counterfactualUSD / most * 100}%`, '--w': `${(row.actualUSD - row.counterfactualUSD) / most * 100}%` }}><i className="way" /><i className="was" style={{ '--x': `${row.actualUSD / most * 100}%` }} /><i className="is" /></span></span>
            <span className="r">{costText(row.actualUSD, guess)}</span>
            <b className="r">~{formatMoney(row.counterfactualUSD)}</b>
          </div>
        ))}
      </div>
      <ul className="cb-legend"><li><i className="cb-was" />{t('next.optimize.cheaper.cost')}</li><li><i className="cb-is" />{t('next.optimize.cheaper.price', { model })}</li></ul>
      <p className="cb-hint cb-below">{t('next.optimize.cheaper.guess')}</p>
    </Card>
  )
}
