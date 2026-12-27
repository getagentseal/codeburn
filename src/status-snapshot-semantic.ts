import { DAILY_CACHE_VERSION } from './daily-cache.js'

/// Bump when the menubar payload's rendering semantics change without a
/// package release or daily-cache version change. The envelope version in
/// session-cache protects record shape; this protects the meaning of an
/// otherwise valid one. Each revision must be distinct from every OTHER
/// branch's revision: a snapshot written by a different change must not be
/// accepted here while lacking this change's fields.
/// v5: providerDetails carries per-provider tokens and sessions, which a v4
///     record predates — the dock glance would read a provider as having no
///     token breakdown purely because the snapshot was written before that.
/// v6: sessionCountBasis is now part of payload meaning. A same-package v5
///     snapshot written before that field existed still matches the v5
///     semantic key; omitting it makes empty identity-0 read as undefined-0
///     ("unavailable") and nonempty exact counts as a bound. Daily and session
///     cache versions stay put: retained unknown accounting must remain a
///     partial bound, not be discarded to regain exact labels.
/// v7: providerDetails also carries per-provider cacheReadTokens, which a v6
///     record predates — the dock's cache-read row would stay hidden behind a
///     warm snapshot even once the live payload had the data.
/// v8: the payload carries `streak` and `periodTotals`. A v7 record predates
///     both, so a warm snapshot would leave the streak pill and every period
///     headline reading from the client's own fallback while the live payload
///     already had the numbers.
/// v9: current.topModels rows carry per-model input/output/cache-read/write
///     counts, and the list is no longer capped at 20 rows (#1318). A v8
///     record has no per-model token breakdown and holds only the 20 costliest
///     rows, so the Models sections would render no counts and the Overview
///     model table would keep dropping the tail — the local and free models
///     the uncap exists to surface — until the next recompute. A v8 record is
///     treated as a miss (one real recompute per query), then the fresh record
///     is served; daily/session caches are separate version domains and are
///     not touched.
// v10: current.skills is rebuilt from the newly reparsed Copilot
// chatSessions/OTel calls; older snapshots can contain stale or empty skill
// breakdowns for otherwise identical period queries.
// v11: Copilot OTel trace-level tool/skill/bash metadata is now attributed
// once per trace, so older snapshots can carry per-span-duplicated skill/tool
// turns and cost for otherwise identical period queries.
// v12: pullRequests rows carry carriedUSD, runList, state and followUpAt, and
// push evidence moves spend between rows; an older snapshot shows the old card.
// v13: today's live session identities are exact, including project/provider counts.
// v14: Cursor, Cursor Agent and Grok Build are one provider row, `grok`.
// v15: pullRequests rows carry closedAt, and their runs the session they are in.
// v16: retryTax says how many prompts were redone, by model and by kind of work.
// v17: a single day says when each of its sessions was at work.
// v18: subagents holds those started without a kind, breakdown tells sessions of one id apart, and optimize counts a session once in its total.
// v19: a day's course compares what reading the conversation costs a call, and a session started when its first line was written.
// v20: claudeConfigs says that the other reports can be limited to one config too, and the time to the first edit leaves out sessions with one time for a whole turn. The overview says which of its buckets and hours hold estimates, and each device how much of its cost is one. Its totals say when their number of sessions is exact.
// v21: a finding of optimize carries its id, and the largest saving is always among them.
// v22: listedSessions counts the sessions as the sessions list shows them, with helpers as part of theirs,
// and medianPromptToFirstEditMs measures the first edit from its own prompt.
// v23: pullRequests rows carry the title of the pull request.
// v24: over weeks, the overview says what each tool's work cost by calendar month.
// v25: listedSessions has a helper that went on in a forked session once, medianPromptToFirstEditMs counts past what a helper reported
// and a period's start, and pullRequests rows have the commands after a `<<` and those that name a pull request by its address.
// v26: what a helper did on in a forked session counts for that fork, under an id of its own, and pullRequests rows have
// what runs in a `$(...)` or in a script that is written and run, and none for an address that a command writes down.
// medianPromptToFirstEditMs starts at a prompt that has a reminder before it.
// v27: a helper counts for the session whose folder holds its file, also once the session it was copied from is deleted,
// and pullRequests rows have the text of a here-document when any program could run it.
// v28: in the names of sessions only a known topic stays readable after "token" or "secret".
// v29: topProjects rows have listedSessions too.
export const STATUS_SNAPSHOT_RENDER_VERSION = 29

/// The semantic key recorded on every status snapshot. A snapshot whose stored
/// key differs (an older render revision, or a different daily-cache version)
/// is rejected by `loadStatusSnapshot` and recomputed exactly once, then
/// reused stably under the new key.
export function statusSnapshotSemanticKey(
  version: string,
  renderVersion: number = STATUS_SNAPSHOT_RENDER_VERSION,
): string {
  return `${version}:render-${renderVersion}:daily-${DAILY_CACHE_VERSION}`
}
