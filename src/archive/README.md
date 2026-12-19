# Archive internals

## Consumer inventory

The Mac menu bar (`DataClient.statusSubcommand` and `MenubarPayload.swift`)
requests `status --format menubar-json` with provider and period, day or
multiple days. Regular refreshes pass `--no-optimize` and leave timeline and
PRs enabled. A local query can select one Claude config. Combined scope
uses all providers and multiple days force local scope.

Desktop (`app/electron/bridge-handlers.ts`, `app/renderer/sections`) uses
the same CLI through IPC. Overview and Spend use `getOverview` with
`--period --no-timeline --no-optimize --no-pull-requests`, optional
provider, project/exclusion, range and config filters or combined scope.
Pull Requests opts into PRs. Spend's `getTimeline` keeps timeline and PRs
enabled and skips optimize. The daily optimize snapshot enables optimize
on an overview request. Plans asks for unfiltered `status --format json`
(today/month cost, savings, calls, local savings and configured plan
summaries, regardless of selected period). The web dashboard is separate.

The table groups the emitted fields from `src/menubar-json.ts` and
`src/main.ts`. Unqualified fields in the middle rows are under `current`.
Mac denotes the Swift decoding contract. Desktop names uses in the
renderer or bridge. Coverage is for Claude before the read experiment.
“All” means the selected tools after normal exclusions. Other providers
still supply their own rows. “Add” means a small addition to the compact
per-file parser projection, followed by existing pricing, classification
and aggregation. “External” cannot come from archived log facts.

| Fields | Mac / desktop | Level and tools | Coverage |
| --- | --- | --- | --- |
| `generated`, `current.label`, `currency` | Mac timestamp and label / desktop snapshots and display | request | External clock, query, display config |
| `cost`, `calls`, `inputTokens`, `outputTokens`, `cacheHitPercent`, `cacheReadTokens`, `cacheWriteTokens` | Both headline and tokens, Mac omits current cache token counts | day/call, all | Can sum days or counted calls |
| `sessions`, `sessionCountBasis` | Both headline | session/day, all | Add surviving source identities and use normal durable day reconciliation |
| `codexCredits`, `estimatedCostUSD`, `costBasis` | Mac credits / desktop estimate labels | call, provider-specific | Add Claude placeholder usage estimates and pricing provenance. Credits come from another tool |
| `providers`, `providerDetails` including usage, cost, exclusion, tokens and sessions | Both provider picker and split | call/session, per tool | Can group costs and usage, add session identity, external installed provider list and exclusion config |
| `periodTotals`, `streak`, `history.daily` including model rows, `history.timeline` | Mac daily / desktop Overview windows and streak, Spend timeline | day/call/turn, all, streak machine-wide | Can aggregate day/model usage, add turn timing and savings inputs |
| `topModels`, `unpricedModels`, `pricingCoverage`, `localModelSavings` | Both models and savings, Mac unpriced rows, desktop coverage | call/model, all | Can group model usage, add raw pricing inputs for savings, external active prices |
| `topProjects` including checkouts and session details, `topSessions` | Both project and session rows | session/call, all | Can join sessions and calls, add project path and session metadata, external checkout grouping |
| `topActivities`, `oneShotRate`, `modelEfficiency`, `workflow`, `topReworkedFiles`, `retryTax`, `routingWaste` | Mac decodes all / desktop Overview and Spend, including activity drill-down | turn/call/edit, tools with turn data | Can count edit paths, add classification inputs, turn boundaries, correction and retry signals |
| `tools`, `skills`, `subagents`, `mcpServers` | Mac / desktop Spend | tool/turn, tools recording invocations | Can count tool names, add invocation metadata and parentage |
| `pullRequests`, `byBranch`, `identities` | Mac PRs and identities / desktop Pull Requests, project groups and identity split | turn/session, tools with attribution | Add branch, PR evidence and source identity, external account mappings |
| `optimize`, `plugins` | Mac optimize / desktop optimize snapshot | request/project | External scan of live files, settings and plugin output |
| `liveSessions`, `stale`, `hydration`, `providerIssues` | Mac live and stale / desktop freshness, bridge issues | request/session, all | External file activity, parse and provider state |
| `cursorSync`, `claudeConfigs` | Both sync and source controls | device, Cursor or Claude | External sync and config roots |
| `combined`, `combinedDevices`, `telemetrySnapshot` | Both combined totals and telemetry, neither requests combined details here | device/day, all | External device pulls, local aggregate feeds telemetry |
| compact JSON `today`, `month`, `localModelSavings`, `currency`, `plan`, `plans` | Desktop Plans | day/call, all | Can sum days, add savings inputs, external budget and currency |

Other desktop reads stay on their own CLI paths. Models uses `models`
(call/model and optional activity). Sessions uses `sessions` with separate
contribution and why requests (session/turn). Compare uses `compare` and
`compare-periods` (model, cohort, day and session). Spend also uses
`spend` flow and branch reports (call/session). `yield` also needs live Git
commit history. These need the selected
providers and the same classification and attribution additions as above.
The unfiltered project picker asks for a lifetime `report`. Optimize and
audit require live state, as do quota, device and sharing reads.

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
| `projection`, `status` | Store compact parser inputs and assemble active transcripts with current-day tails. |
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

A build that finds the archive broken moves its files into a `broken-<time>`
folder beside it, with a `reason.txt`, and builds again from the logs
(`repair.ts`). Before each step it reads the database header, compares the
frame file with the last committed frame end, and decodes the next 4 MiB of
frames after those the last step checked (`frames-checked.json`), so damage
anywhere is found within a bounded number of steps. An error during a step
that points at damage moves the files only after a full check confirms it.
Moves run under `repair.lock` and move the WAL first; on Windows a reader
still holding the database stops the move before anything moved, and the next
step tries again. The step's result and the build status carry the reason and
the folder name. A `broken-<time>` folder can hold the only stored lines of
logs the tools have since deleted, so it is removed only a week after it was
set aside and only when the live notebook, or a newer kept copy, holds every
source it held as far, from the same file; one that cannot be read stays.
When kept copies pass 1 GiB or the disk has under 1 GiB free, a complete step
names them and their size once per process and leaves the choice to the user
(`pruneBrokenCopies`). An archive a newer CodeBurn wrote is
never judged, moved or opened for writing; meeting one turns notebook-only off
for the rest of that process, which says so once and answers the old way.
`tests/archive-writer-version-digest.test.ts` fails when the stored-shape code
changes without a new `WRITER_VERSION`. Reads of a broken archive decline and
the old path answers.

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
aggregated incomplete intervals. Version 7 records step boundaries. Version 8
adds call weights in place; existing calls weigh one. Version 9 adds the
origin columns below in place, empty until a replay fills them. Version 10
adds the detail tables and columns below the same way. Version 11 adds
`accounts`, filled by the next build without reading logs again. Version 12
adds `frames.status`. Claude filter version 7 triggers a one-time reread
because old filtered frames lack the information to check whether filtering
changed a status input. Version 8 rereads frames that declined status because
trimming or redaction changed a parser input. Version 9 stores the
classifier's reading of a prompt before redaction beside the redacted text.
Bump that version when changing the stored projection. Version 14 recreates
the status tables, which version 13 held in an earlier layout; the next build
fills them from stored frames. Version 15 adds `status_sessions` the same way.
Claude filter version 10 redacts credentials given to command-line tools as
flags (`-u user:password`, `--password value`, `--token value`, the mysql
family's `-pvalue`, `-p` for sshpass and registry logins). Claude filter
version 11 marks a shell command whose redaction changes whether it reads as
a lookup with that reading (`readShaped`), so a retry counts as before
redaction. Version 21 records the same labels on served tools' entries
(served filter version 3); the newer filter versions make the next build read
every present source again, and until it has a read falls back. Served filter
version 4 redacts only an entry's or a served call's free text (prompts,
titles, command text); paths, folders, project names, ids and keys stay as
logged, since a read names projects and finds entries by them.
A changed entry is stored again whole and replaces its old copy, which is
marked superseded 3 so compaction drops it: each entry source keeps one live
frame, and a step decodes one copy per entry.

Version 17 adds `frame_file`, the generation of the frame file in use.
A status record whose line the frame stores unchanged is that line's
position in the frame; derivation projects the stored line again. Records
of trimmed, redacted or large lines stay copies. `frame_file` names the
last frame written before positions; the next compaction replaces each of
their copies that the stored line projects to exactly, once.

## Compaction

A complete build that leaves at least 64 MiB of superseded frames, or free
pages worth 64 MiB and a twentieth of the database, compacts the archive. A
superseded frame is dropped only when the source's active frames still hold
each of its lines: the same text, or, for a frame an older filter wrote, a
line from the same logged record (Claude's `uuid`). Frames whose lines the
log no longer has are marked `superseded = 2` and kept. A reread of the
same, only grown, file for a newer filter marks the old frames
`superseded = 3`; they are always dropped, so lines an older redactor left
are not kept once the newer filter has stored them. After a filter version
bump compaction runs at once, whatever it frees. Kept frames an older filter
wrote are stored again under the current redactor in the same way. Deleted rows are
zeroed, and every frame file is created 0600. Kept frames are
copied in id order to `archive.sqlite.frames.<generation + 1>`, flushed,
and the commit that deletes the dropped rows and moves the offsets also
switches the generation. The frame file is never changed in place, so a
crash leaves the old or the new file complete and referenced; the next
writer deletes the other one. A step starts only with 128 MiB free on the
archive's disk, and a compaction or vacuum only with room for what it writes
plus 64 MiB; otherwise it is skipped with the reason (`space.ts`). A step that
still meets a full disk (ENOSPC, SQLITE_FULL) or a read-only folder fails and
rolls back, the archive stays as it was, and the next build tries again. In
notebook-only mode a read after such a step answers from the last commit when
that holds what was asked, and otherwise stops with a disk-full line.

Archives written while this work lived on separate branches used versions 6
to 10 for different steps. After version 5 a build therefore adds each
missing table or column by what the archive holds, not by its number. Their
older filter and translator versions then reread present logs and replay.

Bump the adapter's filter version for filtering changes and translator
version for changed facts or checkpoint formats. Each frame retains its
original filter version. Each fact carries both versions. The derivation
key includes provider, both versions, pricing configuration and time zone.
A changed key or missing checkpoint rebuilds the selected provider's
derived tables and translator states from active frames **before** planning
new tails, including for vanished sources. When only the price data part
of the key changed (`state.derivation_parts`), Claude calls are priced
again from their stored token columns instead, days are summed again and
the status tables are projected again, in the same transaction. An advisor
iteration shares its message's columns, so its line is translated again for
its cost. Every call written is checked once to price back to its stored
cost; `state.unpriceable_calls` counts those that do not, and any such call
keeps the full rebuild. A call that fails to price during the step leaves
the key unset, so the next step rebuilds. Archive workers price with the
main thread's price list, so a call costs the same on either thread.
The writer runs with `secure_delete` on: deleted rows and freed overflow
pages are zeroed in the file. Replay uses the stored filtered
records without filtering them again. A build then reads every source whose
active frames an older filter version wrote again from the start, newest
first, and reports `sourcesReread`. A vanished source is never read again:
before the writer opens, a build stores its older frames again under the
current redactor, line for line, with their blobs and status, and has the
writer read their facts again (`redaction` in the build result). Their
`filter_version` stays, since their other rules are the older filter's;
`metrics.redactedBy` names the filter whose redactor they now carry. `build`,
`stats` and `days` report older frames left as `olderFormat`, and `verify`
counts older frames whose source still exists in `olderFramesWithLogs`. A
superseded frame loses its status projection when it is superseded. Frames in
use are `superseded = 0` and kept frames `superseded = 2`. Each frame lists its
blob references in its metrics; once no present log is left to read again, a
build that superseded frames lists the references of frames written before
that, once, and drops every blob no frame in use (0 or 2) references. Verification also
decodes superseded frames and compares reconstructed checkpoints, pointers and
facts with the read snapshot.

## Coverage and archive days

`archive days` stays comparable when coverage is incomplete. Its JSON keeps
`complete` for the whole result. Each day carries `comparable` and affected
days carry `skipReason`. `oldestAffectedDay` is the earliest affected day
inside the query or null when none is affected.

Coverage begins on the local day of the latest valid stored timestamp,
including non-call records. Unknown bounds are unbounded in either direction.
A never-read source uses its mtime as an inclusive upper bound only assuming
mtime is not backdated and no future-dated entries exist.

## Reading status

Set `"experimentalArchiveRead": true` in `~/.config/codeburn/config.json`
to opt in for `serve --stdio`. The setting defaults off. It enables the
shadow builder even when `experimentalArchiveShadow` is off. Changes take
effect on the next request. One-shot commands stay on the normal path.

Local `status --format menubar-json --no-optimize` and compact
`status --format json` can read Claude alone or alongside all tools.
Project and config filters use the ordinary aggregation functions.
Read mode bypasses the served output memo and progressive first paint
so every status checks the current snapshot and returns a full answer.
Optimization scans need the original transcripts. Those requests, combined
scope, terminal output, future dates and other provider selections take the
normal path.

### Periods from day facts

A menu bar status for Claude alone with `--no-timeline --no-optimize`, no
project, config or day filter and fewer than two identities reads no turns.
`status_sessions` holds, per source, day and batch, the session's runs: the
consecutive turns of that day in one folder, each summed like the parser's
session summary, with the facts its turn readers need (billable output, cost
basis, prompts and corrections after the first, the first turn and first edit,
edited files, local-model savings). A read sums a source's runs in turn order
and places each run by its folder with the session path's rule, so a period
gets the same projects, primary slices and session rows. A turn over midnight
or across folders marks its days complex; such a source is read from its
turns. Model efficiency, model tasks and tools come from the day facts.

Sources untouched today keep their sums per period, keyed by their cursor and
stored metadata, so a step or tail that touched only today recomputes only
those sources. The helper answers these statuses itself and answers the other
periods ahead while idle; it does not start the normal-path child for them.
Config-source and day-list statuses read turns, so the archive answers them in
a child process; the real-data matrix proves them equal too, so they also stay
on the archive, even when the session cache is warm. Today stays on the
normal path, except while no session cache covers it: then the archive answers
today and a low-priority one-shot child loads it on the normal path, once per
helper. After that load, today is answered on the normal path again.

Workers save compact entries and tool and session metadata alongside each
frame. Small projections are JSON text. Larger projections use the frame
codec. Only filtered text is stored. When trimming or redaction changes a
parser input, the record keeps the filtered text with the tool result
counts, commit ids and output estimate of the logged line. If a record was
skipped for size, that frame cannot answer status requests.
A reader combines the active frames in source order using a zero-timeout
snapshot, checks the pricing and time zone key, then passes compact entries
to the same turn grouping and pricing functions as a cold parse.

Even a narrow request can include a year of history, and an older file can
own a message copied into a recent session. Reads conservatively require
a build step started today and no outstanding historical coverage gaps.
The reader checks source identity, size and modification time against the
cursor. As in the builder, growth on the same inode means append only.
For today the reader parses just the suffix from the last complete newline,
including new files, and checks for complete lines, today's timestamps and
stable file stats. Combining the suffix before grouping keeps a streamed
message or tool result together with its earlier entries. Incomplete,
historical or ambiguous tails fall back to the ordinary path.

Discovery excludes vanished transcripts from the live session list.
Existing durable daily history still follows the standard reconciliation
rules. A vanished transcript with PR links triggers fallback because the
ordinary cache may retain that session for attribution.

### Read diagnostics

`archive shadow --format json` includes `readEnabled` and `read` when
active or after read activity. `answered` counts archive replies, memo hits
included, and `fallbacksByReason` counts normal replies. After the first and
every tenth archive answer the helper derived (never a memo hit), a
low-priority one-shot process runs the same query on the normal path with
snapshots bypassed. It can incur a full parse (measured up to 3.4 GB) and
populate the normal disk caches. A comparison starts at most once every 10
minutes (`SAMPLE_INTERVAL_MS`), and only while the helper's RSS plus 3.5 GB
fits in half the machine's memory (`sampleMemoryOk`); a due sample skipped
for either reason increments `skippedBudget`. A client request that has to
derive an answer stops a running comparison and drops the waiting one, so the
normal-path child never runs beside a poll's own work; those count as
`skippedBudget` too. Only one sample runs and one waits. Extra samples,
timeouts and child errors increment `failed`. `sampled` counts completed
comparisons. `mismatches` counts differing replies once each.
`CODEBURN_SAMPLE_BUDGET=off` lifts the interval and memory rule for tests.

This comparison replaces the daily shadow comparison in read mode. It
compares the entire local result, including merged contributions when all
providers were requested, excluding the generation clock, idle seconds,
sync status and provider warnings. Changes to live files or other tools
between runs can also cause differences. The shared ten-line tail records
the first differing field per sample with numbers or type/length summaries
for private content.

## Off, removal and rollback

With `experimentalArchiveRead` and `experimentalArchiveShadow` both off, a
serve helper never opens, creates or stats anything under the archive folder
and starts no build child, answer child or sampler; `tests/archive-off.test.ts`
polls one for 60 seconds to hold that. `codeburn archive remove --format json`
deletes the whole archive folder (database, WAL, shared memory, frames,
`shadow.sqlite` and `shadow/`) and reports `{ removed, files, bytes, enabled }`.
It refuses while a build holds the write lock, removes an archive too damaged
to lock, and renames the folder away before deleting it, so on Windows a file
held open stops it before anything is deleted. Logs and the session and daily
caches are kept. With the setting still on, the next helper rebuilds from the
logs.

`CODEBURN_ARCHIVE=off` in the environment forces the old path whatever
`config.json` says: `shadowSettings` reports both settings off, so status,
serve and the build child never read or build the archive. The explicit
`codeburn archive` commands still work.

Archive reads never write the session cache (`runParse` skips the save and
the completeness stamp when it reads the archive), while the daily cache keeps
advancing from archive days. Turning the archive off therefore leaves a
complete but older session cache: the first old-path answer re-parses only
the logs that changed since the old path last wrote it, and equals a fresh
parse (`tests/archive-rollback.test.ts`). The normal-path sampler child
refreshes the session cache while read mode is on.

### Notebook only

`"experimentalArchiveOnly": true` in `config.json`, or `CODEBURN_ARCHIVE=only`,
answers everything from the archive (`only.ts`); `CODEBURN_ARCHIVE=off` wins
over both. Every `parseAllSessions` outside an archive read opens one, so every
command, `serve` request, `web`, `mcp`, `share` and `sync` reads the archive, and
`status` reads it for every shape, today included. A decline steps the archive
in this process (Claude's build, each other tool's stored sessions brought up to
its logs and copied in) and reads again, up to four times; another process's
build holds the writer lock and is waited for. A source the archive cannot hold
(`desktop-ledger`, `oversized-source`, `unsupported-provider`) or a read that
still declines ends in one error line, never an old-path answer. A tool's own
stored sessions answer only while it stores none; an old-parser read during an
answer declines (`old-parse`). The Vercel AI Gateway report is fetched on each
read as the old path does (`LIVE_TOOLS`). Prices load as the old path loads
them. The sampler compares nothing, and no cold first paint or today load runs.

`CODEBURN_TRIPWIRE_FILE=<path>` makes each process append its counts as one
JSON line at exit, and `serve` and its answer child after every reply: `oldParse.answer` (must be 0),
`oldParse.build` with `feed` per tool (reads that bring stored sessions up to
the logs for a step), `rawSource` per caller (`fs-utils.ts` readers that read
logs themselves), `liveSource`, `declines`, `steps`, `answered` and `errors`.
`tests/archive-only.test.ts` holds the switch, the routes, each decline reason
and the answers against the old path.

### Privacy at rest

`keepPrivate` creates the archive folder 0700 and `archive.sqlite` and
`shadow.sqlite` 0600 before SQLite opens them; SQLite gives their WAL,
shared-memory and journal files the same mode, and the frames file is created
0600. Files an earlier version left looser are tightened on the next write.
Session text is redacted (`redact-secrets`, `redact-emails`) before it is
stored. The columns that hold session text, paths or emails, held by
`tests/archive-privacy.test.ts`:

- Redacted session text: the frames file, `frames.status`, `blobs.data`,
  `status_turns.data`, `status_sessions.facts`, `status_sources.resume`.
- Paths: `sources.path`, `sources.translator_state`, `calls.cwd`,
  `edits.path`, `tool_uses.path`, `bash_edits.path`, `status_days.name`,
  `status_days.facts`, `status_sources.metadata`.
- Names and tool text: `local_names.name` (branch names), `git_ops.host`,
  `git_ops.repository`, `git_ops.branch`, `hook_runs.hook`,
  `api_errors.error`, `api_errors.api_error`.
- Emails: `accounts.email` only.

Export, share (and the telemetry snapshot inside its payload) and sync push
never open the archive folder.

## Shadow comparisons

Set `"experimentalArchiveShadow": true` in `~/.config/codeburn/config.json`
to opt in for `serve --stdio`. The hidden `codeburn archive shadow --format json`
reads the setting, cumulative counters, recent mismatches and last build result.
Turning the setting off stops collection and keeps the existing diagnostics.

Startup and refreshes schedule a child process with a 256 MiB old-space limit
and below-normal priority. Helpers share a cooldown of
`archiveStepIntervalMinutes` (1 to 360, default 5). The first step of a new
local day and a step for a read the archive declined (except for an oversized
source) wait at most 60 seconds after the last one, since a read declines
until a step moves the archive to today or past the change. Incomplete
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

## Reading another tool from the archive

The Vercel AI Gateway is in `LIVE_TOOLS`: its report is a network fetch the
old way makes on every read, with nothing on disk to store. A notebook read of
it runs that same fetch; the archive holds none of it.

`tools.ts` holds `ARCHIVED_TOOLS`, the one set every read gate checks (serve
routing, the status command, shadow capture). It holds Claude, Antigravity,
Copilot and the tools `tests/archive-tool-served.test.ts` proves on their served
fixtures (the list is in `tools.ts`). A tool joins in two steps. Its adapter implements `cachedFiles`, which rebuilds the
session cache entries of one source from its stored lines. Served records do
not carry the turn prompts and file facts a report classifies from, so the
served adapter also stores every session cache entry whole, through the same
redactor but untrimmed, as a `<tool>:entry:<path>` source (schema 20). A
changed entry replaces its frame, a dropped one is replaced by a removal, and
the one live line is the entry. Where redaction changes how a prompt or a command
classifies, the stored entry keeps the classifier's reading of the text before
it, labels only (`classifierSignals` on the turn, `readShaped` on the
command), never that text. An entry of a section whose entries outlive their
sources (`ProviderSection.durable`, Quick Desktop and Copilot) carries that
flag, and the section a read takes from the archive has it too, so the tool's
entries still count once their sources are gone. Then the tool is added to the set once
`tests/helpers/tool-equality.ts` proves its menu bar and desktop payloads equal
for the tool and for all, over the six periods, a day and a day list.

For such a tool a build keeps each rebuilt entry as a status turn and writes
its day facts under its own name (`tool-status.ts`). A read takes the tool's
section from those turns in place of its session cache. When the archive
cannot answer for the tool (never built, not stepped since a price, zone or
parse change, a source without status rows), that tool reads its own stored
sessions as a tool outside the set does, and Claude still reads the archive;
the read notes why in `toolFallbacks`. A discovered source whose fingerprint
differs from the stored entry declines the whole read, and the old path
answers. A source the tool reparses at the same fingerprint (Antigravity's
statusline events, a conversation that parsed empty) is read again, as the
old path does. The background build steps each tool in the set after Claude,
except a tool with no stored sessions and no sources in the archive: it stays
never built, so a tool nobody uses costs a step nothing.
The read puts a plain stat of each file a source's fingerprint reads in its
tails, so the serve memo drops the answer once one of them changes: a
database and its WAL, a Cline task's `ui_messages.json` and its
`api_conversation_history.json`, Vibe's `CURRENT` with its meta and journal.
A virtual source (`<db>#...`, `<db>:<id>`) is held by the database it names
and that database's WAL. A source that moved between its fingerprint and its
tails declines the read. For Cursor, Cursor Agent and Grok Bot the read also
holds the Cursor import file, which replaces their calls when a read serves
them. A file missing at the read holds while it stays missing, recognised by
value since the tails reach the server as JSON.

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
