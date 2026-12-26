import { codeburn } from '../../lib/ipc'

export type Cadence = 'daily' | 'hourly'

export type SyncState = {
  on: boolean
  cadence: Cadence
  attribution: boolean
  fingerprint: string
  acceptedAt: string
  /** Undefined when the tool could not compare. */
  matches?: boolean
  receipts: Array<{ at: string; result: string }>
}

type Answer = {
  configured?: boolean
  killed?: boolean
  accepted?: { cadence?: string; attribution?: boolean; fingerprint?: string; acceptedAt?: string }
  currentMatches?: boolean
  receipts?: Array<{ at?: string; result?: string }>
}

/** What `codeburn sync auto status` says. An answer without `configured` is not one. */
export async function readSync(): Promise<SyncState> {
  const answer = await codeburn.syncAutoStatus() as Answer | null
  if (typeof answer?.configured !== 'boolean') throw new Error('codeburn sync auto status')
  const { accepted } = answer
  return {
    on: answer.configured && !answer.killed,
    cadence: accepted?.cadence === 'hourly' ? 'hourly' : 'daily',
    attribution: accepted?.attribution === true,
    fingerprint: accepted?.fingerprint ?? '',
    acceptedAt: accepted?.acceptedAt ?? '',
    matches: answer.currentMatches,
    receipts: (answer.receipts ?? []).map(({ at, result }) => ({ at: at ?? '', result: result ?? '' })),
  }
}

/** The list of what is sent, as the tool words it, without the address in full. */
export function readableTerms(terms: string): string {
  return terms
    .split('\n')
    .filter(line => !line.startsWith('Destination:'))
    .map(line => line.replace(/^URL: (.*)$/, (_, url: string) => `Server: ${URL.canParse(url) ? new URL(url).host : '…'}`))
    .join('\n')
    .trim()
}
