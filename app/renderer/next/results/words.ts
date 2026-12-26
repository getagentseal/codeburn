import { localeTag, t } from '../../i18n'
import { tightTicks } from '../../lib/chartAxis'
import { formatCompact } from '../../lib/format'
import { single } from '../sessions/why'

export const whole = (n: number) => n.toLocaleString(localeTag())
/** The text for one or for several. */
export const counted = (key: string, count: number, rest: Record<string, string> = {}) => t(`next.results.${key}.${single(count) ? 'one' : 'other'}`, { count: whole(count), ...rest })

export const countTicks = (top: number) => tightTicks(top).filter(Number.isInteger).map(count => ({ at: count, text: count >= 10_000 ? formatCompact(count) : whole(count) }))
