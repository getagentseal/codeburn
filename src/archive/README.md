# Archive internals

## Consumer inventory

`status --format menubar-json` emits the `MenubarPayload` in
`src/menubar-json.ts`. The Electron menu bar and Windows tray consume the
headline and compact breakdowns below; the desktop renderer consumes the same
payload through `/api/usage` (and `/api/devices` for combined scope), but asks
for a period/provider/range independently and uses the additional detail rows.
The level is the lowest archive fact needed to produce the value.

| Payload field(s) | Menu bar | Desktop main views / request | Level; tools included | Claude archive coverage |
| --- | --- | --- | --- | --- |
| `generated`, `current.label`, `currency` | Display stamp, period and currency | Overview hero; `/api/usage?period=&provider=&from=&to=` | request/display | Can today (metadata; currency is outside the log). |
| `current.cost`, `calls`, `sessions`, `sessionCountBasis`, `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `cacheHitPercent`, `codexCredits`, `estimatedCostUSD`, `costBasis` | Headline card | Overview hero and token cards; same request with optional `combined` device totals | call; all discovered tools, Claude rows exact | Can today for Claude calls and usage; credits and estimate/basis are provider/accounting additions, not Claude log facts. |
| `periodTotals`, `streak`, `history.daily[]` (`date`, `cost`, `savingsUSD`, `calls`, token fields, `topModels[]`) | Trend, streak and period switching where supported | Overview chart, heatmap and period headline; period totals prevent mixed generations | day/call; all tools in the selected query | Can today for Claude `days` and calls; savings is a pricing/config derivation. |
| `current.providers`, `providerDetails[]` (id/label/cost/calls/usage/exclusion/tokens/sessions) | Provider picker and split | Overview provider filter and provider cards; request changes `provider` | call/session; all tools, grouped by provider | Can today for Claude; other tools require their adapter. |
| `current.topModels[]` (cost, calls, savings, optional token counts) | Model glance | Overview Models table (all rows; period/provider request) | call | Can today for Claude model and usage; savings baseline is a small addition to translator/pricing inputs. |
| `current.topActivities[]`, `oneShotRate`, `modelEfficiency[]`, `workflow`, `topReworkedFiles[]` | Compact activity/efficiency hints | Overview activity, workflow and rework cards; same `/api/usage` request | turn/call; Claude and all providers with parser support | Can today for Claude turns, edit tools and calls; correction timing is a small addition (persist turn-to-turn timestamps). |
| `current.topProjects[]` and nested `sessionDetails[]`, `current.topSessions[]` | Top-project/session glance | Overview/Spend project and session drill-down | session/call/day | Can today for Claude cwd/session/date and calls; project checkout identity is a small addition to source metadata. |
| `current.tools[]`, `skills[]`, `subagents[]`, `mcpServers[]` | Tooling summary | Spend tooling tables and desktop breakdowns | tool use/turn | Can today for Claude tool-use names and paths. Skills, subagents and MCP attribution need a small addition: retain their source metadata as typed tool-use attributes. |
| `current.localModelSavings`, `retryTax`, `routingWaste`, `unpricedModels`, `pricingCoverage` | Savings/quality hints | Overview efficiency, routing and pricing warnings | call/turn/model | Cannot be recovered from Claude archive alone: requires current pricing/config and classifier/retry derivations; archive can supply the underlying calls. |
| `current.pullRequests`, `byBranch`, `identities` | Optional badges/splits | Overview PR, branch and account panels; same request, PRs can be disabled | turn/session/call | Cannot today: Claude lines may contain evidence, but no archive query facts or stable translator output exists for these. Small addition: typed attribution rows keyed to the archived line. |
| `optimize` (`findingCount`, `savingsUSD`, `topFindings[]`) and `plugins` | Findings badge | Optimize view; plugins are rendered only by known clients | session/project/request | Cannot today: findings depend on live config/files and plugin output, not transcript facts. |
| `liveSessions`, `stale`, `hydration` | Live/progress freshness indicators | Overview freshness banner and live-session display | request/session | Cannot today from a completed archive: these are live filesystem/serve state. |
| `cursorSync`, `claudeConfigs` | Provider/config controls | Settings/provider controls | request/device | Cannot today: machine configuration, not Claude transcript content. |
| `history.timeline`, `combined`, `combinedDevices`, `telemetrySnapshot` | Not used | Timeline chart; combined device cards/details; telemetry event | turn/day/device/request | Cannot today from Claude archive alone: timeline can be derived as a small addition from turn timestamps, while device and telemetry values are external aggregation. |

Archive facts currently translated for Claude are: session id and cwd,
prompt-line turn number, assistant message/call id, model and token usage,
tool-use id/name/path, edit classification, errors, timestamp and day. Every
kept JSONL line remains available for `show`, so prompt/reply text and metadata
are archived even when no compact database column exists. The archive has no
Claude-specific fact today for PR/branch/identity attribution or the
optimization/plugin/configuration surfaces.

An archive consists of `archive.sqlite` and `archive.sqlite.frames` in the
archive cache directory. Keep them together. The SQLite database holds the
frame index, shared blobs, source checkpoints and query tables. Each nonempty
frame occupies one independently compressed range of the second file.

## Module map

| Modules | Responsibility |
| --- | --- |
| `cli`, `build` | Parse experimental commands, run a build and report progress and errors. |
| `adapter`, `translate` | Register tools, extract compact events and translate them in source order. |
| `plan`, `window`, `read` | Discover changed JSONL tails, split reads at newlines and assemble frames. |
| `pipeline`, `worker` | Dispatch bounded batches and deliver results in discovery order. |
| `filter`, `images`, `secrets` | Drop request dumps, stub images and file reads, trim output, remove signatures, share boilerplate and redact secrets and email addresses. |
| `codec`, `frame-file` | Compress, append, locate and decode frame bytes. |
| `schema`, `database` | Define typed rows, run migrations, acquire the writer lock and open read snapshots. |
| `writer`, `commit-sql`, `indexer`, `derive` | Commit checkpoints, write facts and pointers, assign ownership and maintain daily totals. |
| `queries`, `replay`, `verify` | Query snapshots, rebuild derived tables and check stored rows against an independent replay. |

## Adding a tool

Implement `ArchiveAdapter` and register it in `adapters`. Give the tool a
stable provider name, version numbers and filter rule names. The provider
scopes source identities, event ownership, totals and derivation state.

1. `plan` receives this provider's saved sources. Return discovery order,
   skipped count, errors and an ordered stream of changes. Keep each source's
   changes contiguous. Mark its first and last changes and set `reset` on
   the first if previous frames should be superseded. Report a read failure
   as an error change so the build can discard that source's partial writes.
2. Encode the resume position as an opaque string. The adapter decides how
   to read after it. Frame ranges are contiguous logical positions starting
   at zero. Implement `validCursor` to check a checkpoint against a range end.
   A list can encode its next integer index. For JSONL, reuse `planFiles`
   and `validFileCursor`. The file cursor holds a device/inode fingerprint,
   the last complete newline offset and observed size. A change of identity
   or a smaller size resets the source. An unchanged partial line waits for
   growth without reopening the log. Vanished sources keep their existing
   rows and discovery ranks.
3. Produce filtered JSON records, metrics, blob references and one compact
   event per kept record. `extract` runs on the filtered object during both
   import and replay. A `JsonlAdapter` supplies discovery, fast drop detection,
   a window-local filter and a test for dependencies on earlier windows.
   A filter may set `unchanged` when the original UTF-8 bytes are safe to
   archive verbatim. The encoder then uses them directly. Otherwise supply
   `serialized` for kept records or omit both fields to drop the record.
4. Create one translator per source, restoring its serialized state unless
   resetting. Pass that same translator with every change for the source.
   Its `translate` method consumes compact events in order and yields one
   `IndexedLine` per archived record. Preserve unknown facts as null. Use
   `serialize` to save deterministic state sufficient to resume at the next
   record. Claude saves the current session, per-session turn and time anchor,
   carried working directory and read paths. A copied result can refer to an
   already completed read.
5. Call IDs default to the event ID. A translator can specify a common
   `groupId` for several calls on one line. Same-key calls at the same
   pointer share ownership. To correct a group, invoke `replace` before
   yielding the replacement. It removes that source's previous group and
   returns its timestamp. Claude uses this to preserve the first date of
   a streamed message and to replace advisor usage alongside its parent.

See `tests/archive-adapters.test.ts` for a JSONL tool that records models
and usage separately and a list-backed tool that uses integer positions.

## Workers and second reads

The JSONL planner batches up to 32 windows or 2 MiB of nominal input.
A window may extend through the next newline. Workers filter, extract compact
events and compress independently. The main thread reduces results in order.
The pool reserves one core for the main thread and budgets one worker per
8 MiB of input and 256 MiB of available memory. Fewer than two workers
means a local read. At eight workers, reusable input buffers take about
8 × 3 MiB and queued replies at most 8 × 8 MiB. The pool requests a 2 MiB
young generation per worker. The active reply and its decoded objects,
other heap allocations, compression buffers and SQLite add to that budget.

The reader checks the preceding byte at a window boundary and scans ahead
for the end of a split record. It may read that tail again to assemble the
record. A split record over 1 MiB that cannot be dropped cheaply runs locally
when its turn arrives. Records over 64 MiB including the newline are skipped
and reported in `oversizedLines` and `bytesSkipped` unless dropped by a rule.
A batch whose serialized reply exceeds its slot is read again locally.
If a speculative filter lacked a dependency that an earlier window supplied,
the adapter requests a second read with the source translator's context.
This lets a tool result resolve a file read from an earlier build.

Frames without kept lines occupy zero bytes. Statistics estimate compressed
bytes by kind and rule from each group's share of retained bytes. Frame
totals are exact.

## Commit, ownership and recovery

SQLite WAL readers use snapshots. The writer holds `BEGIN IMMEDIATE` while
planning and writing. A new archive first publishes its empty schema.
Build completeness describes the whole build; individual days can remain incomparable while a build is complete when unread tails are bounded to those days.
Multi-window sources use a savepoint. A read or JSON error rolls back that
source and truncates its uncommitted frame bytes. A timed stop checkpoints
the complete prefix and marks the build incomplete. A worker or database
failure aborts the transaction. The writer flushes frame bytes before
committing their locations, cursors and translator states together. The next
writer discards any uncommitted tail left by an interrupted build.

The earliest source in discovery order owns an ID. Missing IDs always count.
On first import the writer tracks claims in memory. It charges 128 bytes
plus two bytes per ID character against a 64 MiB budget. After exhaustion
or source rollback, SQL resolves ownership from surviving rows. Later builds
track changed identities and days. A discovery reorder reranks all identities
for that provider.

## Versions and replay

`schema.ts` defines SQLite's user version. Only builds migrate old archives.
Version 4 moves file fields into cursors and adds translator checkpoints.
Version 5 moves compressed bytes into the frame file. A layout migration
alone need not change derived data. Version 6 adds `source_coverage` with
aggregated incomplete intervals. Version 8 adds call weights in place;
existing calls weigh one. Version 9 adds the origin columns below in place,
empty until a replay fills them. Version 10 adds the detail tables and
columns below the same way. Version 11 adds `accounts`, filled by the next
build without reading logs again.

Bump the adapter's filter version for filtering changes and translator
version for changed facts or checkpoint formats. Each frame retains its
original filter version. Each fact carries both versions. The derivation
key includes provider, both versions, pricing configuration and time zone.
A changed key or missing checkpoint rebuilds the selected provider's
derived tables and translator states from active frames **before** planning
new tails, including for vanished sources. Replay uses the stored filtered
records without filtering them again. A build then reads every source whose
active frames an older filter version wrote again from the start, newest
first, and reports `sourcesReread`. A vanished source keeps its older frames;
`build`, `stats` and `days` report them as `olderFormat`, and `verify` counts
older frames whose source still exists in `olderFramesWithLogs`. Verification also decodes superseded
frames and compares reconstructed checkpoints, pointers and facts with the
read snapshot.

## Coverage and archive days

`archive days` stays comparable when coverage is incomplete. Its JSON keeps
`complete` for the whole result. Each day carries `comparable` and affected
days carry `skipReason`. `oldestAffectedDay` is the earliest affected day
inside the query or null when none is affected.

Coverage begins on the local day of the latest valid stored timestamp,
including non-call records. Unknown bounds are unbounded in either direction.
A never-read source uses its mtime as an inclusive upper bound only assuming
mtime is not backdated and no future-dated entries exist.

## Shadow comparisons

Set `"experimentalArchiveShadow": true` in `~/.config/codeburn/config.json`
to opt in for `serve --stdio`. The hidden `codeburn archive shadow --format json`
reads the setting, cumulative counters, recent mismatches and last build result.
Turning the setting off stops collection and keeps the existing diagnostics.

Startup and refreshes schedule a child process with a 256 MiB old-space limit
and below-normal priority. Helpers share a 60-second cooldown. Incomplete
steps continue after a 250ms pause, using a five-second catch-up budget and a
two-second keeping-up budget. Archive workers use at most half the available
cores and are capped at three. Each step reads newer files first and preserves
discovery ranks. `lastBuild.progress` reports cumulative files and bytes
remaining, the oldest affected day, and the current byte-rate estimate. A
missing child or worker disables shadow once.
The offline `scripts/check-cli-artifacts.mjs` checks staged CLI artifacts.

The helper saves the Claude slice of each durable day before rolling days
into the status headline. It uses the requested range and day selection
independently of the 365-day history window. Compact status uses the current
month. After replying, even on a memo hit, the helper compares the saved
figures with a fresh SQLite snapshot without waiting for the archive writer.

Only dates present on at least one side count. A missing day contributes
zero. Calls and available token totals must match exactly. Older cache
slices may omit individual token fields. Cost differences through 1e-9
are accepted. Comparisons start after the first committed step. `archive shadow`
reports when the last step finished (`lastCompletedStepTime`) and the local day
it started (`movingFromDay`). On or after that day, a difference counts once
per day as moving. Shadow skips are grouped
by reason and mixed days preserve both compared and skipped counts. Reasons
include filtered views, other providers, partial hydration, missing or
unreadable archives and incomplete builds.

Under the archive directory, `shadow.sqlite` stores counters, exact
`firstComparedTime` and `lastComparedTime` fields, the latest ten lines and
build state. Each line in
`shadow/mismatches.jsonl` contains only the time, local date, field, two
values, archive derivation key and product version. The file retains ten
lines. Counts are marked incomplete when diagnostic writes fail or when
`droppedRecords` is nonzero. Abandoned detail rows are bounded to the
ten-line tail and aggregate details spill to an atomic pending file for
graceful recovery on the next successful write.
## Served facts for other tools

`served.ts` registers one adapter per provider other than Claude. It reads
`readStoredSessions(provider)`: the sessions exactly as the report serves them,
from the session cache only, after every report-time cleanup (copied calls,
Copilot reconciliation, metered-over-estimate, Cursor import coverage,
first-seen turn de-duplication). A build never discovers sources, runs a
provider parser, reads live data, starts a process, opens the network or the
keychain. Run a report for the tool first; a stored section from another parse
version serves nothing, so the build counts as incomplete and changes nothing.

Each served session is a list-backed source `<provider>:session:<id>`. Each
record is one served call as a `CachedCall` JSON line keyed by its
deduplication key, plus the session, the key of its turn's first call, a
content hash and the turn's PR links. Records pass through redaction, image and
binary stubs and a 16 KiB string trim; a line over 64 MiB loses its tool lists.
The cursor holds the record count and a hash of every key and content. A new
key is appended. A changed call is appended and replaces the earlier row. A
key that disappears while its session is still served gets a tombstone line.
A session no longer served keeps its rows.

The translator stores calls with their day, cost, tokens and the report's
request weight: the requests a call stands for, and none for a supplementary
accounting row such as Copilot's reconciled rollup. Day totals sum weights.
A replaced call also replaces its tool and error rows.
Costs priced from tokens replay through `cachedCallToApiCall`; a served cost
that differs from that (billing records, reconciled rows) is kept on the
record. Turns follow the report's grouping, tool uses carry `mcp__` names,
errors come from `toolErrors` and `failure`. Edits and raw log lines are not
captured: `captures` says so and `stats` prints "not captured".

| Family | Tools | What a call brings |
| --- | --- | --- |
| Line files | Codex, Kimi Code, Kimi, Gemini CLI, Qwen, Droid, Pi, OMP, OpenClaw, Grok, Mux, DSH, Copilot CLI | tokens, model, time, tools, shell commands, errors where logged |
| Whole JSON files | Cline, Kilo Code, IBM Bob, Gemini chats, Mistral Vibe, Lingtai, Open Design | tokens per request, tools |
| Databases | OpenCode, Crush, Goose, Forge, Hermes, Warp, Zed, ZCode, Devin, Cursor, Copilot store | tokens or recorded cost, request counts |
| Live or remote | Antigravity, Vercel AI Gateway, Cursor sync | what the cache already holds; the build never calls them |

## Call origin

Each call records where it came from and who paid, as far as the log says.
`archive origin` sums counted calls and cost per month by surface, billing
and account, and names each account by its email where known.

| Column | Claude | Other tools |
| --- | --- | --- |
| `surface` | `claude-code-cli`, `claude-code-desktop` (the Desktop app's Code tab), `claude-desktop-agent` (the agent-mode folder), `sdk`, `clonk`, `unknown` | the tool name |
| `entrypoint` | the line's raw `entrypoint` word | null |
| `service_tier` | raw `usage.service_tier`; the API reports it for every credential, so it says nothing about billing | null |
| `billing`, `billing_evidence` | `api` with `model-id` for a Bedrock-shaped model, `subscription` with `rate-limit-window` in a session that hit one, else `unknown` | `subscription` or `api` from the call's recorded `billing` or `route`, else `unknown` |
| `account` | the session owner's identity id, else the identity id of the last identity mark for the call's config folder at or before its time, as `claude-identity.ts` resolves it; null when unattributed | null |

A Claude log line does not say whether a subscription or API credits paid
for it, and a call in a session without an owner line made before the first
identity mark has no account.
Claude Code on the web, claude.ai chat and programs calling the API directly
leave no local log. Account labels are not stored here; the identity log
holds them.

`accounts` holds one row per account seen in `calls`: its email and first
and last call time. Each build reads the email from the identity log's
`email` field and from the `oauthAccount` of each config folder's
`.claude.json`, the files `claude-identity.ts` already reads, and keeps an
email it learned after the account signs out. An account no source names has
a null email and shows by its hash. The email lives only in this table, never
in archived lines, and no sync, share, telemetry or export path reads the
archive.

## Claude details

Translator version 6 records every non-content detail Claude Code logs.
Facts hold names, counts, lengths, times and enumerations; prompts, commands,
arguments, hook command lines, titles and URLs stay in the archived lines.

| Where | What |
| --- | --- |
| `turns` | `origin` (`typed`, `human`, `peer`, `task-notification`, `meta`, `interrupt`, ...), `human`, `queued`, prompt characters, images, permission mode (`plan` is plan mode), built-in slash command or `custom`, wall time and message count from `turn_duration`, `interrupted` |
| `calls` | effort, thinking time and tokens, stop reason, cache-miss reason and missed tokens, one-hour and five-minute cache writes, requested model, attributed skill, MCP server, agent and plugin, git branch hash, tool-input stream time, speed, inference geography, server web requests, thinking display, `account_source` |
| `tool_uses` | outcome, result bytes (the original size when trimmed), duration, Bash background flag, timeout and timed-out time, interrupted, permission decision, source and reason type, denial kind, Agent type and resolved model, MCP server, Skill name |
| `edits` | lines added and removed from `structuredPatch` |
| `git_ops` | PR actions, PR links, commits, pushes and branch actions with host, repository and PR number |
| `compactions`, `api_errors`, `bash_edits`, `cost_snapshots`, `subagent_runs`, `hook_runs`, `mcp_failures` | one row per compaction, API error or rate-limit event, file changed by Bash, Claude Code cost snapshot per model, finished background agent, hook run and failed MCP server |
| `session_meta` | changes of version, model, worktree, git repository and platform; scheduled fires, killed agents, refusals, continuations, isolation |
| `local_names` | the git branch name behind each hash, local only and user chosen |

`human` counts a turn only when Claude Code marks the prompt as typed by a
person, or gives no mark at all as older versions did. Task notifications,
peer messages, compaction summaries, meta lines and interruption markers
keep their own turn number and origin with `human = 0`.

`account` comes first from the session's `session-owner` line, hashed like the
identity log, and otherwise from the identity marks; `account_source` says
which. A session that hit a five-hour or seven-day rate-limit window has its
unknown calls marked `subscription` with `rate-limit-window` evidence.

Email addresses in archived lines are replaced by `[redacted:email]` (filter
version 6). A build reads live logs again to apply it. Frames whose logs are
gone keep the old text until a rebuild from logs is possible; `stats` and
`build` count them in `olderFormat`.

## Saved history

`imports.ts` runs after each `archive build`. It reads, never writes,
`daily-cache.v*.json` and `history-rescue/v1/entries`, and records each file's
size and time so an unchanged file is skipped. `imported_days` holds every
tool's day slice with all its fields and the day's `carried` flag; a slice
missing from a later file stays, marked `stale`. `imported_calls` holds every
call in rescued entries, redacted, as browsable detail: it never counts toward
a day and has no frames, so it cannot be opened as lines.

`archive days --include-imported` gives per tool and day the figure the report
shows: inside the last 7 days the archive wins; on older days the archive wins
if it holds at least as many calls as the saved slice, otherwise the saved
slice is used and the day reads `source: "imported"`, `carried: true`. The
default `days` is unchanged.

Lost for good: the text, tools and turns of days that only the daily cache
remembers (it keeps totals, models, categories and projects), rescued moved
files under `history-rescue/v1/files`, and anything a cache dropped before
the rescue area existed.
