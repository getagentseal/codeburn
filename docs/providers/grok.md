# Grok Build

Grok Build, xAI's coding CLI. Sessions use the `grok-build` model by default.

- **Source:** `src/providers/grok.ts`
- **Loading:** eager (`src/providers/index.ts`)
- **Session folder:** `src/providers/grok-session-dir.ts`
- **Test:** `tests/grok-cli-session-dir.test.ts`, `tests/grok-parser-pipeline.test.ts`, `tests/providers/grok.test.ts`
- **Desktop app:** the Grok Build desktop app (Cursor until 2026-11-30) is read by the [cursor](cursor.md) provider.

## One tool, three readers

Cursor was renamed Grok Build on 2026-11-30. The `grok`, `cursor` and [cursor-agent](cursor-agent.md) readers each keep their id in the caches, prices, discounts, plans and team sync, so no saved figure moves. Every report, filter and app shows them as one tool: `src/tools.ts` maps a reader to its tool (`toolOf`) and a filter to its readers (`readersOf`). `--provider cursor` and `--provider cursor-agent` still work and answer for all of Grok Build.

`codeburn quota` lists the two logins apart: Grok Build (the app's account at cursor.com) and Grok Build CLI (`grok login`).

## Where it reads from

Three stores under `$GROK_HOME` (or `~/.grok/`). A turn counts from exactly one of them.

| Store | Path | Written by |
|---|---|---|
| Session dir | `sessions/<url-encoded-cwd>/<uuid>/` | every version seen, up to 1.0.118 |
| Unified log | `logs/unified.jsonl` | versions that log each request as `shell.turn.inference_done`; it rotates |
| Usage record | `agent-host/sessions/<uuid>/usage.json` (+ `meta.json`, `session.sqlite`) | sessions run by Grok's background service. 1.0.118 did not write one in our tests |

A usage record outranks the other two. Without one, the session dir is the source, and the log only splits its turns into requests. The log alone counts for a session whose dir is gone.

A session dir holds:

| File | Used for |
|---|---|
| `updates.jsonl` | prompts, replies, tool calls with their input and result, each finished turn's usage and cost, plan mode, goals, helpers, compactions, rewinds |
| `usage.json` | usage per turn, also for a turn that was cut off before `updates.jsonl` got it, and the cost of a turn whose helper was still running |
| `events.jsonl` | how long each tool ran |
| `chat_history.jsonl`, `compaction_requests/*.json` | the messages as the model was sent them, and those a summary took out |
| `signals.json`, `summary.json` | context size and window; title, folder, model, and what the session was forked from |

## Storage format

**Usage record.** JSON. `session` carries the session totals and `turns[]` one entry per completed turn: `turnId`, `endedAt`, `primaryModelId`, `modelCalls`, and the same top-level token fields as a `turn_completed` record (`inputTokens`, `outputTokens`, `cachedReadTokens`, `cacheCreationTokens`, `reasoningTokens`). A turn may also carry `costUsdTicks` (10^10 per USD), `costIsPartial`, `usageIsIncomplete`, and `modelUsage`, the same fields per model plus `apiDurationMs`.

**Session dir.** JSON + JSONL. `updates.jsonl` is the ACP log: streamed chunks carry `params._meta.promptId` (one per turn) and `totalTokens` (running context size), and `params.update.sessionUpdate` names what happened. `turn_completed` has a snake_case `prompt_id` and the recorded `usage`, with `costUsdTicks` (10^10 per USD) and `modelUsage`.

## Token model

**Session dir: one call per request.** Each turn is its `turn_completed` record. Where the log still has every request of the turn, the calls are those requests, placed by when they began; otherwise the record is divided evenly over its `modelCalls`. Either way they add up to the record, and to the cost Grok recorded. What is taken off or left out:

- **Helpers.** Each helper has a dir of its own, and its usage is also in its parent's files, so it is taken off there. A `turn_completed` record holds the helpers that turn started, when they finished before it did. A `usage.json` row holds every helper that finished since the row before it, whichever turn started them. Both were checked on 1.0.118 with helpers that finish within their turn, between two turns, during a later turn, and that are stopped. A helper with no dir left is taken off only while the log still has its requests.
- **A helper still running at the end of its turn** makes Grok mark the record `usageIsIncomplete` and leave out its cost. The turn's own usage is complete, and its cost is in `usage.json`.
- **Forks.** A fork's dir repeats the turns it started from. Those count in the original (`forked_at` in `summary.json`), or in the fork once the original is gone.
- **Rewinds.** A rewound turn is out of the chat but was paid for, so it counts.
- **Stopped turns.** Grok records no usage for a reply that was stopped. The turn shows its prompt and tools with one call of no tokens, marked estimated.

**Usage record: one call per model call.** Each completed turn is accounted from its top-level fields at the turn's model, or from its `modelUsage` rows when there are several and they add up to those fields (a helper can run on another model), with the same subset rules as a `turn_completed` record (below). Its tokens are divided evenly over `modelCalls`, the remainder going to the last call, so the parts sum back to the provider's total exactly and the call count is the provider's own. The split is even because the per-call split is not recorded and every call of a turn re-sends nearly the same context; it keeps per-call figures (average prompt, context size) on the scale of a request instead of a turn, and lets a long-context tier be chosen by the turn's average prompt rather than by the turn total. `turnId` is carried so the calls group back into the turn. A turn with no usage or without a parseable `endedAt` is skipped.

**Cost.** A complete `costUsdTicks` is kept as billed (`costFromBilling`) and split over the turn's calls. A partial, incomplete or absent one means unreported, so the tokens are priced instead; an incomplete record is also marked estimated, because it may leave out what helpers used.

**Details.** The record has no tool or prompt text. A turn is matched to its turn in `session.sqlite` by id, else by time, and reply *i*'s tools, times, commands, files, lines and failures go on call *i*. Without that database, the session dir's tools ride on the session's first call and the title stands in for the prompt. The session and context views read the same database, as [cursor.md](cursor.md#agent-host-chats) describes.

**What a record's fields mean.** A `turn_completed` record reports the whole input side in `inputTokens` and the whole output side in `outputTokens`. `cachedReadTokens` is treated as a subset of input; `cacheCreationTokens` is treated as another input subset by analogy because the record exposes no separate fresh-input field, with any per-record violation clamped locally. The top-level totals are the accounting basis; `modelUsage` splits them by model when its rows add up to them. `reasoningTokens` is clamped to that record's reported output before the parser emits exclusive output plus reasoning, preserving the reported total through the cache pipeline.

**Estimated fallback.** A session dir without any valid `turn_completed.usage` record is one call for the whole session, dated `updated_at`, and only when the log does not hold the session. It uses the running context fill (`totalTokens` per chunk) and the existing compaction-aware per-turn curve. That path remains flagged `costIsEstimated`; a completed record is never blended with the heuristic.

**Records without a time.** Turns that cannot be placed in time are summed into one call for the session. A turn without a record then contributes nothing, and the row is marked `costIsEstimated: true` rather than claiming full coverage.

## Pricing

A complete `costUsdTicks` is what the turn cost. Without one the tokens are priced: at the model that served them, named as users pick it (`grok-4.7`, where the record says `grok-4.7-build`). `grok-build` is aliased to `grok-build-0.1` in `src/models.ts`, so it prices off the bundled LiteLLM fallback. A session read as one call has one model for all of it: an id from `usage.modelUsage` that CodeBurn can price, else the one in `summary.json` or `signals.json`.

## Caching

Authoritative records expose cache-read and cache-creation token counts. The legacy estimate has no cache-creation signal and keeps its inferred cache-read count.

## Deduplication

Usage record: `grok:usage:<turn-id>@<ended-at>:<call-index>`. A forked session repeats the turns it started from, so each is served once, from the oldest session that still holds it. Unified log: `grok:unified:<sid>:<timestamp>:<loop_index>`. The same request read with its session dir: `grok:session:<sid>:<timestamp>:<loop_index>`, which drops the log's copy. A turn split evenly: `grok:turn:<sid>:<turn>:<from>-<to>:<call>`, which drops the log's copies from that time. A turn a fork copied: `grok:copy:<sid>:<original>:<from>-<to>:<call>`, dropped while another session holds the turn. A session read as one call: `grok:<session-dir>:<updated_at>:<id>`.

## Session and context views

`sessions --id <id> --why`, the desktop session page and `codeburn context --provider grok` read the session's files as they are on disk now: `src/providers/agent-host-session-why.ts` for each step's input, output, edit and error, helpers with their tasks, goals and modes, and `src/context-tree-grok.ts` for what fills the context. A session whose files are gone keeps the stored part: prompts, steps, times, files and commands.

## Quirks

- **Three stores, one total.** All three are read; `recordedElsewhere` in `src/providers/grok.ts` drops the copies when the calls are served, so a record that appears later counts at once. Turns that ended before the usage record's first turn began stay with the log or the dir, since a session resumed under the background service has them nowhere else. The first turn's start comes from the chat beside the record, else from its end and `apiDurationMs`; without either the record stands for the whole session.
- **What Grok does not record.** A reply that was stopped, and the request `/compact` makes to write its summary, leave no usage in any file. Those cost something and read as nothing here.
- **Connected (MCP) tools** are called through `use_tool`; the server and tool are in its input (`server__tool`) and shown as `mcp__server__tool`.
- **Failed requests.** `shell.turn.inference_failed` in the log becomes a call of no tokens with its cause, in a session that was served at least once.
- **The Cursor bill.** The CLI signed in with a Cursor plan is on that account's usage export too. The CLI's own record is served and its rows on the bill are not (`cliRows` in `src/cursor-import.ts`), matched by time, model and tokens (within 5%, closest first). The bill has one row per turn and model, dated when the turn began. That was checked on desktop chats only: if the CLI's turns are billed in several rows, those rows would count beside its record. Matched rows are remembered in `imports/cursor-cli-rows.v1.json`, so deleting a session does not bring them back beside its saved days. Usage on a Grok account or an API key has no rows there. A turn whose record has no cost is priced from its tokens, also when its row has dollars.
- **Not yet checked on real files:** a session with an `agent-host` usage record, `session.sqlite` beside it, and the CLI's rows on a real Cursor bill.
- **Subscription vs API.** Grok Build runs via either a metered xAI API account (tiered) or a SuperGrok subscription; the session files do not record which.

## When fixing a bug here

1. Discovery: check the `sessions/<cwd>/<uuid>/` walk, the `agent-host/sessions/<uuid>/usage.json` stat and the `GROK_HOME` resolution.
2. Token accounting: see `readGrokSessionDir` and `sessionDirCalls` (session dir), `parseUsageFile` and `createUsageParser` (usage record, one call per model call), `parseUpdates` (deduplicates `turn_completed` by snake_case `prompt_id`, then falls back to grouping streamed chunks by camelCase `_meta.promptId`), and `inferenceUsage` (unified log).
3. Add a fixture-format session under `tests/grok-cli-session-dir.test.ts` or `tests/providers/grok.test.ts`; do not mock the filesystem.
