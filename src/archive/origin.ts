import { callBillingMode, getRouteById, parseBillingMode } from '../models.js'
import { readSnapshot } from './database.js'
import type { Billing } from './schema.js'

export function billingOf(call: { model: string; route?: string | null; billing?: string | null }): { billing: Billing; billing_evidence: string | null } {
  const mode = callBillingMode(call)
  if (!mode) return { billing: 'unknown', billing_evidence: null }
  const evidence = parseBillingMode(call.billing) ? 'billing' : getRouteById(call.route) ? 'route' : 'model-id'
  return { billing: mode === 'metered' ? 'api' : 'subscription', billing_evidence: evidence }
}

type Row = { month: string | null; key: string | null; calls: number; cost: number }

export function origin(path: string, provider?: string) {
  return readSnapshot(path, db => {
    const by = (column: 'surface' | 'billing' | 'account') => db.prepare(`
      SELECT substr(date, 1, 7) AS month, ${column} AS key, sum(weight) AS calls, sum(cost) AS cost
      FROM calls WHERE counted=1 AND ($provider IS NULL OR provider=$provider)
      GROUP BY month, key ORDER BY month, calls DESC
    `).all({ provider: provider ?? null }) as Row[]
    const emails = new Map(db.prepare('SELECT account, email FROM accounts').all().map(row => [row.account, row.email]))
    const named = (rows: Record<string, unknown>[]) => rows.map(({ account, ...sums }) => ({ account, email: emails.get(account as string) ?? null, ...sums }))
    const surfaces = by('surface'), billing = by('billing'), accounts = by('account')
    const months = [...new Set([...surfaces, ...billing, ...accounts].map(row => row.month))]
    const pick = (rows: Row[], month: string | null, name: string) =>
      rows.filter(row => row.month === month).map(row => ({ [name]: row.key, calls: row.calls, cost: row.cost }))
    const total = (rows: Row[], name: string) => {
      const sums = new Map<string | null, { calls: number; cost: number }>()
      for (const row of rows) {
        const sum = sums.get(row.key) ?? { calls: 0, cost: 0 }
        sum.calls += row.calls
        sum.cost += row.cost
        sums.set(row.key, sum)
      }
      return [...sums].sort((a, b) => b[1].calls - a[1].calls).map(([key, sum]) => ({ [name]: key, ...sum }))
    }
    return {
      months: months.map(month => ({
        month, surfaces: pick(surfaces, month, 'surface'), billing: pick(billing, month, 'billing'), accounts: named(pick(accounts, month, 'account')),
      })),
      totals: { surfaces: total(surfaces, 'surface'), billing: total(billing, 'billing'), accounts: named(total(accounts, 'account')) },
    }
  })
}
