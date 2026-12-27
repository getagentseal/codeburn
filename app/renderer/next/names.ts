import { t } from '../i18n'
import { en } from '../i18n/catalog'

const KINDS = Object.keys(en).filter(key => key.startsWith('next.work.'))
/** A kind of work by its id or by the English name in the answers. What is not known stays as it was given. */
export function kindOfWork(name: string): string {
  const key = KINDS.find(key => key === `next.work.${name}` || en[key] === name)
  return key ? t(key) : name.charAt(0).toUpperCase() + name.slice(1)
}

const LIMITS: Record<string, string> = { Hour: 'hourly', Hourly: 'hourly', Daily: 'daily', Weekly: 'weekly', Monthly: 'monthly', 'Weekly usage': 'weeklyUsage', 'Monthly usage limit': 'monthlyUsage', 'Premium requests': 'requests', Chat: 'chat', 'Rate Limit': 'rate' }
/** The name of a plan's limit, "Weekly · Opus". Models and what is not known stay as they were given. */
export const limitName = (name: string) => name.split(' · ').map(part => {
  const [, count, unit] = /^(\d+)-(min|hour|day|week|month)$/.exec(part) ?? []
  return unit ? t(`next.limit.${unit}`, { count: count! }) : Object.hasOwn(LIMITS, part) ? t(`next.limit.${LIMITS[part]}`) : part
}).join(' · ')
