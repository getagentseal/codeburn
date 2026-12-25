/// What could cost less, what CodeBurn can change about it, and what earlier changes saved.

import { FINDINGS_KEY } from '../data/data.js'
import { compact, dateOf, dayMonth } from '../draw/numbers.js'
import { chip, list, panel, scrolledText } from '../draw/parts.js'
import type { Area } from '../draw/screen.js'
import { wrap } from '../draw/text.js'
import type { Tone } from '../draw/theme.js'
import type { AppliedVerdict } from '../../act/types.js'
import type { OptimizeJsonReport } from '../../optimize.js'
import { type Context, waiting, WIDTH } from '../panels/context.js'
import { FINDINGS_LIST } from '../state.js'

export const FINDING_TEXT = 'finding-text'
type Finding = OptimizeJsonReport['findings'][number]
type Fixed = NonNullable<OptimizeJsonReport['appliedFixes']>[number]

const KINDS: Record<Finding['class'], [string, Tone]> = { fix: ['can fix', 'green'], nudge: ['habit', 'sub'], keep: ['maybe fine', 'sub'] }
const VERDICTS: Record<AppliedVerdict, [string, Tone]> = { worked: ['worked', 'green'], partial: ['helped a little', 'amber'], 'no-effect': ['no effect', 'amber'], pending: ['not measured yet', 'sub'] }
const FIXED_HEIGHT = 5

export function chosenFinding({ state, data }: Pick<Context, 'state' | 'data'>): Finding | null {
  const findings = data.findings?.findings ?? []
  return findings.find(finding => finding.id === state.finding) ?? findings[0] ?? null
}

export function optimizePage(ctx: Context, area: Area): void {
  const { screen, state, data } = ctx, report = data.findings
  if (!report) { waiting(ctx, panel(screen, { ...area, h: Math.min(4, area.h) }, 'violet', { title: 'Worth a look' }), FINDINGS_KEY); return }
  const { findings, summary, appliedFixes = [] } = report, chosen = chosenFinding(ctx)
  if (!chosen) {
    const room = panel(screen, { ...area, h: Math.min(4, area.h) }, 'violet', { title: 'Nothing to fix' })
    screen.put(room.x, room.y, screen.cut('CodeBurn found nothing to save in the last 30 days.', room.w), 'sub')
    if (appliedFixes.length && area.h >= 8) fixedPanel(ctx, { ...area, y: area.y + 4, h: Math.min(area.h - 4, appliedFixes.length + 2) })
    return
  }
  const beside = area.w >= WIDTH.roomy, wanted = Math.max(findings.length + 3, textHeight(ctx, chosen, area.w - Math.floor(area.w * 0.6) - 4) + 6)
  const height = beside ? Math.min(area.h, wanted) : area.h, below = appliedFixes.length > 0 && area.h - height >= FIXED_HEIGHT
  const table = beside ? { ...area, w: Math.floor(area.w * 0.6), h: height } : { ...area, h: Math.max(3, Math.min(findings.length + 2, height - 9)) }
  const most = Math.max(...findings.map(finding => finding.estimatedSavingsUSD), 0.01)
  const room = panel(screen, table, 'violet', {
    title: `${data.money.full(summary.potentialSavingsCostUSD)} worth a look`, note: `setup score ${Math.round(summary.healthScore)} of 100`,
    foot: appliedFixes.length && !below ? `${appliedFixes.length} fixed earlier` : '', footOpen: { action: { do: 'open', overlay: { kind: 'fixed' } }, tip: 'What earlier fixes saved' },
  })
  list(screen, room, findings, {
    id: FINDINGS_LIST, scroll: state.scroll[FINDINGS_LIST] ?? 0, barRoom: 12, nameRoom: 26, bar: finding => finding.estimatedSavingsUSD / most,
    columns: [
      { text: finding => KINDS[finding.class][0], tone: finding => KINDS[finding.class][1], leaves: 1 },
      { text: finding => savedText(ctx, finding), tone: 'gold' },
    ],
    name: finding => finding.title, rowId: finding => finding.id, chosen: finding => finding === chosen,
    open: finding => ({ action: { do: 'finding', id: finding.id }, tip: finding.title }),
  })
  findingDetails(ctx, beside ? { ...area, x: area.x + table.w, w: area.w - table.w, h: height } : { ...area, y: area.y + table.h, h: height - table.h }, chosen)
  if (below) fixedPanel(ctx, { ...area, y: area.y + height, h: Math.min(area.h - height, appliedFixes.length + 2) })
}

const savedText = ({ data }: Context, { basis, estimatedSavingsUSD: saved }: Finding): string => (basis === 'estimated' && saved >= 0.005 ? '~' : '') + data.money.full(saved)

export const fixAction = (finding: Finding): { action: { do: 'effect'; effect: { run: 'applyFix'; finding: string } }; tip: string } =>
  ({ action: { do: 'effect', effect: { run: 'applyFix', finding: finding.id } }, tip: 'Shows the change and asks first' })

function findingDetails(ctx: Context, area: Area, finding: Finding): void {
  const { screen, state } = ctx, better = finding.trend === 'improving'
  const room = panel(screen, area, 'violet', { title: screen.cut(finding.title, area.w - (better ? 24 : 6)), note: better ? 'getting better' : '', noteTone: 'green' })
  const canFix = finding.class === 'fix'
  const above = room.h >= 6 ? 2 : 0
  if (above) screen.put(screen.put(room.x, room.y, savedText(ctx, finding), 'gold', { bold: true }) + 1, room.y, finding.class === 'keep' ? 'extra in 30 days, maybe worth it' : 'could be saved in 30 days', 'sub')
  scrolledText(screen, { ...room, y: room.y + above, h: room.h - above - (canFix ? room.h >= 8 ? 2 : 1 : 0) }, FINDING_TEXT, state.scroll[FINDING_TEXT] ?? 0, findingText(ctx, finding))
  if (canFix) chip(screen, room.x, room.y + room.h - 1, 'Fix it', fixAction(finding), { accent: 'violet' })
}

const NAME_ROOM = 40, LISTED = /(:|;) ([^;:]+?)\/([\w.-]{8,})(?: on ([\d-]{10}))?(?=:| \()/g
/// The sessions a finding lists as project/id, each on a line of its own and by the name it has everywhere else.
function withNames({ screen, data }: Context, explanation: string): string[] {
  const sessions = Object.values(data.periods).flatMap(period => period?.sessionList ?? [])
  const nameOf = (project: string, id: string): string => sessions.find(session => session.id === id)?.title ?? `${project} ${id.slice(0, 8)}`
  if (explanation.search(LISTED) < 0) return [explanation]
  return explanation
    .replace(/(?:; \+(\d+) more)?\. (?=[A-Z])/, (_, more?: string) => `${more ? `\nand ${more} more` : ''}\n\n`)
    .replace(LISTED, (_, mark: string, project: string, id: string, day?: string) => `${mark === ':' ? ':' : ''}\n${screen.cut(nameOf(project, id), NAME_ROOM)}${day ? `, ${dayMonth(dateOf(day))}` : ''}`).split('\n')
}

function findingText(ctx: Context, { explanation, fix }: Finding): Array<{ text: string; tone: Tone }> {
  const lines = (fix.type === 'file-content' ? `${fix.path}\n${fix.content}` : fix.text).split('\n')
  return [...withNames(ctx, explanation).map(text => ({ text, tone: 'ink' as const })), { text: '', tone: 'ink' }, { text: `${fix.label.replace(/[:.]?\s*$/, '')}:`, tone: 'sub' }, ...lines.map(text => ({ text, tone: 'amber' as const }))]
}
const textHeight = (ctx: Context, finding: Finding, width: number): number => findingText(ctx, finding).reduce((sum, { text }) => sum + wrap(text, width).length, 0)

const FIXED_LIST = 'fixed'
const fixedName = ({ findingId, kind }: Fixed): string => { const words = (findingId ?? kind).replace(/-/g, ' '); return words[0]!.toUpperCase() + words.slice(1) }

export function fixedPanel(ctx: Context, area: Area, options: { box?: boolean } = {}): void {
  const { screen, state, data } = ctx, fixes = data.findings?.appliedFixes ?? []
  const room = panel(screen, area, 'green', options.box
    ? { title: 'Fixed earlier', surface: 'chip', note: 'close x', noteOpen: { action: { do: 'close' }, tip: 'Close' } }
    : { title: 'Fixed earlier', note: area.w >= 60 ? 'measured afterwards, each can be undone' : '' })
  const saved = (fix: Fixed): string => fix.verdict === 'pending' ? '' : `${compact(Math.max(0, fix.realizedTokens))} tokens saved`
  list(screen, room, fixes, {
    id: FIXED_LIST, scroll: state.scroll[FIXED_LIST] ?? 0, nameRoom: 12, name: fixedName, rowId: fix => fix.id,
    columns: [
      { text: fix => dayMonth(new Date(fix.appliedAt)), leaves: 1 },
      { text: saved, leaves: 2 },
      { text: fix => VERDICTS[fix.verdict][0], tone: fix => VERDICTS[fix.verdict][1] },
    ],
    open: fix => ({ action: { do: 'say', message: `Undo it with: ${fix.undoCommand}` }, tip: `Undo with ${fix.undoCommand}` }),
  })
}
