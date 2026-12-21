# Grok Build

Grok Build, xAI's coding CLI. Sessions use the `grok-build` model by default.

- **Source:** `src/providers/grok.ts`
- **Loading:** eager (`src/providers/index.ts`)
- **Test:** `tests/grok-parser-pipeline.test.ts`, `tests/providers/grok.test.ts`

## Where it reads from

Three stores under `$GROK_HOME` (or `~/.grok/`), each a later CLI's replacement for the one before it. A session is read from exactly one of them, in this order of precedence: its usage record, then the unified log, then its session directory.

| Store | Path | Written by |
|---|---|---|
| Usage record | `agent-host/sessions/<uuid>/usage.json` (+ `meta.json`) | the current CLI, one per session that made a model call |
| Unified log | `logs/unified.jsonl` | CLIs that log each inference as `shell.turn.inference_done` |
| Session dir | `sessions/<url-encoded-cwd>/<uuid>/` | older CLIs |

The session dir holds `summary.json`, `signals.json`, and `updates.jsonl`. `usage.json` is what `grok usage <uuid>` prints; `meta.json` beside it holds the session title and `workspacePaths`.

## Storage format

**Usage record.** JSON. `session` carries the session totals and `turns[]` one entry per completed turn: `turnId`, `endedAt`, `primaryModelId`, `modelCalls`, and the same top-level token fields as a `turn_completed` record (`inputTokens`, `outputTokens`, `cachedReadTokens`, `cacheCreationTokens`, `reasoningTokens`). In every file the current CLI has written, a turn's `modelUsage` has a single entry that repeats its top-level fields, and the turns sum to the session totals.

**Session dir.** JSON + JSONL. `summary.json` holds the session id, cwd, timestamps, and `current_model_id`. `signals.json` holds `modelsUsed`, `toolsUsed`, and `contextTokensUsed`. `updates.jsonl` is the ACP log: streamed chunks carry `params._meta.totalTokens` (running context size) and `params._meta.promptId` (one per turn); newer CLI versions also append `params.update.sessionUpdate: "turn_completed"` with snake_case `prompt_id` and a provider-recorded `usage` object.

## Token model

**Usage record: one call per model call.** Each completed turn is accounted from its top-level fields at the turn's model, with the same subset rules as a `turn_completed` record (below). Its tokens are divided evenly over `modelCalls`, the remainder going to the last call, so the parts sum back to the provider's total exactly and the call count is the provider's own. The split is even because the per-call split is not recorded and every call of a turn re-sends nearly the same context; it keeps per-call figures (average prompt, context size) on the scale of a request instead of a turn, and lets a long-context tier be chosen by the turn's average prompt rather than by the turn total. `turnId` is carried so the calls group back into the turn. The record carries no tool or prompt text, so `tools` and `bashCommands` are empty and the `meta.json` title rides on the session's first call. A turn with no usage or without a parseable `endedAt` is skipped. The cost is not estimated.

**Authoritative when available.** A `turn_completed` record reports the whole input side in `inputTokens` and the whole output side in `outputTokens`. `cachedReadTokens` is treated as a subset of input; `cacheCreationTokens` is treated as another input subset by analogy because the record exposes no separate fresh-input field, with any per-record violation clamped locally. The top-level totals are the accounting basis. `modelUsage` is retained only as a model-attribution signal; multi-model attribution is deliberately out of scope, so one session uses one selected model's rate. `reasoningTokens` is clamped to that record's reported output before the parser emits exclusive output plus reasoning, preserving the reported total through the cache pipeline. These counts are provider-recorded, so `costIsEstimated` is false for fully covered sessions while CodeBurn applies its own pricing table. `costUsdTicks` is ignored because its scale is undocumented.

**Estimated fallback.** Older sessions without any valid `turn_completed.usage` record use the running context fill (`totalTokens` per chunk) and the existing compaction-aware per-turn curve. That path remains flagged `costIsEstimated`; a completed record is never blended with the heuristic.

**Mixed sessions undercount.** The choice between the two paths is per session, not per turn. If a session has at least one usable `turn_completed` record, the whole session is billed from the summed records and any turn WITHOUT a record contributes nothing at all - its tokens are dropped, not estimated, so such a session reads low. The row is marked `costIsEstimated: true` rather than claiming full provider coverage. This is deliberate: blending the heuristic into real records would reintroduce the roughly 5x output over-count this parser exists to remove. It happens when a session straddles a CLI upgrade or a run dies before writing its last record; an open turn is filled by a later parse once it writes one, pre-upgrade turns never are. Measured on a 568-session corpus, 1 turn out of 566 was uncovered.

## Pricing

`grok-build` is aliased to `grok-build-0.1` in `src/models.ts`, so it prices off the bundled LiteLLM fallback. If `usage.modelUsage` contains a model id that CodeBurn can price, that id is preferred; when the real id is not priced yet, the existing summary/signals model is retained so a known alias does not become a $0 row. This is a single attribution choice for the session, not a per-model accounting split; multi-model rate attribution is a follow-up. CodeBurn still does not use Grok's undocumented `costUsdTicks`.

## Caching

Authoritative records expose cache-read and cache-creation token counts. The legacy estimate has no cache-creation signal and keeps its inferred cache-read count.

## Deduplication

Usage record: `grok:usage:<session-id>:<turn-id>:<call-index>`. Unified log: `grok:unified:<sid>:<timestamp>:<loop_index>`. Session dir: `grok:<session-dir>:<updated_at>:<id>`.

## Quirks

- **Three stores, one total.** A session that has a usage record is not read from the log or its session dir, and the log outranks the session dir in turn. Discovery leaves a covered session dir out of the sources, and the log parser checks for the record once per session and parse. The record appears when a session's first turn completes, so a session the log already holds moves to the record on the next parse.
- **Two token paths.** Completed turns carry provider usage; sessions from older CLI versions have only the context curve and therefore remain estimates (likely an upper bound, since re-sent context is cached server-side and not exposed in those files).
- **A turn with no `turn_completed` record is dropped inside an otherwise-covered session** (see Token model). The session still reports, marked estimated, but reads low by those turns.
- **No bash-command capture.** Tool names come from `signals.toolsUsed`; per-command bash text is not extracted, so `bashCommands` is empty.
- **Whole-session timestamp.** Spend is attributed to `updated_at`, since the context curve is cumulative.
- **Subscription vs API.** Grok Build runs via either a metered xAI API account (tiered) or a SuperGrok subscription; the session files do not record which.

## When fixing a bug here

1. Discovery: check the `sessions/<cwd>/<uuid>/` walk, the `agent-host/sessions/<uuid>/usage.json` stat and the `GROK_HOME` resolution.
2. Token accounting: see `parseUsageFile` and `createUsageParser` (usage record, one call per model call), `parseUpdates` (deduplicates `turn_completed` by snake_case `prompt_id`, then falls back to grouping streamed chunks by camelCase `_meta.promptId`), and `inferenceUsage` (unified log).
3. Add a fixture-format session under `tests/providers/grok.test.ts`; do not mock the filesystem.
