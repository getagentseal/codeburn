import type { BreakdownBlock, BreakdownDetail, BreakdownModel, MenubarPayload } from '../../lib/types'
import { sampleBlock, samplePayload } from '../overview/sample'
import type { Item } from './rows'

// Invented numbers for the tests of this folder. They add up to those of the Overview's sample.

const NAMES = ['Opus 5.5', 'Sonnet 5', 'Haiku 4.5', 'Coding', 'Debugging', 'api', 'site', 'main', '/Users/alex/api', '/Users/alex/api-2', '/Users/alex/site']
const at = (name: string) => NAMES.indexOf(name)
const detail = (known: number, over: Partial<BreakdownDetail> = {}): BreakdownDetail => ({ sessions: 3, calls: 40, known, over: [[1, known]], in: {}, top: [], ...over })
export const sampleModel = (name: string, cost: number, over: Partial<BreakdownModel> = {}): BreakdownModel => ({ tool: 'claude', toolName: 'Claude', name, calls: 100, input: 100_000, output: 50_000, cacheWrite: 40_000, cacheRead: 900_000, cost, estimated: 0, saved: 0, ...(cost ? { parts: [cost * 0.2, cost * 0.4, cost * 0.1, cost * 0.3, 0] } : {}), ...over })

export function sampleBreakdown(over: Partial<BreakdownBlock> = {}): BreakdownBlock {
  const { splits } = sampleBlock()
  const like = (by: keyof typeof splits, more: Array<Partial<BreakdownDetail>> = []) => ({ rows: splits[by].rows.map((row, i) => ({ ...row, ...detail(row.cost, more[i]) })) })
  return {
    names: NAMES,
    sessions: [['s1', 'claude', '-w-api', 5, 0, Math.round(new Date(2026, 11, 16, 9).getTime() / 60_000), 30, 'Fix the login'], ['s2', 'codex', '-w-api', 5, 1, 0, 20], ['s3', 'claude', '-w-none', -1, 0, 0, 5]],
    splits: {
      project: like('project', [{ sessions: 12, calls: 300, in: { model: { top: [[at('Opus 5.5'), 63], [at('Sonnet 5'), 7]] }, work: { top: [[at('Coding'), 35]], more: [3, 35] }, branch: { top: [[at('main'), 63], [-1, 7]] }, folder: { top: [[at('/Users/alex/api'), 60], [at('/Users/alex/api-2'), 10]] } }, top: [[0, 30], [1, 20], [2, 5]] }]),
      folder: { rows: [{ name: '/Users/alex/api', project: 'api', cost: 60, before: { cost: 20 }, ...detail(60) }, { name: '/Users/alex/site', project: 'site', cost: 30, before: { cost: 30 }, ...detail(30) }, { name: '/Users/alex/api-2', project: 'api', cost: 10, before: { cost: 0 }, isNew: true, ...detail(10) }] },
      branch: like('branch'), model: like('model'), work: like('work'), tool: like('tool'),
      account: { rows: [{ name: 'Work', key: 'claude-config:1', cost: 60, ...detail(60) }, { name: 'Home', key: 'claude-config:2', cost: 30, ...detail(30) }, { name: null, cost: 10, ...detail(10) }] },
    },
    uses: {
      command: { rows: [{ name: 'Read', uses: 40, ...detail(40, { over: [[1, 30], [3, 10]], in: { project: { top: [[at('api'), 30], [at('site'), 10]] } }, top: [[0, 25]] }) }, { name: 'Bash', uses: 10, ...detail(10) }] },
      skill: { rows: [{ name: 'review', uses: 4, cost: 12.5, ...detail(4) }] },
      server: { rows: [] },
      helper: { rows: [{ name: 'Explore', uses: 3, cost: 2, ...detail(3) }, { name: 'Plan', uses: 3, ...detail(3) }] },
    },
    models: [sampleModel('Opus 5.5', 60, { thinking: 12_000 }), sampleModel('Sonnet 5', 25), sampleModel('Sonnet 5', 5, { tool: 'codex', toolName: 'Codex', estimated: 5 }), sampleModel('Haiku 4.5', 10)],
    work: [
      { tool: 'claude', name: 'Opus 5.5', work: 'Coding', key: 'coding', calls: 90, tokens: 500_000, cost: 55, estimated: 0 }, { tool: 'claude', name: 'Opus 5.5', work: 'Debugging', key: 'debugging', calls: 10, tokens: 100_000, cost: 5, estimated: 0 },
      { tool: 'claude', name: 'Sonnet 5', work: 'Coding', key: 'coding', calls: 40, tokens: 200_000, cost: 25, estimated: 0 }, { tool: 'codex', name: 'Sonnet 5', work: 'Debugging', key: 'debugging', calls: 10, tokens: 100_000, cost: 5, estimated: 5 },
      { tool: 'claude', name: 'Haiku 4.5', work: 'Debugging', key: 'debugging', calls: 20, tokens: 100_000, cost: 10, estimated: 0 },
    ],
    ...over,
  }
}

const LISTS = { tools: [{ name: 'Read', calls: 40 }, { name: 'Bash', calls: 10 }], mcpServers: [], skills: [{ name: 'review', turns: 4, cost: 12.5 }], subagents: [{ name: 'Explore', calls: 3, cost: 1 }], subagentTypes: [] } as unknown as Partial<MenubarPayload['current']>

/** What the frame has before the page asks for more. */
export const shortAnswer = (current: Partial<MenubarPayload['current']> = {}) => samplePayload(sampleBlock(), { ...LISTS, ...current })
export const fullAnswer = (breakdown: BreakdownBlock = sampleBreakdown(), current: Partial<MenubarPayload['current']> = {}, block = sampleBlock()) => samplePayload({ ...block, breakdown }, { ...LISTS, ...current })

/** Names with these values, the largest first. */
export const itemsOf = (values: number[], over: (i: number) => Partial<Item> = () => ({})): Item[] => values.map((value, i) => ({ id: `n${i}`, name: `name ${i}`, value, change: null, ...over(i) }))
