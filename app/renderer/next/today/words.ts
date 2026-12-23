import { localeTag, t } from '../../i18n'
import { formatMoney } from '../../lib/format'
import { single } from '../sessions/why'
import type { Worked } from './rules'

/** The text for one or for several. */
export const counted = (key: string, count: number, rest: Record<string, string | number> = {}) => t(`next.today.${key}.${single(count) ? 'one' : 'other'}`, { count: count.toLocaleString(localeTag()), ...rest })

export const nameOf = ({ title, tool, project }: Pick<Worked, 'title' | 'tool' | 'project'>, toolName: (id: string) => string) => title ?? (project ? t('next.sess.unnamed', { tool: toolName(tool), project }) : toolName(tool))

export const amountOf = ({ cost, estimated }: Worked) => cost > 0 ? `${estimated ? '~' : ''}${formatMoney(cost)}` : ''
