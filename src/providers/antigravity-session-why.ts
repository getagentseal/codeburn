import { pricingModelAt } from '../models.js'
import type { SessionWhy } from '../session-why.js'
import { childSessionHelpers, pricedWithReasoning, STORED_FINDINGS, storedSessionWhy } from '../stored-session-why.js'
import type { ParsedApiCall, SessionSummary } from '../types.js'
import { normalizePricingModel } from './antigravity.js'

const isCompaction = (c: ParsedApiCall) => c.deduplicationKey.includes(':checkpoint:')

// The call as its stored cost was priced: the pricing model, reasoning in output.
const priced = (c: ParsedApiCall): ParsedApiCall => ({ ...pricedWithReasoning(c), model: pricingModelAt(normalizePricingModel(c.model), c.timestamp) })

export function antigravitySessionWhy(session: SessionSummary, stored: SessionSummary[]): SessionWhy {
  return storedSessionWhy(session, { priced, isCompaction, findings: STORED_FINDINGS, ownCalls: calls => calls, helpers: childSessionHelpers(session, stored) })
}
