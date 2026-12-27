# Copilot

GitHub Copilot Chat (CLI, VS Code core chat sessions, VS Code extension transcripts, and JetBrains IDE sessions).

- **Source:** `src/providers/copilot.ts`
- **Loading:** eager (`src/providers/index.ts:3`)
- **Test:** `tests/providers/copilot.test.ts`, `tests/copilot-usage-records.test.ts`

## Where it reads from

Three JSONL locations plus two optional SQLite sources (see the OTel and session-store
sections). OTel is preferred when present; chatSessions are only discovered when no OTel
source is found. Other discovered sources are walked on every run; results merge and
dedupe.

VS Code, VS Code Insiders and VSCodium storage roots honor `APPDATA` on Windows and `XDG_CONFIG_HOME` on Linux. Unset or empty values fall back to `AppData/Roaming` under the home directory and `~/.config`, respectively; macOS keeps `~/Library/Application Support`. Workspace journals, global journals and OTel databases share these platform defaults. `CODEBURN_COPILOT_WS_STORAGE_DIR` and `CODEBURN_COPILOT_GLOBAL_STORAGE_DIR` override journal locations; `CODEBURN_COPILOT_OTEL_DB` selects the OTel database directly. New roots are discovered without invalidating Copilot's durable cached history from the previous location.

1. **Legacy CLI sessions:** `~/.copilot/session-state/`
2. **VS Code core chat sessions:** `~/Library/Application Support/Code/User/workspaceStorage/<hash>/chatSessions/*.jsonl` plus `~/Library/Application Support/Code/User/globalStorage/emptyWindowChatSessions/*.jsonl` and equivalents on Windows / Linux. Sessions saved by VS Code before 1.109 (February 2026) sit beside them as flat `*.json` files; VS Code keeps the flat file when it migrates a session to the journal, so both formats of one session dedupe on the same `copilot-chatsession:` key.
3. **VS Code transcripts:** `~/Library/Application Support/Code/User/workspaceStorage/<hash>/GitHub.copilot-chat/transcripts/` and equivalents on Windows / Linux
4. **OTel SQLite store:** VS Code Copilot Chat's `agent-traces.db` (see the OTel section). Preferred when present because it carries full input / output / cache token counts; legacy JSONL sources only record output tokens.
5. **CLI session store:** `~/.copilot/session-store.db` (see the session-store section). One `assistant_usage_events` row per API request — the authoritative input/cache source for CLI and GitHub desktop-app sessions.
6. **JetBrains IDE sessions:** `~/.config/github-copilot/<ide>/<kind>/<storeId>/copilot-*-nitrite.db` (see the JetBrains section). Covers IntelliJ IDEA, PyCharm, RubyMine, etc.

Microsoft 365 Copilot (Office, Teams) and Copilot in the browser are not supported: they leave no local usage data.

## Storage format

JSONL in the first three locations (schemas differ; the parser switches by source type / event shape), a SQLite DB for the OTel source, and a Nitrite (H2 MVStore) `.db` for the JetBrains source. VS Code core chat sessions use a delta journal: `kind:0` sets the root object, `kind:1` writes a value at path `k`, and `kind:2` appends items to an array path.

An agent-mode request makes one model call per tool round. In Copilot Chat 0.69 (VS Code 1.141) `result.metadata.promptTokens` and `outputTokens` describe only the last of those calls, while the request itself carries the whole request: `completionTokens` (output summed over every call), `modelTotals` (per model `inputTokens`, `cachedTokens`, `outputTokens`, summed over every call) and `copilotCredits` (GitHub's billed `total_nano_aiu / 1e9`, subagents included). Core chat sessions, journal and legacy JSON alike, read each request in this order:

1. `modelTotals`, summed over its models: output, cache reads from `cachedTokens`, and input without the cached part (the Copilot engine counts cached tokens inside `inputTokens`; an input below the cached count is taken as already uncached).
2. Otherwise output from the request's `completionTokens`, then `result.metadata.outputTokens`; input from `result.metadata.promptTokens`, then the request's `promptTokens`. Both prompt fields hold the last call only, and there is no cache split, so input of a multi-round request without `modelTotals` stays undercounted.

The fields are alternatives, never summed. `copilotCredits` rides as `nanoAiu`, exactly like the agent host's `totalNanoAiu`, so plan credits for these requests are exact, and it sets the request's cost to the bill (credits × $0.01, kept through the cache as a billed cost) because the last-round prompt cannot price it. Requests without `copilotCredits` stay priced from the tokens above. VS Code fills `copilotCredits` from GitHub's `total_nano_aiu` on the extension path, but for an agent-host turn without that figure it falls back to the agent's own `_meta.cost`. The saved request does not say which one it holds. VS Code 1.141 saves full requests only for local sessions, which take the `total_nano_aiu` path, so the figure is treated as the bill; a saved request from the fallback would be priced as if it were.

A chat session that also ran on the agent host is counted once, from the agent host. At serve time, a journal request is left out when a session with exactly the same id has billed usage on the agent-host side: a session-state `events.jsonl` call with tokens or `nanoAiu`, or a session-store row. A session-state file with no usage yet keeps the journal. VS Code 1.141 does not save agent-host sessions as full journals (only an index entry), so this guards a shape not seen on real data.

In plan credits, a chat-session request is rated on its own: a request with `copilotCredits` counts as exact, one without keeps its token estimate, so a session spanning the Copilot Chat 0.69 upgrade is not billed whole. `sessionCopilotCredits` is a running session total and is not read. `result.metadata.summaries[]` holds only compaction text (`toolCallRoundId`, `text`); compaction usage reaches the request's own usage fields, so it adds nothing. Input-only and credits-only requests count; rows without reported usage remain skipped rather than estimated from text.

## Usage records (Copilot CLI)

Recent CLI versions write one `session.usage_record` event per model call, just
before the call's `assistant.message`. It holds everything that call used, so it
is the only source of usage from the first one on (#2109).

```
data.usage: model, inputTokens (cache-inclusive), outputTokens, cacheReadTokens,
            cacheWriteTokens, reasoningTokens, duration, apiCallId,
            accounting { sourceSessionId, sequence, usageId },
            copilotUsage { totalNanoAiu }
```

- **One record, one call.** The record goes to the `assistant.message` events
  with its `apiCallId`, whichever is written first; the first of them holds the
  usage. A record and a message that both lack the id pair by order. The call
  keeps the message's key (`copilot:<sessionId>:<messageId>`), tools, prompt and
  turn, and takes the record's model, time, tokens and `duration`. An event copied from
  another session counts at its `occurredAt`. A record without a readable time takes
  its message's.
- **Cost.** `totalNanoAiu` above 0 is the bill (credits x $0.01); otherwise the
  call is priced from its tokens. Plan credits rate each recorded call on its own, so
  one without `totalNanoAiu` is an estimate beside exact ones.
- **A record no message owns** (a title, a reply stopped early) is a call of the
  prompt it ran in, under `copilot:<sessionId>:record:<source>:<sequence>:<usage id>`.
  One that used nothing is skipped. A read that falls between a record and its
  message stores such a call; the message replaces it when a report is built.
- **A later message without a record** adds its tools, but no usage and no call.
- **A run without records after one that had them** comes from an older CLI, such as
  the one VS Code bundles (1.0.65 writes none), resuming the session. A run ends at a
  shutdown or a resume. Its messages and shutdown total count as in a session without
  records; its store rows do not.
- **Shutdown totals and store rows add nothing** from the first record on. A
  store row up to two minutes earlier is dropped only when a recorded call used
  exactly the same. A `compaction` row is kept unless a recorded call matches it,
  because it is not confirmed that every compaction writes a record.
- **Sessions that began on an older CLI** keep their shutdown totals and store
  rows from before the first record. Sessions without records are read as before.
- **Copies count once.** A fork starts with its parent's events, and a helper's
  events can be copied to the session that started it. Each record names the
  session that made the call, and counts there; when that session is not stored,
  it counts in the first session by id. This is decided when a report is built.
- **Split journals.** A long journal is moved to `events.<n>.jsonl`, and the new
  `events.jsonl` starts with a `session.journal_link` to it. The archives are read
  first, oldest to newest, and the events the new file repeats (`checkpoint: true`)
  are skipped. When the archive is gone they are read, except a message whose record
  is not repeated. A link is followed only to a lower-numbered archive in the same folder.

Known limits:

- A fork without records still counts its copied calls again, and so does the part
  of a fork from before the first record.
- A session whose files were deleted before CodeBurn read its records keeps what
  the cache holds.
- The shapes above come from the CLI's published event types and from made-up
  sessions; no real session with records was available.

## VS Code agent host (Copilot CLI engine)

Current VS Code runs Copilot Chat's agent through the Copilot CLI engine. Its
sessions land in `~/.copilot/session-state/<sessionId>/events.jsonl` like CLI
sessions (`workspace.yaml` says `client_name: vscode-agent-host`; its `cwd`
names the project), and write no `assistant_usage_events` rows. Copilot CLI
1.0.8x writes the same shape.

- **No per-turn tokens.** `assistant.message` has no `outputTokens`, and
  `assistant.turn_start` / `turn_end` carry only ids. Each API call counts as
  one call with zero tokens: `assistant.message` events sharing an `apiCallId`
  are one call, carrying the tools, shell commands and skills of all its events
  in order (10 calls = `requests.count` 10 on the real session). An event with
  no `apiCallId` is a call of its own.
- **One turn per prompt.** Calls sharing an `interactionId` (one per user
  prompt; helper calls carry their parent prompt's) are one turn with that
  prompt's text, even when its `user.message` is written after its first call.
  A different `user.message` with the same id after calls of the first starts
  a new turn; a resumed session replaying the same message does not. A call without one is a turn of its own. VS Code transcripts keep one call and one
  turn per message.
- **Grouped at serve time.** The cache holds one call per `assistant.message`
  event with only that event's output and tools, plus its `apiCallId` and its
  prompt (`interactionId`, with a count of reuses). Events become calls and
  calls become turns when a report is served, so the figures do not depend on
  how often or in what order a growing or shrinking journal was read. Under a
  date range only the events inside it join their call, so two adjacent ranges
  split a call's output between them and lose none. The part without the
  call's first event keeps its tokens and cost but does not count as a call. Events cached by an older
  parser carry no ids and serve as before until their journal is read again.
- **Tool steps.** Each request in `assistant.message.toolRequests` is one entry
  of the call's tools and tool sequence, in request order, under the common
  name: `view` and `read_file` are `Read`, `edit` is `Edit`, `create` is
  `Write`, `bash` is `Bash`, and the rest keep the names the reader already
  gave them; calls cached under the old names serve under the common ones.
  `view`, `edit` and `create` keep their `path`, `read_file`
  its `filePath`, and `bash` its `command` (cut at 16,000 characters, as Claude
  Code commands are); other tools keep only their name. The `bash` command
  names still feed the shell command breakdown.
- **Step outcomes.** `tool.execution_start` and `tool.execution_complete` are
  matched to their request by `toolCallId` and read onto the request's call,
  so a re-read of a growing journal equals a fresh read. A step started at its
  start event and ran until its complete event. It failed when `success` is
  false, labelled `denied` or `failure` from `error.code`, or when
  `shellExecution.exitCode` is not 0, labelled `non-zero exit` with the code;
  each failed step counts as a tool error. The step keeps the length of
  `result.content`. Edit and create completions add `toolTelemetry.metrics`
  `linesAdded` and `linesRemoved` to the call. A request with no complete event
  has neither a length nor a failure. Neither the result text nor
  `error.message` is stored. A malformed tool event loses only that step's
  detail.
- **Folder, branch and title.** The session's working directory is
  `session.start` `context.cwd`, else `workspace.yaml` `cwd`; the project name
  is still the folder's name. Because a CLI session carries its folder, sync
  sends the folder's last part as the project name (`ai.project`) and checks
  the folder against proxy paths for `ai.subscription_covered`, as it does for
  every other tool that records a folder, and the files its edits name count
  in the reworked-files list. Each call carries the branch in force when it
  was made: `context.branch`, replaced by a later `session.context_changed`
  branch. The title is the store's `sessions.summary`, else the first line of
  `workspace.yaml` `name`, trimmed and cut to 200 characters like a Claude Code
  title. A paired store row's `duration_ms` is its journal call's generation
  time.
- **Helpers and aborts.** A message with a top-level `agentId` is a helper
  call; its type is the `agentType` of the `subagent.started` whose
  `toolCallId` equals the message's `parentToolCallId`. An `abort` with reason
  `user_initiated` marks the last call of the turn it names as interrupted.
- **Exact after the session ends.** Without usage records, the `session.shutdown`
  rollup is the only token record. When no `assistant.message` in a leg carried `outputTokens`, the
  rollup call carries that leg's output as well as input and cache. It also
  carries `modelMetrics[model].totalNanoAiu` (per-leg delta) as `nanoAiu`, which
  makes the session's Copilot credits exact. `totalNanoAiu` is a running bill
  that does not reset at compaction, so its delta has its own sentinel.
  Resumed and compacted sessions are covered by a synthetic test only; no real
  one was available.
  On the real test session (gpt-5-mini) the token cost at list rates matched
  `totalNanoAiu` to the last digit.
- **Live sessions.** Without usage records, token counts and credits for VS Code
  Copilot sessions appear when the session ends. Until then the requests show as calls with no tokens
  and $0. `session.usage_checkpoint` events carry a running `totalNanoAiu` but
  no tokens; they are not read, so credits come from one place only.
- **With session-store rows** (CLI 1.0.8x), the rows replace the rollup and
  carry each request's own output, input, cache and `total_nano_aiu`, so the
  session is exact request by request, compactions included, and the leg's
  residual comes out at zero.
- **ACP sessions often never shut down.** JetBrains AI Chat (and any other ACP
  host) runs `copilot --acp`, and quitting the IDE kills the process, so
  `events.jsonl` ends without a `session.shutdown`. Its store rows still make
  the session exact: tokens, cost and credits come from the rows. Measured on
  a real PyCharm session (CLI 1.0.85, gpt-5.6-terra and kimi-k3, 9 requests,
  no shutdown): cost equals GitHub's `total_nano_aiu` to the digit.
- **Not read.** VS Code's `agentSessionData/*/session.db`,
  `globalStorage/agent-host.db` and `globalStorage/github.copilot-chat/session-store.db`.
  `session.db` `turn_usage` does hold per-interaction totals
  (`_meta.turnTokenTotals`, `_meta.copilotUsage.totalNanoAiu`) while the session
  is open, a possible future live source; its top-level token fields describe
  only the interaction's last request.

## OpenTelemetry (OTel) source

When VS Code Copilot Chat's `agent-traces.db` exists, the parser reads per-LLM-call token
breakdowns (input, output, cache-read, cache-creation) from it, which the JSONL sources do
not record. Discovery is skipped with `CODEBURN_COPILOT_DISABLE_OTEL=1`, and the DB path
can be overridden with `CODEBURN_COPILOT_OTEL_DB`.

If OTel discovery finds at least one source, workspace `chatSessions/*.jsonl` and
`emptyWindowChatSessions/*.jsonl` are skipped. Those journals can mirror the same Copilot
turns under IDs that do not match OTel turn IDs, so CodeBurn prefers the richer OTel data
instead of trying to dedupe across stores.

- **Requires Node 22+.** The OTel source uses the built-in `node:sqlite` module (the same
  backend as Cursor / OpenCode). On Node 20, or if the DB is missing / locked / corrupt /
  wrong-schema, OTel is skipped and the JSONL/transcript sources are used as a fallback.
- **Durable cache (monotonic totals).** Copilot is marked `durableSources`: OTel-derived
  cache entries are never evicted when VS Code prunes old spans from the DB, so
  month-to-date totals do not drop as the DB rotates. Orphaned entries age out after
  90 days; sources still present in discovery remain cached regardless of call age.
- **Upgrade note.** The first run after upgrading to the OTel version bumps the copilot
  parse version, which discards the prior copilot cache. Spans already pruned from the DB
  before the upgrade cannot be recovered, so monotonicity starts from the upgrade point,
  not retroactively.

## Session store (CLI / GitHub desktop app)

The Copilot CLI and the GitHub Copilot desktop app both write
`~/.copilot/session-store.db` (SQLite/WAL) unconditionally. Its
`assistant_usage_events` table records one row per API request as it happens —
where the `session.shutdown` rollup in `events.jsonl` is written only on clean
shutdown (a crash loses the leg's input/cache accounting), lumps each leg into
one per-model total, and on some CLIs resets its counters at in-session compaction. Rows are
therefore authoritative for input / cache-read / cache-write / reasoning
tokens, with real per-request timestamps. Each row also carries its own
`output_tokens`. Older CLIs write output on the `assistant.message` too, so a
row that pairs with a per-turn call carrying output serves with output 0 (the
per-turn call owns it); otherwise the row owns it. `input_tokens` is cache-INCLUSIVE
(input + cache_read + cache_write), the same convention as the rollups; the
parser emits the uncached remainder. Override the path with
`CODEBURN_COPILOT_SESSION_STORE_DB` (deliberately NOT in the env fingerprint —
see the #927 ruling in `src/session-cache.ts`).

- **Rollup reconciliation happens at serve time, per (session, model), in
  `parseProviderSources`** — never in the parser. Both representations always
  parse and cache; wherever store rows exist for a pair, the rollup calls are
  dropped and each rollup leg's usage beyond the rows in its own interval
  serves once as a synthesized residual call at that leg's timestamp. Sessions
  with no rows (pre-store CLI builds) keep the rollup path unchanged.
- **The rollup's counters are CUMULATIVE across resume legs, and the parser
  emits per-leg deltas.** Measured on a real 3-leg session (CLI 1.0.80): every
  counter in a leg, billing and tokens alike, includes the legs before it, and
  the LAST leg of a complete session equals the session's store-row total
  exactly. So reading the journal directly makes it look as though summing legs
  would count a resumed session several times over - what is CACHED is already
  `cumulative - previous cumulative` per model, which is what the interval
  arithmetic below consumes. A leg reporting LESS than its predecessor is a
  fresh accounting epoch (an older per-leg CLI, or a counter reset) and is
  taken at face value rather than clamped to a negative delta, so its usage is
  never silently dropped.
- **A leg's interval starts at its last successful compaction, not at the
  previous leg.** In-session compaction resets the CLI's rollup counters, so a
  leg containing one describes only its post-compaction requests. Running the
  subtraction from the previous leg would cancel that leg's usage against the
  whole pre-compaction conversation and leave the residual short by exactly
  that much — invisible while the store is complete (the floor hides it),
  permanent once a partial snapshot is sealed into a day. Pre-compaction rows
  still serve; they just stop cancelling usage the rollup never claimed.
  *Not every CLI resets (#1968).* On a real CLI 1.0.91 session with two
  compactions, the sole rollup equalled all 99 store rows of the session to
  the token, pre-compaction rows included. So when a leg's cache-inclusive
  input equals that of the rows of its whole interval (previous leg,
  shutdown], the whole interval is subtracted instead of the anchored part,
  and no residual is left. Only an exact match switches. Its one limit: a
  session that kept counting and whose store is missing rows still has its
  pre-compaction rows served again inside the residual, as before; a larger
  total can also be a reset rollup missing rows, and over-serving is
  preferred to losing usage.
  Recognized events, from `@github/copilot` 1.0.80: `session.compaction_start`
  (nothing needed from it) and `session.compaction_complete`, whose `success`
  is read and every other field ignored. Only `success: true` anchors; a failed
  or absent compaction falls back to the previous-leg interval. Multiple
  compactions in one leg: the last wins. The stamp rides on the cached rollup
  call as `compactedAt`.
  *The summarization call, and what the `initiator` label buys.* The
  compaction's own summarization request DOES write an
  `assistant_usage_events` row — confirmed on a real store — and where the
  schema has an `initiator` column that row is labelled `'compaction'`. The
  label is read (schema-adaptively, alongside the billing columns) and used for
  exactly two things: the row is subtracted from the leg it belongs to even
  though it commits before the compaction stamp, and it is kept out of per-turn
  pairing, since there is no `assistant.message` for it to pair with.
  *Bounded over-serve where the label is absent:* the column is missing on
  older stores and NULL on many rows of newer ones (1,504 of 2,509 on one real
  store), and an unlabelled compaction row is indistinguishable from a user
  request — it falls outside the anchored interval while the post-reset rollup
  counts it, so one request per compaction serves twice. A timestamp heuristic
  cannot close that: the request that TRIGGERED the compaction completes
  immediately before it too, so any grace window wide enough to catch the
  summarization row also catches a real request and turns an over-serve into a
  loss.
- **Behavioral weight.** Rollups and residuals are aggregate accounting: tokens
  and cost count, but never api-call / model-call / turn weight. A store row
  pairs with its session-state journal call by timestamp adjacency (2-minute
  window, in order, one to one, computed over the full serve set). A call
  streamed as several events is one candidate, stamped at its first event.
  VS Code chat-session requests of the same id never pair, so an agent-host
  session with a chat-session journal serves its rows' tokens. Trace calls
  pair as before. Only unpaired rows (crash-recovered,
  store-only requests) count as calls. The same pairing decides output
  ownership (above). A mis-pair can count one request's output twice, which
  needs an older-CLI crash row inside another request's 2-minute window.
- **Failure semantics.** True absence (ENOENT, no sqlite driver, `no such
  table/column` from pre-store CLI builds) reads as absent — no source, rollups
  rule. Every other failure (locked, EACCES, corrupt, mid-replace) emits the
  source anyway: its parse defers on the busy shape, previously cached rows
  keep serving, and the pass reports incomplete hydration so the daily
  backfill holds its watermark.
- **Read order.** The store is parsed AFTER every other copilot source in the
  same pass, and a store served from cache that moves during the pass marks
  the pass incomplete. Rows commit strictly before their leg's `session.shutdown`
  line, so reading the store last makes the row set a superset of anything a
  rollup we read can claim — a session that shuts down mid-pass can no longer
  leave a leg reconciled against rows that had not landed. What is left is the
  harmless direction: a row whose journal partner has not arrived yet serves
  its own tokens and pairs on the next pass.
- **Durable cache.** Rides the same `durableSources` union as OTel: still-
  discovered sources are never aged out, and orphans age out at 90 days. A
  deleted store's rows serve as orphans until then. Reconciliation reads only
  cached contents, so deleting or resetting the store never changes served
  totals. A parse-version bump carries every cached entry forward and re-reads
  the live source into it, because a DB that still exists is not a DB that can
  still re-derive its pruned rows.
- **Billing metadata.** Each row's `total_nano_aiu` and `request_multiplier`
  are captured onto the cached call when the store's schema has them (older
  stores parse identically without). Plan math sums finite `nanoAiu` into
  Copilot AI credits (`codeburn plan set copilot-pro`). At serve time a row
  with `total_nano_aiu` > 0 costs that amount (credits × $0.01, as chat-session
  requests do), and the journal call it pairs with adds no cost. A row with
  null or 0 is priced from its tokens. This holds for cached rows whose store
  is gone too.

  These CLI session-store rows, usage records, the `session.shutdown` rollup's
  `totalNanoAiu` (CLI and VS Code agent host) and `copilotCredits` on VS Code
  chat-session requests (Copilot Chat 0.69 on) are the only local sources that
  carry an exact credit figure. Older chat sessions, transcripts, the OTel
  `agent-traces.db` and JetBrains stores never do,
  so on a typical machine most requests have no exact figure at all (#1199).
  Everything unrated is estimated instead: the request's tokens priced at the
  model's listed API rate, converted at 1 credit = $0.01. That is exactly how
  GitHub bills credits, verified against real session-store rows: list rate
  with the cache-read and cache-write split applied, and `request_multiplier`
  (the legacy premium-request weight) never touches the credit figure. So the
  estimate's accuracy hinges on the source: on Copilot CLI events, which carry
  the cache split, CodeBurn's token pricing landed within about 15% of the
  exact bill; older VS Code chat sessions record prompt and output tokens only, so
  their estimate can land either side of the bill, and the numbers in #1199
  show the gap can reach roughly 2x. A session that carries any exact figure
  is never estimated on top of, because `total_nano_aiu` already bills that
  request's whole token set.

  `codeburn plan` says so on the headline whenever anything is estimated
  (`~9800 / 20000 AI Credits (estimated; 4 of 473 requests carry GitHub's exact
  figure)`), and `codeburn status --format json | jq .plans.copilot` carries
  `spentCredits` (exact only), `estimatedCredits` (exact plus estimate),
  `creditRatedCalls` / `creditUnratedCalls` (requests by behavioral weight; a
  session with any exact figure counts all its requests as rated, so a
  crash-tailed session's last requests may be unrated yet counted as rated),
  `creditsIncomplete` and a plain
  `creditsNote`. The bar and `percentUsed` follow `estimatedCredits` while any
  request is unrated, and the exact figure once every request carries one.
  For the live authoritative number, use the menubar's GitHub quota endpoint
  (separate system, PR #1200).
- **Sync.** `codeburn sync push` holds a copilot session until it has been
  quiet for 24 hours. The reconciliation output is mutable (a residual shrinks
  as rows land, a rollup is dropped once rows cover its leg, a row's pairing
  flips), and the sent-ledger is append-once, so a value sent mid-reconciliation
  could never be corrected at the receiver (#988). Nothing is dropped; the next
  push after the window sends it once, final. A day is conservative: on one
  real store no row ever landed after its session's shutdown (91 sessions,
  median -0.1s), so this can likely be seconds once a second machine agrees.
  Separately, a session is frozen
  into whichever of the two shapes it was FIRST synced in — the raw rollup, or
  rows plus residuals — because the receiver cannot be told to drop what it
  already holds. Both directions matter: a session synced by a pre-store
  version never sends rows, and a session synced as rows never sends the
  rollup that starts serving again once the 90-day age-out prunes them. That is
  a bounded under-count at the receiver in place of an unbounded over-count;
  `codeburn sync reset --confirm` re-pushes everything under the new breakdown
  for anyone who can clear the receiver too. A call with a usage record keeps its
  message's key, so one already sent is not sent again: a call sent by an older
  version without its input stays that way at the receiver until a reset. A
  record no message owns is not sent when a rollup or row of its session, sent
  earlier, is as late or later, because that one already held it.
- **Requires Node 22+** (`node:sqlite`), same as the OTel source.

## JetBrains IDEs (IntelliJ, PyCharm, …)

The JetBrains Copilot plugin does **not** write to any of the VS Code or CLI
locations above. It persists chat/agent sessions under the shared GitHub Copilot
config root, in one store directory per session store:

```
~/.config/github-copilot/<ide>/<kind>/<storeId>/
  copilot-*-nitrite.db     # Nitrite (H2 MVStore) — the session content
  blobs/
```

`<ide>` is a per-IDE dir (`iu` for IntelliJ IDEA Ultimate, `intellij` for the
community edition, `PyCharm2025.2`, …). `<kind>` ∈ `chat-agent-sessions`,
`chat-sessions`, `chat-edit-sessions` (agent / ask / edit mode). The root follows
XDG rules: `$XDG_CONFIG_HOME/github-copilot` when set, else
`~/.config/github-copilot` (macOS / Linux) or `%LOCALAPPDATA%\github-copilot`
(Windows).

**Not available on the Linux Snap build.** `~/.config/github-copilot` also
holds the Copilot OAuth credential files (`hosts.json`, `apps.json`) directly
under that root, alongside the per-IDE nitrite stores at a variable
`<ide>/<kind>/<storeId>/` depth. The strict-confinement snap's personal-files
grant is a fixed list of literal paths, so it cannot reach the variable-depth
`.db` files without also granting the credential files sitting beside them.
JetBrains Copilot sessions are therefore not discovered when CodeBurn runs as
a snap; every other Copilot source (CLI, VS Code core chat, VS Code extension
transcripts, OTel) is unaffected.

**Storage: the Nitrite `.db`.** An H2 MVStore file (header
`H:2,block:9,…format:3`) of Java-serialized Nitrite documents (`NtAgentSession`,
`NtAgentTurn`). It is read as `latin1` (byte-offset-stable, lossless) and scanned
— no Java deserializer, no new deps, and it is **not** SQLite so `node:sqlite` is
not used. Each assistant reply is a `{"__first__":{"type":"Subgraph",…}}` blob.
`extractResponseText` recovers the reply by unescaping one level at a time and,
at the first depth where the record markers appear bare, reading the reply
**structurally** (the payload is parsed as a delimited JSON-string literal, so a
reply containing its own quotes is never truncated).

**Two turn shapes, both handled** (a blob is one or the other — verified across
every observed store that they never coexist):

- **Ask mode** — the reply is a `Markdown` record's `text`.
- **Agent / plan mode** (agent sessions, `/plan …`, e.g. in PyCharm) — the reply
  is the `reply` field of an `AgentRound` record; here the `Markdown` records
  hold the *user's* prompt instead. The mode is decided by the **presence** of an
  `AgentRound` record, and only its `reply` is read — so an agent turn with an
  empty reply (a failed turn or a pure tool-call round) is billed **$0** rather
  than falling back to the prompt. A multi-round blob contributes every non-empty
  round's reply.

Sidecar records that plan/agent mode also writes — `Thinking` (chain-of-thought),
`PendingChanges` (proposed code diff, stored under `content` not `data`),
`AskQuestion`, `Notification`, `SubTurn`, and file-read `text` results — are
**not** billable assistant output and are deliberately skipped. User prompts are
the simpler `{"<uuid>":{"type":"Value",…}}` value-maps.

**Old plugin format (≤1.5.x, e.g. 1.5.59-243).** Older plugins do not write
per-turn `__first__`/Subgraph blobs at all — they store the whole session as ONE
binary-framed outer Nitrite document of UUID-keyed `Value` entries, with the
`AgentRound` records one escaping level deeper. When the Subgraph scan finds no
turns but the raw file contains `AgentRound` text, a fallback locates that outer
document (`extractJetBrainsDbTurns`), runs it through the same
`extractResponseText` depth-unescape, and emits **one session-level call** per
document (all rounds' replies joined). Cost and tokens are correct; only the
per-turn call-count granularity is coarser than the new format — an accepted
tradeoff for legacy data. The fallback is gated on the new-format scan yielding
nothing, so current sessions are never affected or double-counted.

(Store dirs may also contain a legacy `00000000000.xd` Xodus log from older
plugin versions. On every installation observed it is either empty or shadowed
by the `.db`, so CodeBurn reads only the `.db`. If a real `.xd`-only session ever
surfaces, add a reader with a captured fixture.)

- **No token accounting.** No store records token counts. Output tokens are
  **estimated** from the reply text via `estimateTokens` (`CHARS_PER_TOKEN = 4`,
  as for Cursor and legacy Copilot JSONL); input tokens are 0; every JetBrains
  call is marked `costIsEstimated: true`.
- **Errored turns.** A failed generation ("Sorry, an error occurred …") is stored
  as an assistant blob with an error status and no reply text; it is detected and
  billed **$0** (not conflated with an empty success). In agent mode a failed turn
  has an empty `AgentRound` reply — the parser does not fall back to the prompt
  `Markdown`, so the user's words are never billed as the assistant's output.
- **Per-turn model.** The model varies per turn within one `.db`. It is recovered
  from inside the assistant blob when present, else a store-wide default, else a
  generic Copilot bucket. Dotted Claude names are normalised to canonical ids
  (`claude-opus-4.5` → `claude-opus-4-5`); GPT/Gemini names kept verbatim.
- **Duplicates.** The store keeps several byte-copies of each reply (original,
  lowercased, revisions); assistant turns are de-duplicated by reply content.
- **One `.db` holds many chat tabs.** A single store `.db` contains multiple
  conversations, each with an internal GUID and an evolving title
  (`New Agent Session` → auto-name → final title). CodeBurn recovers the
  `GUID → title` map (`extractJetBrainsConversations`, keeping the latest
  non-default title), attributes each turn to the nearest preceding conversation
  GUID, and emits **one session per conversation** (not one per `.db`). Reply
  content is de-duplicated per conversation.
- **Project.** Resolved in three tiers, most authoritative first:
  1. **`projectName` field (plugin 1.12+).** Recent plugins serialize the repo
     label directly on the session doc (`extractJetBrainsProjectName`) — the
     JetBrains analogue of the OTel source's `github.copilot.git.repository`.
     **Cross-kind join:** the billable turns live in `chat-agent-sessions`, but
     the `projectName` is usually written only into the sibling
     `chat-sessions` / `chat-edit-sessions` store. Discovery
     (`resolveJetBrainsProjectNames`) joins them by **store id** so the agent
     session inherits the label from whichever store recorded it. Read
     length-prefixed (Java `TC_STRING`) so an embedded quote/newline can't
     truncate it.
  2. **`.git` walk-up (older plugins / no `projectName`).** For each `file://`
     URI a chat referenced, walk UP the real filesystem to the nearest ancestor
     containing a `.git` and use that repo's basename (e.g. `pinot`).
  3. **`copilot-jetbrains`** bucket when neither signal exists (chat referenced
     no files and no `projectName` was recorded, or the repo no longer exists on
     disk).

  The conversation **title** is a chat-thread name, NOT a project — it is the
  session label (`userMessage`) and deliberately kept out of `project` so it does
  not pollute the By-Project view. Note that `bg-agent-sessions/` (a newer kind
  dir holding `copilot-agent-snapshots.db` / `copilot-session-metadata.db`) is
  **not** scanned: those DBs carry file snapshots and metadata, not billable
  turns, and the same session's turns are already read from
  `chat-agent-sessions`.
- **Override the root** with `CODEBURN_COPILOT_JETBRAINS_DIR`.

## Live quota (Copilot subscription)

Separate from the log parser above: the macOS menubar reads live quota from
`GET https://api.github.com/copilot_internal/user` with a GitHub token — or from
the tenant's own host on GitHub Enterprise Cloud, see below. Usage tracking
never needs this token; only the quota bars do.

`mac/Sources/CodeBurnMenubar/Data/CopilotSubscriptionService.swift` walks an
ordered, read-only chain and takes the first token it finds. Every rung
tolerates an absent, locked, or malformed source and falls through:

1. `~/.config/github-copilot/hosts.json` (`github.com` preferred), then
   `apps.json`. Written only by the older editor plugins; modern VS Code keeps
   its GitHub login in encrypted secret storage, which CodeBurn deliberately
   does not touch.
2. `~/.copilot/config.json`, then `~/.copilot/settings.json` (the CLI moved
   settings there in 1.0.35). The key holding the token is not documented and
   has moved between releases, so instead of guessing key names the parser
   takes the first string value carrying a GitHub access-token prefix
   (`gho_`, `ghu_`, `ghp_`, `ghs_`, `github_pat_`). `ghr_` refresh tokens are
   skipped: the usage endpoint rejects them.
3. `COPILOT_GITHUB_TOKEN`, then `GH_TOKEN`, then `GITHUB_TOKEN`, matching the
   Copilot CLI's own order, with `GH_HOST` read from the same environment as
   the host those tokens belong to. A GUI-launched app rarely inherits these.
4. `gh auth token`, which resolves keyring vs `~/.config/gh/hosts.yml` itself.
   The binary is located the same way `CodeburnCLI` locates codeburn. The host
   is read from that same `hosts.yml` (`GH_CONFIG_DIR`, then
   `XDG_CONFIG_HOME/gh`, then `~/.config/gh`) rather than by spawning
   `gh auth status`: gh writes the file for every login, keyring-backed ones
   included, so a file read answers without a second subprocess. The pick
   mirrors gh's own: `GH_HOST`, else the single configured host, else
   `github.com`.
5. A token the user pastes into Settings, stored in CodeBurn's own
   provider-scoped keychain item together with the host typed beside it. A
   fine-grained personal access token with the `Plan: Read-only` permission is
   enough. Settings refuses a host no endpoint can be derived from at the
   field, so an unaddressable host never reaches the keychain record.

The Copilot CLI's own keychain item (generic password service `copilot-cli`)
is deliberately **not** read. It is written by a Node keyring library, so
`/usr/bin/security` is not in its partition list and every read would raise the
macOS "allow access?" dialog; a user who clicks Deny would see it again on each
refresh. Rung 4 reaches the same users anyway, because the Copilot CLI itself
falls back to gh.

Rung 4 costs a process spawn, so its answer is cached for `probeCacheTTL`
(5 minutes) and dropped on disconnect and before the one 401 re-read.
`hasCredential` is the cheap eligibility answer and never spawns: it
approximates rung 4 with an installed `gh` binary.

Rungs 2 to 5 are the menubar's. The CLI (`src/quota/copilot.ts`) and the
Electron surface (`app/electron/quota/copilot.ts`) still implement only rung 1,
whose files already carry the host their token belongs to.

### GitHub Enterprise Cloud hosts (`*.ghe.com`)

The endpoint is not fixed to dotcom. GitHub Enterprise Cloud with data
residency puts an enterprise on its own hostname, `<tenant>.ghe.com`, whose API
lives at `api.<tenant>.ghe.com`, and a token minted there is not valid on
api.github.com. So a credential carries the host it was read from —
`hosts.json` is keyed by host, and newer `apps.json` files key by
`<host>:<app id>` — and the request goes to
`https://api.<tenant>.ghe.com/copilot_internal/user` for an enterprise host and
to `https://api.github.com/copilot_internal/user` for `github.com` or for a
source that genuinely carries none (an app-name `apps.json` key, an
environment token with no `GH_HOST`, a gh login with no `hosts.yml` entry, a
pasted token saved before the host field existed). Every menubar rung can name
a tenant: the credential files are keyed by host, the environment rung reads
`GH_HOST`, the gh rung reads gh's `hosts.yml`, and the pasted rung saves the
host beside the token (#1306). The token and the host
always come from the same entry: with several hosts signed in, `github.com`
wins, otherwise the first `.ghe.com` tenant in sorted order, so the pick is
stable across reads; with exactly one, that host is used. A host neither rule
can address — a self-hosted GitHub Enterprise Server install, which CodeBurn
does not support — fails with a message naming that host rather than falling
back to api.github.com, because dotcom would reject the credential anyway and
must never receive it. Every host source is untrusted text, `GH_HOST`, gh's
`hosts.yml` keys and the pasted host included: the normalized host is
character-validated before any URL is built, because a value like
`evil.com?.ghe.com` passes the `.ghe.com` suffix check but would build a URL
whose host is `api.evil.com` and hand it the Authorization header.
Unreachable-host and HTTP failures name the host tried,
so the symptom is no longer a bare "Temporarily unavailable". Settings shows
which host answered in the Copilot connection row. `CopilotHostEndpoint`
(macOS) and the exported helpers in `src/quota/copilot.ts` (CLI) hold the
derivation and the host pick.

## Session view

`codeburn sessions --id <id> --why` and the desktop Sessions view open a Copilot session from CodeBurn's stored session data, read through `src/providers/copilot-session-why.ts`, which builds it with the same code as the Antigravity view (`src/stored-session-why.ts`). A session the cache does not hold yet is read in memory the way a refresh of Copilot serves it. Nothing is written to or deleted from the cache folder either way. Titles, prompts, tool names, file paths and shell commands pass through the same secret masking as Claude Code step labels.

- **Totals** are the session's calls as the report serves them: the events of one API call are one call, the calls of one prompt one turn, and a store row paired with a call of the same prompt shows as that call, with the row's tokens and cost on it. A helper's calls are counted under the helper, so the session's cost, calls and tokens plus its helpers' equal the report's, and the same holds for each prompt.
- **Turns** are the stored turns with their stored prompt, cut and masked as in the Antigravity view. Each call is a model step with its model, cost and tokens, running for the request time of its store row (`duration_ms`). Its tools follow it in request order under their common names, with the file a read, edit or create names, or a shell step's command shown as the Claude Code view shows one (its label and `detail.command`, masked). Tool output and error text are never shown.
- **Times:** a tool step runs from its `tool.execution_start` for the time to its `tool.execution_complete`; a step with no recorded start or end has no length (`end = start`). A call with no readable time sits at the start of its prompt.
- **Failed** steps are marked one by one, with `error.exitCode` the recorded exit code (or null) and `error.cause` one of `denied`, `failure` or `non-zero exit`.
- **Result size:** a step's `resultChars` is the length of its `result.content`.
- **Helpers:** each helper run is one helper under the prompt that started it, with its type, models, calls, cost and its own steps, drawn from its first call as in the Antigravity view. A helper call names its run by an opaque id stored on the call (a hash of the starting request's id); no helper prompt or task is stored or shown.
- **Stopped steps:** in a call a user abort marked interrupted, a step that started and never completed is failed with `error.cause` `interrupted` and no exit code. Its other steps and other calls are unchanged.
- **Compactions** are listed under the prompt that owns the first call after them (its own calls or its helpers'), if that prompt had started by then, else under the last prompt started by then. A prompt starts at the earlier of its `user.message` time, which its first call stores, and its first call. Sources: a store row with `initiator` `compaction`, else a `session.compaction_complete` with `success: true`; each row stands for the nearest such event within two minutes, one to one. A turn of store rows only is no prompt. The stamps reach the view only, not the served calls. A CLI session's first journal call stores the stamp of each such event; nothing else of the event is kept.
- **Findings:** costly prompts, tool-heavy prompts, re-reading, helpers, idle gaps and slow model calls, as in the Antigravity view. Idle gaps are not produced in a prompt that ran a helper.

## Caching

None for the JSONL sources. The OTel and session-store sources use the durable cache (see above).

## Deduplication

Legacy JSONL and transcript sessions dedupe per `messageId`. Core chat sessions dedupe per `copilot-chatsession:<sessionId>:<requestId>`, and are not discovered when an OTel source is present. Session-store rows dedupe per `copilot-store:<sessionId>:<rowId>:<hash>` (the hash covers `created_at`, token counts, and model, so a same-path DB reset reusing AUTOINCREMENT ids cannot alias a different request onto a cached key); usage records no message owns per `copilot:<sessionId>:record:<source>:<sequence>:<usage id>`; shutdown rollups per `copilot:<sessionId>:shutdown:<model>:<n>`, with serve-time residuals synthesized (never cached) under `copilot:<sessionId>:shutdown-residual:<model>:<leg>`. JetBrains `.db` turns dedupe per `copilot:jb:<conversationId>:<turnIndex>` (a per-conversation index, plus reply-content dedup within each conversation). These sources otherwise touch disjoint locations from the VS Code / CLI sources.

If a workspace hash contains at least one `chatSessions/*.jsonl` or flat `chatSessions/*.json` file, the provider skips that hash's legacy `GitHub.copilot-chat/transcripts/` directory. The core chat session journal is the modern token-bearing source for the same conversations, so reading both would inflate call counts.

## Model inference

Copilot does not always tag the model on each message. The parser infers it from the tool-call ID prefix:

| Prefix | Inferred model family |
|---|---|
| `toolu_bdrk_`, `toolu_vrtx_`, `tooluse_`, `toolu_` | Anthropic |
| `call_` | OpenAI |

See `copilot.ts:176-213`.

## Sharp edges

- **A day sealed on a short store snapshot stays short.** Reconciliation
  converges — the residual retires as rows land — but the daily cache seals a
  finalized day once and only re-derives it on a version bump. The two
  realizable ways to seal a short snapshot are both closed: a session that
  shuts down mid-pass (the store is read after every journal, and a
  cache-served store that moves mid-pass holds the watermark) and a compacted
  leg (its interval now starts at the compaction). What remains is a store that
  is behind its journal with no local signal at all — rows pruned, a restore,
  a snapshot taken by something outside this process. There is no detector for
  it: `rollup > rows-in-interval` is exactly the shape of legitimate partial
  coverage (a store adopted mid-session has it permanently), so fencing on it
  would hold the watermark forever. Stated plainly: that day is a permanent
  under-report and the watermark advances past it. It is not a stall, and the
  next parse's larger derivation cannot reach back to fix it.
- **A compaction's own summarization call may serve twice.** See the interval
  anchor above; bounded at one request per compaction, direction is over-serve.
- **Pairing is ambiguous inside the 2-minute window.** A crash-only row within
  two minutes of a request whose own row is missing can pair against it,
  under-counting `apiCalls` by one. Tokens stay exact.
- **A session with both usage rows and trace records may count input
  twice.** Trace calls and store rows of the same session id both serve their
  input; this is unchanged by the call, turn and cost rules and waits on real
  trace data to confirm.
- **A model string that cannot match its rollup's** (the empty-model `unknown`
  key) is invisible to per-model reconciliation, so both representations serve:
  over-serve, never lose.

## Quirks

- `toolRequests` can be missing or non-array on older sessions; the parser guards against that (`copilot.ts:126`, `:260`).
- When `outputTokens` is missing the parser falls back to char-counting (`CHARS_PER_TOKEN = 4`, `copilot.ts:252-254`).
- A single chat may be mirrored across both legacy and transcript paths if the user upgraded; the dedup `messageId` collision handles this.

## When fixing a bug here

1. Determine which schema reproduces the bug. The two parsers share little code on purpose; do not unify them unless you understand both formats.
2. If the model is misidentified, look at the tool-call ID prefix list and consider whether a new prefix should be added.
3. New fixtures go under `tests/fixtures/copilot/` and are referenced from `tests/providers/copilot.test.ts`.
