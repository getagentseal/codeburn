import { t } from '../i18n'

const TOKENS = ['input', 'cacheWrite', 'cacheRead', 'output'] as const
/** What an answer is paid for. One order, one color and one name on every page. */
export const KINDS = [...TOKENS, 'web'] as const
export type Kind = typeof KINDS[number]

export const KIND_COLORS: Record<Kind, string> = { input: 'var(--series-1)', cacheWrite: 'var(--series-4)', cacheRead: 'var(--series-3)', output: 'var(--series-2)', web: 'var(--series-5)' }
export const kindName = (kind: Kind) => t({ input: 'next.over.figures.newInput', cacheWrite: 'next.over.figures.cacheWrite', cacheRead: 'next.over.figures.cacheRead', output: 'next.over.figures.output', web: 'next.sess.kind.webSearch' }[kind])

/** The kinds that are tokens, with their name and color. */
export const tokenKinds = () => TOKENS.map(kind => ({ kind, name: kindName(kind), color: KIND_COLORS[kind] }))
