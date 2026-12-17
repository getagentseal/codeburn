# Codex

OpenAI Codex CLI.

- **Source:** `src/providers/codex.ts`
- **Loading:** eager (`src/providers/index.ts:2`)
- **Test:** `tests/providers/codex.test.ts` (1075 lines)

## Where it reads from

`$CODEX_HOME` if set, otherwise `~/.codex`. Active sessions are nested by date:

```
~/.codex/sessions/<YYYY>/<MM>/<DD>/rollout-*.jsonl
```

Archived sessions are stored in a flat directory and are included in usage reports:

```
~/.codex/archived_sessions/rollout-*.jsonl
```

The active-session discovery walk uses strict regex (`^\d{4}$`, `^\d{2}$`) on each path component.

Reports also read the optional `session_index.jsonl` in each discovered Codex
home (`CODEX_HOME`, launcher/billed homes and supported WSL homes). The newest
valid `thread_name` for a session `id` supplies its display title, including
archived sessions. `updated_at` orders names; ties and undated records use the
last valid line. Names use the existing 200-character display bound and control
character sanitization. Missing, unreadable, malformed or blank entries keep the
existing title/ID fallback. Non-files and indexes over 64 MiB are ignored.

Names are overlaid when returning a report, so renames appear even on memory or
disk usage-cache hits. The index and cached usage are never rewritten by this
lookup; session IDs, token counts and costs remain unchanged.

## Storage format

JSONL. Validation of the first line is **structural**: it must parse as JSON, have `type === "session_meta"`, and carry a `payload` that is a plain object (not missing, not a scalar, not an array). Files that fail this check are silently skipped.

`payload.originator` is deliberately **not** part of the check. It is a free-form client identity string, not a format marker: Codex CLI writes `codex-tui` / `codex_exec` / `codex_cli_rs`, Codex Desktop writes `Codex Desktop`, and third-party frontends driving `codex app-server` write their own values (`t3code_desktop`, `JetBrains.IntelliJ IDEA`, ...) into structurally identical rollouts. Gating discovery on the spelling silently dropped those sessions from every report and required a new allowlist entry per client (issues #626, #873). Directory ownership decides the provider instead: `codex.ts` is the only provider that reads `~/.codex`, and the walk only visits `rollout-*.jsonl` under the strict `YYYY/MM/DD` path or `archived_sessions/`. `originator` is still parsed into the session meta entry, but nothing downstream reads it.

Because admission no longer implies a known client, every payload field is treated as untrusted JSON. `payload.cwd` in particular is type-guarded before it reaches `sanitizeProject` (discovery) or `projectPath`/`workingDirectory` (parse): a non-string `cwd` falls back to the `unknown` project instead of throwing out of `discoverSessions`, which `safeDiscoverSessions` would have turned into an empty session list for the *entire* provider.

The first line read is capped at 1 MB (`FIRST_LINE_READ_CAP`). Codex CLI 0.128+ embeds the full system prompt in `session_meta`, which can run 20-27 KB; the cap leaves headroom while bounding memory if a corrupt file has no newline.

## Caching

`src/codex-cache.ts` writes `~/.cache/codeburn/codex-results.v<n>.json` (or `$CODEBURN_CACHE_DIR/codex-results.v<n>.json`). The unsuffixed `codex-results.json` is left for older binaries; a matching-version copy is adopted once and never overwritten. Each entry is keyed by absolute file path and validated against `mtimeMs + sizeBytes`. Cached entries are returned wholesale.

A session that yielded zero parseable lines does **not** write to the cache (`codex.ts:419`); this prevents a transient read failure from pinning an empty result against a fingerprint.

## Deduplication

Forked rollouts copy the parent's history before their own work. Replays with
the parent's original timestamps remain replay records until timestamps reach
the fork's `session_meta`; re-timestamped history is treated as a burst while
each event is within one second of the previous replay event. The first larger
gap ends the burst, so a real first turn 3.5-4.8 seconds after the fork is not
discarded by a fixed five-second window. Replayed cumulative snapshots still
advance the parser's delta baseline without producing calls, and the shared
parent key continues to deduplicate exact replays after the burst. The boundary
state is stored with the incremental Codex resume checkpoint.

Four layers, in order:

1. **Usage-source handover**: newer rollouts emit a top-level `token_usage_record` before the matching `token_count`. Count legacy `token_count` events until the first record with recognized numeric usage counters, then use response records alone and suppress later twins/re-emissions. An empty or malformed record does not switch sources. This captures work that a compacted or interrupted turn's `token_count` can omit.
2. **Byte-identity collapse (#257)**: before that handover, a `token_count` event whose `info` payload is byte-identical to the previous event's is a re-emission of the same event, not a new request, and is skipped regardless of cumulative presence. Measured on public rollouts (53 sessions / 1313 events): 603 are such repeats.
3. **Equal-cumulative guard**: with `total_token_usage.total_tokens` present, an event whose cumulative total equals the predecessor's is skipped.
4. **`seenKeys` cross-session key**: response records use their `response_id` under the fork-parent/session namespace, so replayed records collide with the parent. A record without an id uses its physical path and line offset. Legacy cumulative events use `codex:<forkedFromId|sessionId>:<total>:<input>:<cached>:<output>:<reasoning>`; without cumulative identity they use `codex:record:<path>:<line offset>`.

Estimated events that fall back to char-counting use `codex:<sessionId>:<timestamp>:est<n>`.

## Native tool attribution

`web_search_call`, `tool_search_call`, and `image_generation_call` are recorded
as `WebSearch`, `ToolSearch`, and `ImageGeneration`. `event_msg/item_completed`
records whose item type is `WebSearch` share the same `WebSearch` identity.
Persisted WebSearch extension items also appear with `type: "Extension"` and
`kind: "web.search"`; only that explicit kind maps to `WebSearch`.
Repeated status updates and mirrored records collapse by their stable item id
(or `call_id` for tool search); records without one remain distinct because
query or result text is not a safe identity. The exception is the id-less
`web_search_call` that Codex builds of May 2026 write right after each
`item_completed` WebSearch: it repeats that item's action and is not counted
again.

The first observed status records activity, whether partial or completed. Native
items add tool attribution only: they do not change token usage,
`webSearchRequests`, or cost. Fork replay suppression compares native item IDs
against the readable parent's native identities, so a new item can count before
the usage replay anchor while an exact parent item stays suppressed. Items
without IDs or without a readable parent retain burst suppression. When a
native tool item arrives
after the final usage record in its task, it is attached to that task's last
call. Large image results and search result arrays stay out of the compact
decoded entry; the decoder scans direct id/type/kind fields and copies only
bounded field windows.

## Recorded effort

`turn_context` records the reasoning effort selected for the turn
(`payload.effort`: `none`, `minimal`, `low`, `medium`, `high`, `xhigh`,
`max`, `ultra`). The parser binds it to the calls that turn produced —
by `turn_id` on the `token_usage_record` path, by the active context on
the legacy `token_count` path — and only when the context's model matches
the call's model. A context with no usable level clears the active
setting instead of carrying an older one forward, fork-replayed contexts
establish nothing for the fork's own calls, and unmatched compaction
requests stay unrecorded. The level is display metadata on the call
(`effort`, shown by `codeburn sessions`); it never changes tokens, calls,
or cost, and it is never inferred from current config or thinking-token
counts. The active context and a bounded turn map ride the append-resume
state so a resumed decode binds the same levels as a full one.

## Quirks

- Newer Codex builds emit one `token_usage_record` per model response with a `response_id`. Those records are the preferred usage source from the first usable record onward; earlier `token_count` events in a mixed rollout still count, and malformed records leave the legacy fallback active.
- Older rollouts use `token_count`: `last_token_usage` is used directly; cumulative-only events compute deltas against the prior turn; events with neither usage field estimate from message text length (`CHARS_PER_TOKEN = 4`).
- Sessions can open with a `token_count` event carrying `info: null` (the rate-limit ping); these take the char-count estimate path, not the dedup path, unless a newer usage record has already switched the source.
- `prevCumulativeTotal` is initialized to `null`, not `0`. A session whose first event reports `total = 0` would otherwise be dropped as a "duplicate" of the initial state. `prevInfoIdentity` (the byte-identity string) is persisted in the resume state alongside it.
- `prev*` token counters are advanced on every counted `token_count` event, including ones that used `last_token_usage`. Earlier code only updated them on the fallback branch, which double-counted any session that mixed modes.
- OpenAI counts cached tokens **inside** `input_tokens`. The parser subtracts them so the rest of the codebase can assume Anthropic semantics (cached are separate).

## Session view

`codeburn sessions --id <id> --why` and the desktop Sessions view open a Codex session from CodeBurn's stored session data, read through `src/providers/codex-session-view.ts` with the shared stored-session code (`src/stored-session-why.ts`). A session the cache does not hold yet is read in memory the way a refresh serves it; nothing is written either way. Titles, prompts, tool names, file paths and shell commands pass through the same secret masking as the other views.

- **Totals** are the session's calls as the report serves them, with the same reader and prices: the session's cost, calls and tokens plus its helpers' equal the report's, and each model step's cost is its call's stored cost, so the steps add up to the session.
- **Turns** are the stored turns with their stored prompt. Codex's wrapper blocks (session context, AGENTS.md, notices) are never shown as a prompt: in a rollout without task ids, closed wrapper blocks at the start of a message are dropped, and a message of wrapper text only shows as a system prompt with no text. A prompt the reader cut at 500 characters drops its last word, so a secret cut there is never shown in part.
- **Steps:** each call is a model step, followed by its tools in the order the reader counted them. A shell step shows its command (from `exec_command` and `shell` calls; code-mode `exec` scripts store none), an edit the first file its patch names, one step per patch. A failed or stopped step shows as an error with its recorded exit code and cause. A tool step runs from the time its item was written for the time Codex recorded; a model step starts no later than its first tool and ends at its usage line. Tool output, replies and error text are not stored and not shown.
- **Prompts** show their compactions (stamped on the call after each one) without an extra step, and a prompt's wall time is the task length Codex recorded when that is longer than its calls.
- **Helpers:** a helper rollout that keeps its parent's session id stores an opaque run id on each call (`helperRun`) and its role as the helper's type; its calls are one helper under the prompt that ran when its first call came, never a prompt of their own. A reviewer's responses, from its own rollout or written into the parent's, are one `reviewer` helper per prompt. A helper's task is the first line of the first prompt stored for its turns (its spawn message), never wrapper text. Steps are listed in start order, each call's tools after it in their order. A helper's copied history is never stored as calls (see Deduplication), so it is not drawn as work; the reader stores only how many lines it copied (`copiedItems` on its calls), and the view shows that count as one line on the helper, or under the totals for a fork opened on its own. Helpers with their own session id open as sessions of their own and name the session that started them (`parentId`). A fork the user made opens as its own session and names the session it came from (`forkedFrom`); it is never drawn inside that session. The sessions list folds helper and guardian sessions, and their own helpers, into the root session's row, so that session's view draws each as a helper too (titled by its thread name, under the helper that started it), and its totals match the row.

## Live quota (ChatGPT subscription)

Separate from the log parser above: the desktop app and the macOS menubar read
live quota from `GET https://chatgpt.com/backend-api/wham/usage` using the Codex
OAuth token. Two independent implementations of the same decoder, which must be
kept in sync:

- `app/electron/quota/codex.ts`: `decodeCodexUsage()` is the pure, exported decoder.
- `mac/Sources/CodeBurnMenubar/Data/CodexSubscriptionService.swift`: `decodeUsage()`.

### Seat-based plans (Plus, Pro, Team)

`rate_limit.primary_window` / `secondary_window` carry `used_percent`,
`reset_at` and `limit_window_seconds`. The window *label* is inferred from the
duration (5-hour, Weekly, …), never from the plan, because window size is dynamic per
account. `additional_rate_limits[]` holds per-model limits (Codex Spark, etc.)
and is only surfaced when utilization is non-zero.

### Credit-metered plans (Business, Edu, Enterprise on flexible pricing)

These workspaces have **no rate-limit windows**: `rate_limit` comes back
`null`. Usage scales with credits, and an admin sets a monthly per-user credit
allowance. That allowance is the account's only limit and lives in
`spend_control`:

```jsonc
"spend_control": {
  "reached": false,
  "individual_limit": {
    "source": "workspace_spend_controls",
    "limit": "10000",              // string
    "used": "3028.9909675121307",  // string
    "used_percent": 30,            // number
    "remaining_percent": 70,
    "reset_after_seconds": 441896, // time *remaining*, not window length
    "reset_at": 1785542400
  }
}
```

Notes that have bitten us:

- **Number encodings are mixed within the same object**: `limit` and `used`
  arrive as strings while `used_percent` arrives as a number. Every numeric
  field is decoded flexibly (number | string) on both sides.
- **`reset_after_seconds` is not the window length.** Pace projection needs the
  whole-window duration, so it is derived as the calendar month preceding
  `reset_at`, resolved in **UTC**: `reset_at` is a UTC boundary, and a local
  calendar would make the month length depend on the viewer's timezone (a
  2026-03-01Z reset spans 28 days in UTC but 31 in Toronto).
- Two other positions for this object have been observed in other clients
  (top-level `individual_limit`, and nested under `rate_limit`), in both
  snake_case and camelCase. All are accepted; `spend_control` wins.
- `credits.has_credits` means the account settles in **credits, not dollars**, so
  `credits.balance` must not be rendered with a currency symbol in that case.
  `credits.unlimited` means credit-metered but deliberately uncapped.
- **`has_credits` is not "is credit-metered".** The live Enterprise workspace
  above is credit-metered (it has a `spend_control` allowance) yet reports
  `has_credits: false` with a `null` balance, so the flag tracks whether the
  account holds a *credit balance*, which is orthogonal to the allowance. Do not
  derive one from the other. The `has_credits: true` rendering path has not been
  observed against a real account; if a seat-based account ever reports it
  alongside a dollar balance, the footer would drop the `$` and round to whole
  units.

### `plan_type` cannot distinguish Business from Enterprise

A live ChatGPT **Enterprise** workspace reports `plan_type: "business"` on this
endpoint, and the `id_token`'s `https://api.openai.com/auth → chatgpt_plan_type`
claim says `"business"` too, even though ChatGPT's own workspace switcher
displays "Enterprise". Neither source carries the distinction, so the label
CodeBurn shows is faithfully what OpenAI returns. Do not try to infer a tier
from the presence of a spend control.

The switcher renders from the accounts endpoints, and **those are not reachable
with a Codex token**, verified against a live Enterprise workspace:

| Endpoint | Result |
| --- | --- |
| `/backend-api/accounts/check/v4-2023-04-27` | 403 |
| `/backend-api/accounts/check` | 403 |
| `/backend-api/me` | 403 |
| `/backend-api/settings/account_user_setting` | 403 |

Not an expiry or a missing-header problem: the same token returns 200 on
`/wham/usage` (and on `/backend-api/gizmo_creator_profile`) in the same run. The
Codex OAuth access token carries scopes `openid profile email offline_access
api.connectors.read api.connectors.invoke` with audience
`https://api.openai.com/v1`, with no ChatGPT web-app account scope, so the accounts
surfaces reject it by design. Adding a `ChatGPT-Account-Id` header does not
change this. **Business is therefore the correct label to display**; closing
this gap would need a different credential, not a different endpoint.

Composite tiers (`enterprise_cbp_usage_based`, `self_serve_business_usage_based`)
*are* normalized down to their base tier before lookup.

### Reset credits

`rate_limit_reset_credits` is carried inline on the usage payload
(`available_count`, and sometimes `applicable_available_count` — how many can be
applied right now). The dedicated `GET /wham/rate-limit-reset-credits` endpoint
is only called when the inline block is absent or non-zero. It is the sole
source of the per-credit list — `id`, `reset_type`, `status`, `granted_at`,
`expires_at` — so the "next expires" caption and the "latest grant" caption are
both omitted on the inline path.

**Banked resets.** OpenAI sometimes grants an account an extra reset out of
band. A credit whose identity (`id`, else its raw `granted_at`) has not been
seen before is a new grant, and the menubar notifies once per credit. The seen
set lives in `codex-banked-resets.json` in the CodeBurn cache directory, written
the same way `subscription-snapshots.json` is. Rules that matter: the first
observation is a baseline, a disappearing credit was spent and is not an event,
and an absent or malformed credits payload is *no opinion* — never an empty
account — so a failed fetch cannot cause a re-announcement on reconnect. The CLI
reads the same inventory from the inline block only; it never calls the
companion endpoint.

Nothing in the payload distinguishes a granted-but-not-yet-usable credit from a
usable one: there is no `available_at`, no pending status, and `granted_at` has
only ever been observed in the past. The earliest warning CodeBurn can give from
this source is therefore "it just landed", not "it lands at 5pm".

## When fixing a bug here

1. Reproduce against a real `rollout-*.jsonl` if you can. Drop a redacted copy under `tests/fixtures/codex/` and reference it from `tests/providers/codex.test.ts`.
2. If the bug is "zero tokens reported", first check whether the file is being skipped by `isValidCodexSession`.
3. If the bug is "tokens counted twice", look at `prevCumulativeTotal` and the prev-counter advancement.
4. If you change the dedup key shape, run `tests/providers/codex.test.ts` and `tests/parser-filter.test.ts` together; cross-provider dedup happens via the global `seenKeys` Set.
