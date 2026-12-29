import { existsSync } from 'fs'
import { link, mkdir, readdir, rename, stat } from 'fs/promises'
import { join } from 'path'

import { getCodeburnCacheDir, RETIRED_PROVIDER_NAMES } from './cache-dir.js'
import { sweepSupersededCacheFiles } from './cache-sweep.js'
import { coverageFor, coversLocalDay, loadCursorImport } from './cursor-import.js'
import { readWhole, writeWhole } from './fs-utils.js'
import { projectOriginKey } from './git-origin.js'
import type { ProjectFilterTarget } from './parser.js'
import { DURABLE_PROVIDER_NAMES, DURABLE_SOURCE_DAYS } from './session-cache.js'
import type { DateRange, ProjectSummary } from './types.js'

// Bumped to 27: claude-haiku-4.5 copilot store rows now price correctly (alias added) — #1093.
// Previously the raw id 'claude-haiku-4.5' (tier-first, dot) from session-store.db had no
// pricing alias, so days finalized with this model were stuck at $0. No self-heal via prefix
// fallback exists for this id, so a version bump is required to force re-derivation.
// Bumped to 26: copilot input/cache tokens for sessions covered by the CLI's
// session-store.db move from one shutdown-rollup lump (stamped at session end)
// to per-request DB rows with real timestamps, supplementary accounting calls
// (rollups, residuals, paired rows) stop counting as api/model calls, and
// reasoning tokens leave the copilot cost recompute (they are inside the
// output the per-turn calls already bill). Per-day attribution, call counts and
// costs all move, so days finalized under an earlier version would disagree
// with the live parse.
//
// Why 26 and not 21 (the number this change first claimed): 20 is #1040 (codex
// model attribution), 18 was burned by an earlier public head of THIS change
// under different accounting, and 21-25 landed on main while this branch was in
// validation — 25 in particular was spent by #1056 (`codex-auto-review`
// pricing) after this PR had already minted it, which is why the number moves
// again here. 26 is the first free number on main's ladder — and it is load
// bearing beyond the collision: the branch's own validators already hold
// daily-cache.v21.json files whose copilot slices were carried stale by the
// bug PENDING_REDERIVE_PROVIDER_VERSIONS fixes below, and only a number those files
// cannot claim gets them re-derived. isMigratableCache/adoptOlderDailyCaches
// carry a same-or-newer version forward as FINALIZED without re-deriving it,
// so a number can never mean two accountings. (feat/core-extraction also sits
// at 26 and reconciles at its final merge by keeping the max.)
//
// Bumped to 25: `codex-auto-review` now prices as the recommended GPT-5.5
// row (#1047). Days already finalized under v24 keep that id at $0
// forever unless MIN_SUPPORTED_VERSION moves: the daily cache has no
// per-provider invalidation. The Codex parse version and CODEX_CACHE_VERSION
// move with this so the lower caches reprice first; this pass then re-derives
// ALL days from the warm session cache (seconds, not a full re-parse).
// adoptOlderDailyCaches keeps the superseded file as the baseline. v21 is
// #946, v22 was this PR's earlier claim, v23 is #1075, v24 is #1090.
//
// Bumped to 20: the Codex fast-path read a nested
// `base_instructions.provenance.model` out of `session_meta` as if it were
// `payload.model` (#1040), so every call a rollout attributed from session
// metadata - the ones before its first `turn_context`, and every one after a
// mid-file `session_meta` - was credited to the wrong model. The codex parse
// version and CODEX_CACHE_VERSION move with it, but the daily cache has no
// per-provider invalidation, so days already finalized keep the wrong model
// rows forever unless MIN_SUPPORTED_VERSION moves too. This pass re-derives
// ALL days for EVERY provider off the warm session cache, so it costs seconds
// rather than a full re-parse, and it is lossless: adoptOlderDailyCaches keeps
// the superseded v19 file as the baseline, and the partial-survival guard from
// #1033 holds any day whose sources have only partly aged out. On a real
// 110-day cache the 19 -> 20 pass moved ZERO days down and lost none: 100 days
// came back byte-identical and 9 grok days rose by $19.80 in total, clearing
// rollups the grok parse change had left stale, while every codex model row
// stayed identical (that corpus predates the `provenance` field, so the fix it
// carries has nothing to correct there).
//
// Bumped to 19: Grok authoritative usage now keeps one session-level rollup
// from top-level totals, clamps reasoning to reported output, and labels mixed
// authoritative/heuristic coverage. Every day finalized under the previous
// accounting carries the old Grok totals, and the daily cache has no
// per-provider invalidation, so raising MIN_SUPPORTED_VERSION is the only
// lever: it forces a one-time re-derivation of ALL days, for every provider,
// not just Grok. That pass reads the warm session cache (CACHE_VERSION is
// unchanged and only PROVIDER_PARSE_VERSIONS.grok moved), so it costs seconds
// rather than a full re-parse, and adoptOlderDailyCaches keeps the superseded
// file as the baseline for days no source can still re-derive. Days whose
// sources only PARTLY survive are held by the partial-survival guard in
// mergeDayEntries, which is what makes a global re-derive safe to force: on a
// real 108-day cache the 17 -> 19 pass moves Grok cost and tokens and nothing
// else - the day-by-day call counts come back identical.
//
// The shipped predecessor is v17; v18 was an unreleased draft of this change
// and only exists in pre-release checkouts. 19 clears both.
//
// Bumped to 17: copilot CLI sessions were misclassified as VS Code transcripts
// (#944), so days finalized at v16 or earlier carry output-only copilot costs —
// the session.shutdown rollup's input/cache tokens were dropped. Raising
// MIN_SUPPORTED_VERSION forces the one-time re-derivation under the
// provenance-based classification; sourceless days carry forward as-is.
//
// v16: Codex discovery is structural instead of originator-gated
// (#873/#626), so rollouts written by third-party frontends driving
// `codex app-server` ("t3code_desktop", "JetBrains.IntelliJ IDEA", ...) now
// contribute usage that v15 rollups never contained. Those files were rejected
// before they were ever parsed, so nothing downstream can notice on its own:
// `usage-aggregator` serves every day before today from this cache, and
// retention is ten years, so an upgrading user with a warm cache would keep the
// pre-fix history forever while today's numbers silently disagreed with it.
// Raising MIN_SUPPORTED_VERSION forces the one-time re-derivation.
//
// v15: per-project daily rollups. Days and provider slices now carry
// a `projects` breakdown (cost/calls/savings/sessions per project) so project
// history outlives the session files, like models and categories already do.
// This bump is the first to ride the v14 carry-forward: the old cache is
// adopted losslessly and only days whose sources survive are re-derived (now
// with projects); days already sourceless keep their totals and simply have
// no project split.
//
// v14: NEVER-LOSE history. Session files are ephemeral (Claude Code
// deletes transcripts after ~30 days), so a day that can no longer be re-derived
// from sources exists ONLY in this cache. Every earlier version treated the
// cache as disposable — schema bumps, savings-config changes, timezone changes
// and incomplete-hydration retries all dropped the days and re-derived from
// whatever sources survived, silently truncating history to the source-retention
// window (five bumps between 2026-06-22 and 2026-07-16 erased everything before
// 2026-04-24 on a machine with usage since March). From v14 on, invalidation
// re-derives what it can and CARRIES FORWARD every (day, provider) slice it
// cannot, and loading a missing/unsupported cache file adopts days from every
// older daily-cache file in the cache dir instead of starting empty. Bumping
// the version now only forces re-derivation of days whose sources still exist;
// it must never again lose the rest. DailyEntry.providers slices carry a full
// per-provider breakdown (tokens, models, categories) so those carry-forwards
// stay exact across rebuilds.
//
// v13: day bucketing is now TURN-anchored (a turn's whole cost/calls
// land on the day of its user-message timestamp) to match the live headline/
// report rollup. v12 bucketed each call by its own timestamp, so a midnight-
// straddling turn split across two days and history.daily / the provider
// breakdown never reconciled to current.cost. Raising MIN_SUPPORTED_VERSION
// forces the one-time re-hydration that rebuilds history under turn bucketing.
//
// v12: CodeWhale support adds historical usage that earlier rollups
// did not contain. Both the CodeWhale branch and the kiro credit-pricing
// change (below) claimed v11 independently, so v12 is the first version that
// contains both; raising MIN_SUPPORTED_VERSION forces the one-time
// re-hydration for days finalized at either v11.
//
// v11: kiro cost accounting changed (metered credits pass through
// the session cache instead of being re-priced from estimated tokens), so
// days finalized at v10 carry token-estimated kiro costs that were off by up
// to 16× per model. Raising MIN_SUPPORTED_VERSION forces the one-time full
// re-hydration that backfills history under credit-based pricing.
//
// v10: cursor accounting changed (real composer context tokens on
// conversation-anchored records, Cursor-published composer pricing), so days
// finalized at v9 carry the old double-counted agentKv estimates and
// sonnet-proxy composer costs.
//
// v9: providers added since the v8 rollup (Grok, Hermes, ZCode) parse usage
// that older binaries skipped. v8 added local-model savings to the daily
// rollup; the `savingsConfigHash` field is invalidated separately when the
// user changes their `localModelSavings` mapping.
// v23: codex pricing fix (#1075) - reasoning tokens were billed on top of
// output (they are a subset of it) and cache_write_input_tokens was ignored, so
// days finalized at v20 carry codex costs overstated by ~3.5% and codex output
// tokens overstated by ~34.6%. Raising MIN_SUPPORTED_VERSION forces the
// one-time re-derivation.
// It takes 23, not 21: v21 is claimed by the #946 landing branch and v22 by
// PR #1056, so those numbers are spoken for and reusing one would let two
// incompatible schemas share a filename. (feat/core-extraction sits at 26 and
// reconciles at its final merge by keeping the max.)
//
// v24: gpt-5.6-codex / gpt-5.6-codex-max pricing (#1077) - added as explicit
// litellm-snapshot.json rows. getModelCosts already resolved both ids to the
// correct rate via the `gpt-5.6` prefix fallback before this landed, so a day
// finalized on any binary that had a `gpt-5.6` snapshot row already carries
// the right cost; this bump only matters for a day finalized before THAT (a
// window where neither existed). The daily cache has no per-provider
// invalidation, so there is no way to tell those days apart from here -
// raising MIN_SUPPORTED_VERSION forces the one-time re-derivation for
// everyone, which is a lossless no-op for days already correct.
// v25: #1047 activity-id pricing. v24 on main already shipped #1090.
// v26: #946 copilot session-store accounting (see the top of this ladder).
// v27: #1093 claude-haiku-4.5 alias (see top).
// v28: #1115 report/optimize output tokens go through billableOutputTokens.
// Exclusive providers (Grok and the rest) were under-counted by reasoningTokens
// in finalized daily rows; inclusive {claude,codex,copilot} were correct there
// but optimize added reasoning again. Re-derive so report matches the live parse.
// v29: #1118 OrcaRouter route pricing (fusion aliases + peel; auto stays unpriced).
// v28 on main already shipped #1115.
// v31: Hermes cost provenance. Subscription-included sessions stay $0,
// explicit estimates retain their status, and surviving Hermes sources replace
// v29 slices produced by the old API-equivalent fallback.
// 31: #1234 Hermes cost contract; 30 is claimed by #1132.
// v32: DSH session formats v1-v3 and inclusive reasoning accounting. Re-derive
// finalized DSH days so migrated generations and retry attempts replace the
// v0-only totals, and reasoning detail is not added on top of full output.
// v33: #1450 billing routes. `day.models` is keyed by modelRowKey (display
// name + route label) instead of the raw provider id, so a route the provider
// recorded in its own column (Hermes `billing_provider`) survives into the
// finalized day; the raw id alone cannot carry it. A v32 day holds raw ids,
// which re-derive to the same rows for direct calls and to "(Bedrock)" rows
// for Bedrock-shaped ids, but its Hermes column routes are unrecoverable
// without a re-parse, so hermes joins PENDING_REDERIVE_PROVIDER_VERSIONS.
// v34: Warp cost accounting changed the same way kiro's did at v11 - Warp's
// own billing record (provider cost / charged usage / metered credits) now
// passes through the session cache instead of being re-priced from the token
// floor, which understated or overstated every Warp day. Days finalized at v33
// carry the floor figure; the bump re-derives those whose Warp conversations
// still exist (Warp's sqlite is durable, so effectively all of them) and
// carries the rest forward untouched. Call counts are unchanged, so no
// PENDING_REDERIVE entry is needed and the partial-survival guard is unaffected.
// v35: a non-Anthropic model with no published cache-write rate now bills
// cache-write tokens at its input rate instead of a fabricated 1.25x. Days
// finalized at v34 overstate those tokens; the bump re-derives surviving days.
// v36: Cursor Agent counts every assistant message of an agentic loop, not
// just the first after each user message, and bills tool_use inputs and the
// full user text. Days finalized at v35 hold a fraction of those calls; the
// provider parse version alone re-parses sessions but never reopens a
// finalized day, so the bump re-derives surviving days. Call counts only
// rise, so no PENDING_REDERIVE entry is needed.
// v37: #1547 OpenCode/KiloCode. A turn CodeBurn cannot price keeps the cost
// OpenCode recorded instead of $0, and Vertex turns land on a "(Vertex)" row.
// Days finalized at v36 hold $0 and the unrouted row; the bump re-derives
// surviving days. Call counts are unchanged.
// v38: #1529 Copilot OTel conversations land on their VS Code workspace
// instead of `copilot-chat`. Only the per-project split moves; cost, tokens and
// calls are unchanged. Settled days keep the old split unless they re-derive,
// and the session cache still holds their calls, so the bump re-derives them.
// Calls whose spans were already pruned from agent-traces.db keep the old
// label: the copilot re-parse only replaces calls the DB still holds.
// v39: #986 Cursor Agent reads CLI sessions that exist only in
// ~/.cursor/chats/*/*/store.db. Days finalized at v38 miss those calls; the
// bump re-derives surviving days. Call counts only rise.
// v40: Codex fork usage after the copied-history burst was clipped by the old
// 5s window. Re-derive Codex slices from the updated session cache so settled
// days recover those calls and tokens.
// v41: OMP side calls (`model_usage` entries: find, judge, cache warming) now
// count. Days finalized at v40 miss them; the bump re-derives surviving days.
// Call counts and cost only rise.
// v42: #1076 long-context tiers. A Codex call past a model's published
// long-context threshold prices at the tier rate, so settled days re-derive.
// v43: Codex response-level token_usage_record repairs compacted/interrupted
// responses and suppresses stale token_count twins. Counts can rise or fall,
// so re-derive surviving days and allow the Codex slice to shrink once.
// v44: Claude queued_command human prompts split and reclassify turns. Calls
// and tokens are unchanged, but settled category totals need re-derivation.
// v45: #1581 ZCode user prompt text now reaches classification. Calls and
// cost are unchanged, but settled zcode category totals need re-derivation.
// v46: Devin usage comes from sessions.db instead of the transcript exports,
// which held a few sessions and dated steps without metadata.created_at on the
// session's last activity. Days finalized at v45 miss most Devin calls, and a
// day can also lose calls that now land on their real date, so devin joins
// PENDING_REDERIVE_PROVIDER_VERSIONS.
// v47: Copilot chat-session journals read request-level promptTokens, repairing
// missing input usage and input-only calls. Re-derive settled days from the
// corrected session cache; calls and cost only rise.
// v48: #1620 Antigravity manage_task/search_web/read_url_content/invoke_subagent
// reclassify turns. Calls and cost are unchanged, but settled antigravity
// category totals need re-derivation.
// v49: Crush's recorded cumulative session cost now passes through the session
// cache instead of being re-priced from its non-cumulative token counters. Days
// finalized before v49 hold the re-priced figure with unchanged call counts, so the
// read path's equal-call rule keeps them; the bump re-derives surviving days.
// Call counts are unchanged, so no PENDING_REDERIVE_PROVIDER_VERSIONS entry is
// needed.
// v50: Hermes uses its native Windows LOCALAPPDATA root; finalized days can
// miss sessions there and must be re-derived after the default path is fixed.
// v51: honor redirected Copilot and Cursor editor data roots. Backfill settled
// days that previously missed usage stored under APPDATA or XDG_CONFIG_HOME.
// v52: DSH session format v4 (dsh 0.2.0-rc.2) is read; days finalized while
// those sessions were skipped re-derive. Calls only rise, so no
// PENDING_REDERIVE_PROVIDER_VERSIONS entry is needed.
// v53: #1616 Codex priority-tier pricing. Turns run under Codex's Fast speed
// setting bill at the published priority rates (2x on most gpt-5/6 rows, 2.5x
// on gpt-5.5; per-row, derived from LiteLLM's priority keys), so settled days
// under-price them; the bump re-derives surviving days off the warm session
// cache. MIN_SUPPORTED_VERSION stays at 28 (#1478's convention: a version bump
// alone re-derives warm caches, so raising the floor buys nothing).
// v54: `codex-auto-review` prices as gpt-5.4 before 30 Jul 2026 and GPT-5.6
// Luna from then on (OpenAI's auto-review move), not gpt-5.5, so settled days
// over-price it. Only cost falls; call counts are unchanged, so no
// PENDING_REDERIVE_PROVIDER_VERSIONS entry is needed.
// v55: Codex service_tier "flex" bills at the published Flex rates instead of
// standard, and `gpt-reserve` / `gpt-5.3-spark` price as GPT-5.6 Luna / GPT-5.3
// Codex Spark instead of $0. Only cost moves; call counts are unchanged, so no
// PENDING_REDERIVE_PROVIDER_VERSIONS entry is needed.
// v56: Copilot assistant.message events with no outputTokens (CLI 1.0.8x, the
// VS Code agent host) count as calls, and their shutdown rollup (or, under
// session-store rows, its residual) carries the output it previously dropped.
// Settled days re-derive. Calls only rise, except a store row and its message
// straddling midnight, which moves one call to the next day; copilot's
// PENDING_REDERIVE contract moves to 56 so that day may shrink once.
// v57: Copilot session-store rows carry their own output where no per-turn call
// does, so a session that never wrote session.shutdown (ACP hosts such as
// JetBrains AI Chat) counts its output, and grok-4.6 prices at xAI's $2/M input
// instead of Azure's $1.25/M. Output and cost only rise; call counts are
// unchanged, so no PENDING_REDERIVE_PROVIDER_VERSIONS entry is needed.
// v58: Cursor Agent transcript turns are dated by their prompt's <timestamp>
// tag instead of the session's last write. Settled days re-derive; a session
// that crossed midnight moves calls to an earlier day, so cursor-agent joins
// PENDING_REDERIVE_PROVIDER_VERSIONS at 58.
// v59: Antigravity reads cache-read tokens from gen_metadata and the RPC usage,
// and the standalone app's placeholder-only model (MODEL_PLACEHOLDER_M16, stored
// as "gemini-pro-default") prices as gemini-3.1-pro-high instead of $0, with
// the above-200k tier. Cache read and cost only rise. Standalone rows without
// created_at move from the file-mtime day to their first step's day, so a
// session that crossed midnight moves calls to an earlier day, and antigravity
// joins PENDING_REDERIVE_PROVIDER_VERSIONS at 59.
// v60: Mistral Vibe 2.26 Unified Harness sessions (`unified/<id>/`) are read;
// days finalized while they were skipped re-derive. Calls only rise, so no
// PENDING_REDERIVE_PROVIDER_VERSIONS entry is needed.
// v61: #1579 Claude Desktop usage-ledger records (Claude-3p Cowork and Code)
// are read and de-duplicated against matching transcript calls. Calls only
// rise, so no PENDING_REDERIVE_PROVIDER_VERSIONS entry is needed.
// v62: Devin's SWE-2 prices at Cognition's list rate and swe-1-7-lightning as
// swe-1.7-lightning instead of $0. Only cost rises; call counts are unchanged,
// so no PENDING_REDERIVE_PROVIDER_VERSIONS entry is needed.
// v63: Cline CLI input tokens include cache reads and writes, which were then
// billed again at the cache rates. Only input tokens and estimated cost fall;
// call counts are unchanged, so no PENDING_REDERIVE_PROVIDER_VERSIONS entry is
// needed.
// v64: Kimi Code's `kimi-for-coding` prices by the model it served on the call's
// date (K2.5, K2.6, K2.7 Code) instead of retired K2 Thinking, and
// `kimi-for-coding-highspeed` prices at K2.7 Code HighSpeed instead of $0.
// From 11 Sep 2026 the alias served K2.8 Preview, which has no published rate;
// those calls price as K2.7 Code and are marked estimated.
// Calls are unchanged, so no PENDING_REDERIVE_PROVIDER_VERSIONS entry is needed.
// v65: Grok Build reads per-request usage from logs/unified.jsonl and uses it
// in place of a session dir's one-call rollup for every session the log holds;
// days finalized without it re-derive. A logged session's single rollup call,
// dated at its last activity, becomes one call per request dated at that
// request, so a session that crossed midnight moves calls to an earlier day and
// grok joins PENDING_REDERIVE_PROVIDER_VERSIONS at 65.
// v66: Codex fork replay bursts drop only records found in the parent rollout;
// burst records the parent kept only inside a running total now count. Calls
// only rise, so no PENDING_REDERIVE_PROVIDER_VERSIONS entry is needed.
// v67: a day's project split is keyed per (label, path) instead of per label,
// which kept only the first path a label showed that day and handed the whole
// label (e.g. every home-folder Claude session) to whichever project owned it.
// Day and provider totals are unchanged, only the split inside them moves, so
// no PENDING_REDERIVE_PROVIDER_VERSIONS entry is needed.
// v68: Kimi Code sessions whose state.json carries `cwd` but no `workDir` land
// on that folder. Only the per-project split moves; cost, tokens and calls are
// unchanged, so the bump re-derives surviving days.
// v69: Claude calls go to the project of their own cwd, so a session that
// moved folders splits across projects per call. Settled days re-derive their
// project rows; provider call counts and cost are unchanged, so no
// PENDING_REDERIVE_PROVIDER_VERSIONS entry is needed. Days whose transcripts
// are gone keep their old single-project attribution.
// v70: a day's project entry records the `origin` remote of its checkout, so
// clones and worktrees of one repository still group once the folder is
// deleted. Totals and the split are unchanged; surviving days re-derive to
// pick it up, carried days stay as they were.
// v71: a Cursor usage import that landed while the running binary had no
// daily-cache file of its own skipped its invalidation, so adoption carried the
// local Cursor estimates back and the guard kept them over the imported events,
// which are fewer calls. cursor joins PENDING_REDERIVE_PROVIDER_VERSIONS at 71.
// v72: on days a Cursor import fully covers, the parse produces no local
// cursor-agent (or Grok Bot, when the import holds its rows) slice, so the
// merge carried the old one on top of the imported rows. Adoption and the
// complete re-derive now drop those slices; the bump repairs carried days.
// v73: cursor-agent skips agent transcripts of Cursor IDE chats, which the
// cursor provider already counts from the IDE database. Those calls leave
// cursor-agent, so it joins PENDING_REDERIVE_PROVIDER_VERSIONS at 73.
// v74: Antigravity sessions whose gen_metadata lacks usage.model are parsed
// instead of dropped, Gemini 3.8 Flash placeholders get their own ids and
// Gemini 3 Flash -a/-d rows are priced. Calls and cost only rise, so no
// PENDING_REDERIVE_PROVIDER_VERSIONS entry is needed.
// v75: Copilot chat-session requests count every agent round and bill from
// copilotCredits, and a chat session that also ran on the agent host is left
// to it. That twin drops calls, so copilot joins
// PENDING_REDERIVE_PROVIDER_VERSIONS at 75.
// v76: Codex reads the Zstandard-compressed rollouts (`rollout-*.jsonl.zst`)
// Codex moves cold sessions into, which were skipped, so days settled after
// that move miss their Codex usage. Calls and cost only rise, so no
// PENDING_REDERIVE_PROVIDER_VERSIONS entry is needed.
// v77: Warp conversations that carry only total_billed_cost_in_cents are
// priced from it instead of the credits estimate. Calls are unchanged, so no
// PENDING_REDERIVE_PROVIDER_VERSIONS entry is needed. 77 is the generation
// both 0.9.27 upgrade paths converge on; no-zstd Nodes can no longer run since
// the 22.15 floor.
// v78: subagent messages from Claude Code before 2.1.307 never got a final
// usage row, and their output is now estimated from content. Days settled on
// the placeholder counts re-derive so they carry it. Calls are unchanged and
// output and cost only rise, so no PENDING_REDERIVE_PROVIDER_VERSIONS entry is
// needed. The re-derive also moves the Claude activity split (exploration,
// coding and delegation turns and their cost share, edit turns, one-shot
// counts) of days whose transcripts survive onto the streamed-tool-blocks
// parse (October 2026), which left settled days on the old split.
// v79: the November provider fixes reach settled days. Calls leave a day for
// codex (rate-limit pings are no longer calls), copilot (a chat that both the
// trace database and a transcript record counts once), cursor (old
// conversations' streams are no longer billed at the database mtime, cut
// streams move to their own bubble time), goose (UTC timestamps can move a
// session across midnight) and quickdesk (an estimate stops counting once its
// metrics land), so those providers join PENDING_REDERIVE_PROVIDER_VERSIONS at
// 79. Qwen and Hermes tokens, Droid model ids, Cline-family recorded costs,
// Antigravity output, Warp exchange shares and version-boundary pricing change
// with calls unchanged or rising, which the bump alone re-derives.
// v80: settled days pick up Kimi Code managed workspaces (wm_*). Discovery only
// adds calls, so no PENDING_REDERIVE_PROVIDER_VERSIONS entry is needed.
// v81: reprice settled Antigravity days for users who already configured rates or discounts.
// v82: a Copilot rollup that kept counting through a compaction and equals its
// rows exactly no longer serves the pre-compaction rows again as a residual
// (#1968). Residuals carry no call weight, so calls are unchanged and the bump
// re-derives days that still have calls. A day whose only Copilot usage was
// that residual (0 calls, cost above 0) gets no fresh slice and keeps its old
// cost; there is no rebuild command for it.
// v83: a Pi or OMP fork no longer counts the history it copied from its
// parent (#1986). Calls leave the days that history ran on, so pi and omp
// join PENDING_REDERIVE_PROVIDER_VERSIONS at 83.
// v84: Antigravity counts failed attempts and context-compaction steps, and a
// generation a fork or battle copy holds counts once, in its parent. Calls
// leave the days a copy held them on, so antigravity's
// PENDING_REDERIVE_PROVIDER_VERSIONS contract moves to 84.
// v85: Antigravity calls group into one turn per prompt and its edit, write,
// read and shell tools classify, so turn counts, categories, edit turns and
// one-shot counts move. Calls and cost are unchanged, so no
// PENDING_REDERIVE_PROVIDER_VERSIONS entry is needed.
// v86: Copilot CLI events of one API call count as one call, a prompt's calls
// as one turn, and a store row carrying GitHub's billed amount costs that
// amount. Calls leave settled days, so copilot moves to 86.
// v87: Antigravity's plan list (update_steps) classifies as TodoWrite and
// manage_task no longer does, and failed steps of every tool count, so
// categories and retries move. Calls and cost are unchanged, so no
// PENDING_REDERIVE_PROVIDER_VERSIONS entry is needed.
// v88: Antigravity shell calls keep their command lines, so a read-shaped
// command no longer counts as a check between edits and retries and one-shot
// counts move. Calls and cost are unchanged, so no
// PENDING_REDERIVE_PROVIDER_VERSIONS entry is needed.
// v89: an Antigravity prompt whose only model call failed counts as a turn with
// one call of no tokens, and a conversation with no recorded folder is placed
// by the folders its steps name, so call and turn counts and projects of
// settled days move; antigravity moves to 89.
// v90: Copilot CLI calls keep their tool steps, failed steps and the lines
// they changed, and their tools take the common names, so categories, retries
// and one-shot counts move. Every Copilot day the session cache still holds is
// rebuilt from it with the same calls and cost, so no
// PENDING_REDERIVE_PROVIDER_VERSIONS entry is needed.
// v91: a Copilot store compaction row is a call of the prompt it ran in, not a
// turn of its own, so turn counts and categories move. Calls and cost are
// unchanged, so no PENDING_REDERIVE_PROVIDER_VERSIONS entry is needed; a
// report filtered to copilot overlays its fresh days on equal calls.
// v92: OpenCode and Kilo Code read tool calls, text and reasoning parts from the
// session_part table that OpenCode 2.4 and later write, so tool counts and
// categories of settled days move. Calls and cost are unchanged, so no
// PENDING_REDERIVE_PROVIDER_VERSIONS entry is needed.
// v93: Goose schema-15+ sessions yield one call per usage_ledger row at the
// row's own timestamp instead of one lump on the session's last day, with
// cache tokens counted (#1988). Calls leave the lump's day, so goose moves
// to 93.
// v94: a model id with a speed word (`-fast`, `-priority`, `-ultrafast`) and no
// price row of its own bills its base row at that speed's published
// multiplier, finds its own row in any letter case or under its maker's
// prefix, and is marked estimated where the source publishes no rate for it; a
// fast call on a row without a fast multiplier is marked estimated too. Only
// cost and the estimated share move; call counts are unchanged, so no
// PENDING_REDERIVE_PROVIDER_VERSIONS entry is needed.
// v95: Claude Desktop sessions under the Windows `Claude-Data` and `Claude-3p`
// folders are found (#1936), so days saved before can gain calls. Discovery only
// adds calls, so no PENDING_REDERIVE_PROVIDER_VERSIONS entry is needed.
// v96: a model id ending in `:thinking` costs what its untagged id costs, with
// the same estimated mark; before, a prefix match could price it from an older
// family's row. Only cost and the estimated share move; call
// counts are unchanged, so no PENDING_REDERIVE_PROVIDER_VERSIONS entry is needed.
// v97: a Claude Desktop usage-ledger row found under more than one Desktop root
// counts once instead of once per root. Recent days are re-derived with one
// count per row; older saved days are left as they are. Calls fall, but claude
// gets no PENDING_REDERIVE_PROVIDER_VERSIONS entry: one would let a single-root
// user's settled days whose transcripts are gone shrink to what survives. The
// new Windows roots (v95) never reached a release before this, so no released
// build saved a doubled day from them; an identical ledger under both macOS
// roots keeps its older saved days as they were.
// v98: an OpenCode or Kilo Code session whose turns hold parts but no usage
// keeps its own token totals, and a session whose turns another source (the
// file store or a second database file) already counted no longer gets its
// totals added again. Recent days are re-derived; older saved days are left as
// they are. Calls rise for sessions that had lost their totals and fall for the
// repeated ones, but neither tool gets a PENDING_REDERIVE_PROVIDER_VERSIONS
// entry: one would let settled days whose sources are gone shrink to what
// survives.
// v99: a turn held both in the OpenCode file store (or another database file)
// and in an OpenCode or Kilo Code database blocks the session's totals only
// when the copy counted first recorded usage. A session whose counted copy had
// none gets its totals back; one whose database copy had none no longer gets
// them added on top. Recent days are re-derived; older saved days are left as
// they are, so neither tool gets a PENDING_REDERIVE_PROVIDER_VERSIONS entry,
// for the same reason as v98.
// v101 (v100 is held by a pending price change): the call that carries an
// OpenCode or Kilo Code session's own totals no longer counts as a call when
// the session's turns are already calls. Calls fall for sessions whose totals
// were recovered beside existing calls; tokens and cost are unchanged. Recent
// days are re-derived; older saved days are left as they are, and neither tool
// gets a PENDING_REDERIVE_PROVIDER_VERSIONS entry, for the same reason as v98.
// v102: a speed id whose base, or whose lower-case spelling, a user price override
// prices takes that override in every letter case and maker prefix; a user
// override or alias written for a `:thinking` id wins in any letter case, also
// over the grok-4.6 long-prompt rates and the dated Kimi Code swap; and a fast
// or ultrafast call is marked estimated from the tier and long-context rates it
// is billed at. Rates and estimated marks move; call counts are unchanged, so no
// PENDING_REDERIVE_PROVIDER_VERSIONS entry is needed.
// v103: the bundled price list was refreshed (the held v100 slot). Days saved
// under the old list are re-derived, so a model that had no price (GPT-6.3
// Astra) and a model whose rate moved are costed at the new list. Only cost
// moves; call counts are unchanged, so no PENDING_REDERIVE_PROVIDER_VERSIONS
// entry is needed.
// v104: Claude calls the transcript leaves out (claude-background.ts) add cost
// and tokens under their own category. Cost only rises; call counts are
// unchanged, so no PENDING_REDERIVE_PROVIDER_VERSIONS entry is needed.
// v105: a Grok Build session is read turn by turn, on the day each turn ran and
// at the cost Grok recorded, from its session dir or from the background
// service's record (agent-host/sessions/<uuid>/usage.json). A build before this
// put a session's usage on its last day, and saw none for one with that record. grok keeps its entry at 65: its log rotates while its session dirs stay,
// so a day re-derived regardless could fall to the few sessions still on disk.
// Also v105: chats made in the desktop app since its rename are read from its
// agent host's store, where a build before this saw none. cursor gets no entry:
// its calls fall only by the Grok CLI's rows on a synced bill, and a day a bill
// covers whole is re-derived anyway; one it covers in part keeps those rows.
// v106: the copy of a Claude message written at auto-compact without its usage no
// longer replaces the message, so a day's tokens and cost can rise. A copy whose
// message is in no transcript was a call and is not one now. claude gets no
// PENDING_REDERIVE_PROVIDER_VERSIONS entry: Claude Code deletes old transcripts, so
// a day re-derived regardless could fall to the few still on disk. A settled day
// that would lose such a call therefore keeps its old figures.
// v107: a Kimi Code usage record whose alias no llm.request names takes its
// model from the kimi-code/<id> alias, and the bare k3.1-pro ids price. Calls
// on such wires were saved as `kimicode-unknown` at $0, so a settled day
// holding them understates its Kimi Code cost; the day is re-derived. Only the
// model row, the cost and the estimated share move; call counts are unchanged,
// so no PENDING_REDERIVE_PROVIDER_VERSIONS entry is needed.
// v108: settled days pick up Pi cache warming and sessions kept in a custom Pi
// session folder (#1987). Calls only rise, so no
// PENDING_REDERIVE_PROVIDER_VERSIONS entry is needed.
// v109: a Claude message held by two transcripts could be saved under both when
// one was read while the other was growing or outside the range, and a prompt
// read before its reply was merged into the prompt before it. Calls and cost
// fall, turn counts and categories move. claude gets no
// PENDING_REDERIVE_PROVIDER_VERSIONS entry: Claude Code deletes old transcripts,
// so a day re-derived regardless could fall to the few still on disk. Recent
// days are corrected; an older saved day with a repeated message stays as it is.
// v111: OpenCode and KiloCode turns take their category from the MCP calls made
// inside code mode, and no longer from built-in tools misread as MCP calls. Only
// the activity split moves; call counts are unchanged, so no
// PENDING_REDERIVE_PROVIDER_VERSIONS entry is needed. v110 was never used.
// v112: a Copilot CLI call counts from its own usage record (#2109). A saved day
// could miss the input of a session that never shut down, hold a shutdown total
// on top of the calls it sums, or hold a forked session's copied calls again.
// Calls can fall, so copilot is re-derived once (see
// PENDING_REDERIVE_PROVIDER_VERSIONS).
// v113: one empty copy of a Claude message no longer drops all background usage
// of its session, so a day's tokens and cost can rise. claude gets no
// PENDING_REDERIVE_PROVIDER_VERSIONS entry: Claude Code deletes old transcripts,
// so a day re-derived regardless could fall to the few still on disk.
// v114: a Claude message a fork copied counts for the session it was written in,
// so a day's cost can move from one project to another. Its calls and cost stay,
// so no PENDING_REDERIVE_PROVIDER_VERSIONS entry is needed.
// v116: a Cursor or Grok Build session is under the folder it ran in, and under
// "No folder" when none was recorded, no longer under the last word of a dashed
// name or the reader's own name. Calls and cost stay, so no
// PENDING_REDERIVE_PROVIDER_VERSIONS entry is needed. v115 was only used by test
// builds of the usage database.
// v117: Codex turns follow Codex's task ids (a prompt typed while a task runs
// starts the next turn), stored prompts leave out the text Codex adds itself,
// code-mode scripts count the shell commands, edits, MCP calls and plan updates
// they run, Agent counts spawns only, and input written to a running command is
// no call of its own. Turn counts, categories, edit turns and one-shot counts
// move; calls and cost are unchanged, so no PENDING_REDERIVE_PROVIDER_VERSIONS
// entry is needed.
// v118: a Codex web search that runs a query is priced at the per-query rate
// LiteLLM publishes for the call's model, and an effort chosen mid-turn labels
// the calls after it, and a paginated helper's first turn takes its spawn
// message as the prompt. Only cost rises; call counts are unchanged, so no
// PENDING_REDERIVE_PROVIDER_VERSIONS entry is needed, and a settled day whose
// rollouts are gone keeps the cost it holds. The same version also covers a
// reviewer's responses priced from the parent rollout (cost rises) and failed
// or copied searches left unpriced (none on measured data); neither moves a
// call count, so a day whose rollouts are gone still keeps what it holds.
// Searches of a response already counted from another rollout are left
// unpriced too (cost only falls where it was counted twice). The first calls
// of a helper or fork that copied no history now count (cost only rises).
// v119: Codex code-mode shell steps keep the command lines their items record,
// so a read-shaped command no longer counts as a check between edits and
// retries and one-shot counts move, and a helper filed under its parent's
// session takes its spawn message as its first prompt, so categories move.
// Calls and cost are unchanged, so no PENDING_REDERIVE_PROVIDER_VERSIONS entry
// is needed.
// v120: include agent-prefixed Cursor transcripts missed on sealed days.
// Existing store and IDE copies still count once.
// v121: deduplicate multi-call Claude Desktop usage-ledger turn rows against
// summed transcript turn calls. Recent days are re-derived with one count per
// turn; older saved days are left as they are. Calls fall, but claude gets no
// PENDING_REDERIVE_PROVIDER_VERSIONS entry: Claude Code deletes old
// transcripts, so a day re-derived regardless could fall to the few still on
// disk.
export const DAILY_CACHE_VERSION = 121
const MIN_SUPPORTED_VERSION = 28

/// Providers whose per-day CALL COUNT means something different at
/// DAILY_CACHE_VERSION 26 than it did before it. Copilot's supplementary
/// accounting calls (rollups, residuals, store rows paired with a per-turn
/// call) stopped counting as api calls here, so a settled day's re-derivation
/// legitimately reports FEWER calls than the cache holds — which is exactly
/// the shape `isPartialSurvival` reads as "the sources aged out" (see the
/// TRADE-OFF note there, which called this case out in advance). Left
/// unhandled the guard pins every store-era copilot slice to its pre-store
/// value: measured on a real 17 -> 21 upgrade, `overview` served 2,980,804
/// tokens for a day whose fresh derivation is 74,811,412, while
/// `export`/`models`/`audit` (which never read this cache) served the
/// corrected figures off the same machine.
///
/// The exemption is one-shot and provider-scoped, not a relaxation of the
/// guard: `pendingRederive` is set only when a cache is migrated FROM a
/// version below this one, it is spent by the first complete re-derivation,
/// and it only ever fires where that re-derivation actually produced a slice
/// for the (day, provider). A day whose copilot sources are gone yields no
/// fresh slice at all, so it still carries forward whole — the #1033 bar is
/// untouched, in both directions, and every other provider keeps the guard.
const PENDING_REDERIVE_PROVIDER_VERSIONS: Readonly<Record<string, number>> = {
  // 56: a store row now pairs with its tokenless per-turn twin, which can
  // move one call across midnight. 75: chat sessions that also ran on the
  // agent host are no longer counted from the journal. 79: the transcript of
  // a chat the trace database also holds is no longer an extra call. 86: the
  // events of one API call are one call. 112: a call a forked session copied,
  // or a store row saved after its shutdown, is no longer counted again.
  copilot: 112,
  // Codex response records replace stale/zero token_count twins and can
  // legitimately reduce counts as well as recover missing usage. 79: a
  // turn-start rate-limit ping is no longer an estimated call. A day whose
  // only Codex calls were pings has no fresh slice and stays carried: a day
  // slice records no estimated share to tell it from pruned history.
  codex: 79,
  // 31: a v30 file may have been written by #1132's accounting, which never
  // carried the Hermes cost contract. 33: day.models is keyed by route, and a
  // v32 Hermes day cannot know which of its rows went through
  // `billing_provider = bedrock` / `openrouter` (#1450).
  hermes: 33,
  // DSH v0-only parsing and exclusive-reasoning display were both stale in
  // finalized days written before the multi-generation reader.
  dsh: 32,
  // 46: transcript-era Devin days put every step lacking metadata.created_at
  // on the session's last-activity day; sessions.db dates each request.
  devin: 46,
  // 58: transcript turns moved from the session's last write to prompt time.
  // 73: transcripts of Cursor IDE chats are left to the cursor provider.
  'cursor-agent': 73,
  // 59: standalone rows without created_at moved from the file mtime to the
  // first step's time. 84: a generation a fork or battle copy holds counts
  // once, in its parent. 89: a prompt whose only model call failed counts as a
  // call of no tokens in a turn of its own.
  antigravity: 89,
  // 65: logged sessions moved from one rollup at last activity to per-request
  // calls at request time.
  grok: 65,
  // 71: imported Cursor events replace the local estimates with fewer calls.
  // 79: streams of conversations older than the window are dropped, and cut
  // streams move from the database mtime to their newest bubble.
  cursor: 79,
  // 79: zoneless timestamps read as UTC, not local time.
  // 93: one call per usage_ledger row at its own timestamp, cache tokens
  // counted (#1988).
  goose: 93,
  // 79: a sessions.db estimate stops counting once the session's metrics land.
  quickdesk: 79,
  // 83: a fork's copied history is counted once, in its parent. Not raised for
  // #2016: few saved days hold copies it still missed, and any day whose session
  // files were partly deleted would fall to the ones left.
  pi: 83,
  omp: 83,
}

function providersPendingRederiveFrom(fromVersion: number): string[] {
  return Object.entries(PENDING_REDERIVE_PROVIDER_VERSIONS)
    .filter(([, contractVersion]) => fromVersion < contractVersion)
    .map(([provider]) => provider)
}
// Version-suffixed so different binaries each own a distinct file and never
// clobber an incompatible schema. Bumping the version mints a fresh filename;
// adoptOlderDailyCaches then unions days out of every previous file (including
// the pre-versioning `daily-cache.json`, which old binaries still own and we
// never write or delete).
const DAILY_CACHE_FILENAME = `daily-cache.v${DAILY_CACHE_VERSION}.json`

export type ModelDayStats = {
  calls: number
  cost: number
  savingsUSD: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
}

export type CategoryDayStats = { turns: number; cost: number; savingsUSD: number; editTurns: number; oneShotTurns: number }

/// `path` is the project's filesystem path when known — it is what display
/// layers derive a friendly name from once the sessions that carried the
/// mapping are gone.
export type ProjectDayStats = { cost: number; calls: number; savingsUSD: number; sessions: number; path?: string; originKey?: string }

/// One project label can span several real paths (every Claude session started
/// from the home folder shares `-Users-<name>`), so since v67 a day's project
/// split is keyed per (label, path). Days written earlier key by label alone
/// and keep one path for the whole label; they stay readable through
/// projectDayIdentity.
const PROJECT_KEY_SEP = '\u0000'

export function projectDayKey(project: string, path?: string): string {
  return path ? `${project}${PROJECT_KEY_SEP}${path}` : project
}

export function projectDayIdentity(key: string, stats: ProjectDayStats): ProjectFilterTarget & { projectPath: string } {
  const sep = key.indexOf(PROJECT_KEY_SEP)
  return { project: sep === -1 ? key : key.slice(0, sep), projectPath: stats.path ?? '', ...(stats.originKey ? { originKey: stats.originKey } : {}) }
}

export type ProviderDaySlice = {
  calls: number
  cost: number
  savingsUSD: number
  /// Full per-provider breakdown, written since v14. Slices adopted from older
  /// caches carry only the three fields above; carrying such a slice forward
  /// restores exact cost/calls/savings but not the day's token/model/category
  /// split for that provider.
  sessions?: number
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  editTurns?: number
  oneShotTurns?: number
  models?: Record<string, ModelDayStats>
  categories?: Record<string, CategoryDayStats>
  projects?: Record<string, ProjectDayStats>
}

export type DailyEntry = {
  date: string
  cost: number
  savingsUSD: number
  calls: number
  sessions: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  editTurns: number
  oneShotTurns: number
  models: Record<string, ModelDayStats>
  categories: Record<string, CategoryDayStats>
  providers: Record<string, ProviderDaySlice>
  /// Per-project rollup (session-level project attribution). Absent on days
  /// recorded before v15 — those days keep their totals but have no project
  /// split, and nothing can reconstruct one once the sources are gone.
  projects?: Record<string, ProjectDayStats>
  /// Present when some of this day's data was carried forward from an earlier
  /// cache generation instead of re-derived from session files (the files no
  /// longer exist). Carried values keep the accounting of the version that
  /// recorded them — stale accounting beats a silent zero.
  carried?: true
}

export type DailyCache = {
  version: number
  /// Hash of the active `localModelSavings` config at the time the cache
  /// was last written. When the user changes their baseline mapping the
  /// hash mismatches and `ensureCacheHydrated` re-derives available history,
  /// then carries forward slices whose sources are gone.
  savingsConfigHash: string
  /// IANA local timezone the days were bucketed under (day boundaries are
  /// local-time). If the machine's timezone changes, previously-cached days are
  /// bucketed against the wrong midnight, so a mismatch forces a full re-hydrate
  /// (same self-heal as `savingsConfigHash`). Absent on caches written before
  /// this field existed → not treated as a mismatch (no gratuitous rebuild).
  tzKey?: string
  lastComputedDate: string | null
  days: DailyEntry[]
  /// Days dated today or later when the file was read (see `setAsideAhead`).
  /// In the file they are among `days`.
  ahead?: DailyEntry[]
  /// True only once the full backfill window has been hydrated from a COMPLETE
  /// session parse. A cache that was finalized against a partial (interrupted)
  /// session hydration — the "chart is empty for the first ~20 days" bug — reads
  /// as incomplete and is fully re-backfilled. Absent on caches written before
  /// this field existed → treated as incomplete (one self-healing re-backfill).
  complete?: boolean
  /// True once a COMPLETE parse finalized this watermark. The pull-back below
  /// only distrusts caches WITHOUT this stamp: a degraded parse can no longer
  /// set `complete`, so a stamped cache whose watermark sits past its newest
  /// populated day is a legitimately idle tail (recent days had no activity),
  /// not a frozen hole, and re-deriving it every launch is pure waste. Absent
  /// on caches written before this field: distrusted once (one healing
  /// pull-back), then stamped.
  watermarkTrusted?: boolean
  /// Providers still owed the one re-derivation that a migration from a
  /// pre-`DAILY_CACHE_VERSION` cache entitles them to, despite a shrinking
  /// call count (see PENDING_REDERIVE_PROVIDER_VERSIONS). Set by the migration,
  /// cleared by the first COMPLETE re-derive — persisted rather than computed
  /// so a partial parse in between does not silently spend the entitlement.
  pendingRederive?: string[]
}

/** IANA name of the current local timezone (respects the TZ env var). Days are
 *  bucketed by local midnight, so this tags the cache for TZ-change invalidation. */
export function currentTzKey(): string {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || '' } catch { return '' }
}

function getCachePath(): string {
  return join(getCodeburnCacheDir(), DAILY_CACHE_FILENAME)
}

/** Absolute path of the active (version-suffixed) daily cache file. */
export function dailyCachePath(): string {
  return getCachePath()
}

export function emptyCache(savingsConfigHash = ''): DailyCache {
  return { version: DAILY_CACHE_VERSION, savingsConfigHash, tzKey: currentTzKey(), lastComputedDate: null, days: [], complete: false }
}

function isMigratableCache(parsed: unknown): parsed is { version: number; lastComputedDate: string | null; savingsConfigHash?: string; tzKey?: string; days: Record<string, unknown>[]; complete?: boolean } {
  if (!parsed || typeof parsed !== 'object') return false
  const c = parsed as Partial<DailyCache>
  if (typeof c.version !== 'number') return false
  if (!Array.isArray(c.days)) return false
  return c.version >= MIN_SUPPORTED_VERSION && c.version <= DAILY_CACHE_VERSION
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function sanitizeModels(raw: unknown): DailyEntry['models'] {
  if (!isRecord(raw)) return {}
  const out: DailyEntry['models'] = {}
  for (const [name, m] of Object.entries(raw)) {
    if (!isRecord(m)) continue
    setOwn(out, name, {
      calls: num(m.calls),
      cost: num(m.cost),
      savingsUSD: num(m.savingsUSD),
      inputTokens: num(m.inputTokens),
      outputTokens: num(m.outputTokens),
      cacheReadTokens: num(m.cacheReadTokens),
      cacheWriteTokens: num(m.cacheWriteTokens),
    })
  }
  return out
}

function sanitizeCategories(raw: unknown): DailyEntry['categories'] {
  if (!isRecord(raw)) return {}
  const out: DailyEntry['categories'] = {}
  for (const [name, c] of Object.entries(raw)) {
    if (name in Object.prototype || !isRecord(c)) continue
    setOwn(out, name, {
      turns: num(c.turns),
      cost: num(c.cost),
      savingsUSD: num(c.savingsUSD),
      editTurns: num(c.editTurns),
      oneShotTurns: num(c.oneShotTurns),
    })
  }
  return out
}

const OPTIONAL_SLICE_NUMERICS = ['sessions', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'editTurns', 'oneShotTurns'] as const

/// Same junk-tolerance as sanitizeProjects, one level up: a foreign cache can
/// hold anything under a provider slice, and structuredClone in the merge
/// would faithfully preserve that junk into the next cache generation. Numeric
/// fields and nested maps are sanitized before the slice enters the cache.
function sanitizeProviders(raw: unknown): DailyEntry['providers'] {
  if (!isRecord(raw)) return {}
  const out: DailyEntry['providers'] = {}
  for (const [name, s] of Object.entries(raw)) {
    if (name in Object.prototype || !isRecord(s)) continue
    const slice = s
    const clean: ProviderDaySlice = { calls: num(slice.calls), cost: num(slice.cost), savingsUSD: num(slice.savingsUSD) }
    for (const key of OPTIONAL_SLICE_NUMERICS) {
      if (slice[key] !== undefined) clean[key] = num(slice[key])
    }
    if (isRecord(slice.models)) clean.models = sanitizeModels(slice.models)
    if (isRecord(slice.categories)) clean.categories = sanitizeCategories(slice.categories)
    const projects = sanitizeProjects(slice.projects).projects
    if (projects) clean.projects = projects
    setOwn(out, name, clean)
  }
  return out
}

/// Foreign or hand-edited caches can hold anything under `projects`; keep only
/// a plain record of finite numeric stats (arrays and null entries dropped) so
/// later carry merges can't crash on junk.
function sanitizeProjects(raw: unknown): { projects?: DailyEntry['projects'] } {
  if (!isRecord(raw)) return {}
  const out: NonNullable<DailyEntry['projects']> = {}
  for (const [name, p] of Object.entries(raw)) {
    // A project key is a directory basename, so it can legitimately be a
    // prototype-member name ("constructor", "valueOf", ...). `setOwn` writes it
    // as an own property via defineProperty, so keeping it is pollution-safe —
    // and dropping it would silently subtract that project's cost from a
    // --project/--exclude total (the day's split would no longer sum to its own
    // cost, which the filtered headline relies on).
    if (!isRecord(p)) continue
    setOwn(out, name, {
      cost: num(p.cost),
      calls: num(p.calls),
      savingsUSD: num(p.savingsUSD),
      sessions: num(p.sessions),
      ...(typeof p.path === 'string' && p.path.length > 0 ? { path: p.path } : {}),
      ...(typeof p.originKey === 'string' && p.originKey.length > 0 ? { originKey: p.originKey } : {}),
    })
  }
  return Object.keys(out).length > 0 ? { projects: out } : {}
}

const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/

/// The row that owns a provider slice's calls and cost no model row explains.
/// Pre-v14 slices carry only calls/cost/savings, so their money exists in the
/// day total with nothing to attribute it to and every model table silently
/// totals less than the headline it sits under.
export const CARRIED_MODEL_NAME = 'Unknown (carried)'

const REMAINDER_KEYS = ['calls', 'cost', 'savingsUSD', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const
const TOKEN_KEYS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const

/// Money is compared at the cent every surface reports it in. Summing a day's
/// model rows in a different order than its total was accumulated leaves a
/// 1e-13 residue on most days; without this, every one of them would grow a
/// carried row holding a fraction of a cent and no calls.
const CENT = 0.005

/// Credit whatever `totals` holds that its own model rows cannot explain to
/// CARRIED_MODEL_NAME. Idempotent: the row it writes is part of the next sum,
/// so a second pass sees a zero remainder. Only ever adds: money with no calls
/// against it (a slice that recorded cost but never a request) still gets a row.
function creditCarriedRemainder(
  totals: { calls: number; cost: number; savingsUSD?: number; inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number },
  models: Record<string, ModelDayStats>,
): void {
  const rows = Object.values(models)
  const rest = emptyModelStats()
  for (const key of REMAINDER_KEYS) {
    rest[key] = Math.max(0, num(totals[key]) - rows.reduce((sum, m) => sum + m[key], 0))
  }
  // Token remainders (whole tokens) are part of REMAINDER_KEYS too: a day whose
  // cost and calls reconcile but whose token totals fall short must still credit
  // the missing tokens to the carried row, or the model rows sum to fewer tokens
  // than the day headline.
  const tokenRemainder = rest.inputTokens + rest.outputTokens + rest.cacheReadTokens + rest.cacheWriteTokens
  if (rest.calls <= 0 && rest.cost < CENT && rest.savingsUSD < CENT && tokenRemainder < 1) return
  const acc = Object.hasOwn(models, CARRIED_MODEL_NAME) ? models[CARRIED_MODEL_NAME]! : emptyModelStats()
  for (const key of REMAINDER_KEYS) acc[key] += rest[key]
  setOwn(models, CARRIED_MODEL_NAME, acc)
}

/// A token-only slice used to read as a placeholder, so every merge over it
/// added its tokens to the day again while the slice itself stayed whole. A day
/// whose slices all carry token figures never holds more than their sum; one
/// holding a pre-v14 slice without them keeps its own totals.
function healTokenTotals(day: DailyEntry): void {
  const slices = Object.values(day.providers)
  if (slices.length === 0 || slices.some(s => TOKEN_KEYS.every(k => s[k] === undefined))) return
  // A day whose calls or cost also disagree with its slices has a different
  // problem, and capping its tokens alone would hide it.
  if (slices.reduce((sum, s) => sum + s.calls, 0) !== day.calls || Math.abs(slices.reduce((sum, s) => sum + s.cost, 0) - day.cost) >= CENT) return
  const sums = TOKEN_KEYS.map(k => slices.reduce((sum, s) => sum + (s[k] ?? 0), 0))
  if (TOKEN_KEYS.every((k, i) => day[k] <= sums[i]!)) return
  TOKEN_KEYS.forEach((k, i) => { day[k] = Math.min(day[k], sums[i]!) })
  const rows: Record<string, ModelDayStats> = {}
  for (const s of slices) {
    for (const [name, m] of Object.entries(s.models ?? {})) {
      const acc = Object.hasOwn(rows, name) ? rows[name]! : emptyModelStats()
      for (const k of TOKEN_KEYS) acc[k] += m[k]
      setOwn(rows, name, acc)
    }
  }
  for (const [name, r] of Object.entries(rows)) {
    if (Object.hasOwn(day.models, name)) for (const k of TOKEN_KEYS) day.models[name]![k] = Math.min(day.models[name]![k], r[k])
  }
}

function migrateDays(days: Record<string, unknown>[]): DailyEntry[] {
  return days
    .filter(d => d && typeof d === 'object' && typeof d.date === 'string' && DATE_KEY_RE.test(d.date))
    .map((d): DailyEntry => ({
      date: d.date as string,
      cost: num(d.cost),
      savingsUSD: num(d.savingsUSD),
      calls: num(d.calls),
      sessions: num(d.sessions),
      inputTokens: num(d.inputTokens),
      outputTokens: num(d.outputTokens),
      cacheReadTokens: num(d.cacheReadTokens),
      cacheWriteTokens: num(d.cacheWriteTokens),
      editTurns: num(d.editTurns),
      oneShotTurns: num(d.oneShotTurns),
      models: sanitizeModels(d.models),
      categories: sanitizeCategories(d.categories),
      providers: sanitizeProviders(d.providers),
      ...(sanitizeProjects(d.projects)),
      ...(d.carried === true ? { carried: true as const } : {}),
    }))
    .filter(day => {
      let retired = false
      for (const provider of RETIRED_PROVIDER_NAMES) {
        if (!Object.hasOwn(day.providers, provider)) continue
        subtractSliceFromDay(day, provider, day.providers[provider]!)
        retired = true
      }
      return !retired || hasPositiveDayContent(day)
    })
    // Day and slices are summed independently: a day can hold the full model
    // split while one of its slices was written before slices carried one (or
    // the reverse), and a provider-scoped view reads the slice's map alone.
    .map(day => {
      healTokenTotals(day)
      for (const slice of Object.values(day.providers)) creditCarriedRemainder(slice, slice.models ??= {})
      creditCarriedRemainder(day, day.models)
      return day
    })
}

/// The providers a cache at `fromVersion` still owes a re-derivation, carrying
/// an unspent entitlement out of the parsed file so a same-version reload does
/// not drop it.
function pendingRederiveFor(fromVersion: number, parsed: unknown): string[] | undefined {
  const raw = (parsed as { pendingRederive?: unknown } | null)?.pendingRederive
  const pending = new Set(
    Array.isArray(raw) ? raw.filter((p): p is string => typeof p === 'string') : [],
  )
  if (fromVersion < DAILY_CACHE_VERSION) {
    for (const provider of providersPendingRederiveFrom(fromVersion)) pending.add(provider)
  }
  return pending.size > 0 ? [...pending] : undefined
}

/// Days dated today or later are not served: today is counted live. They are
/// set aside, not dropped. A clock that is behind for one run makes saved days
/// look like that, and for many of them the logs are gone; once their date has
/// passed they are served again, and derived again where the logs still exist.
/// The watermark never stays past yesterday either: after one run with the
/// clock ahead no new day would be saved until that date. That run also took
/// its own day for a whole one. Unless that is today, it can be the newest one
/// saved, so that is derived again.
function setAsideAhead(cache: DailyCache, now: Date): DailyCache {
  const today = toDateString(now), yesterday = toDateString(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1))
  const days = cache.days.filter(d => d.date < today), ahead = cache.days.filter(d => d.date >= today)
  const lastComputedDate = cache.lastComputedDate !== null && cache.lastComputedDate > yesterday ? days.at(ahead.length > 0 ? -1 : -2)?.date ?? null : cache.lastComputedDate
  return { ...cache, lastComputedDate, days, ...(ahead.length > 0 ? { ahead } : {}) }
}

function migratedFrom(parsed: { version: number; lastComputedDate: string | null; savingsConfigHash?: string; tzKey?: string; days: Record<string, unknown>[]; complete?: boolean; watermarkTrusted?: boolean }): DailyCache {
  const pendingRederive = pendingRederiveFor(parsed.version, parsed)
  return {
    ...(pendingRederive ? { pendingRederive } : {}),
    version: DAILY_CACHE_VERSION,
    savingsConfigHash: parsed.savingsConfigHash ?? '',
    tzKey: parsed.tzKey,
    lastComputedDate: typeof parsed.lastComputedDate === 'string' && DATE_KEY_RE.test(parsed.lastComputedDate)
      ? parsed.lastComputedDate
      : null,
    days: migrateDays(parsed.days),
    // Only a cache explicitly marked complete stays trusted; one written before
    // the marker existed reads false and is re-backfilled once.
    complete: parsed.complete === true,
    // Absent on a pre-fix cache: the watermark is distrusted once (healing
    // pull-back), then re-stamped by the finalize that follows.
    watermarkTrusted: parsed.watermarkTrusted === true,
  }
}

export async function loadDailyCache(): Promise<DailyCache> {
  return (await openDailyCache(new Date(), false)).cache
}

/// `mayReplace` is false when the file is there but cannot be read right now.
/// It may hold days that exist nowhere else, so what is worked out without it
/// must not take its place.
async function openDailyCache(now: Date, isForSaving: boolean, retried = false): Promise<{ cache: DailyCache; mayReplace: boolean }> {
  const path = getCachePath()
  let text: string | undefined
  try {
    text = await readWhole(path)
  } catch (err) {
    const { code, message } = err as NodeJS.ErrnoException
    // No right to read it, as after a run with sudo, does not pass by itself.
    // Under another name it is kept, and the next version that may read it
    // takes its days in.
    const isMoved = isForSaving && code === 'EACCES' && await rename(path, `${path}.${now.getTime()}.unreadable`).then(() => true, () => false)
    process.stderr.write(`codeburn: cannot read the saved days (${message}); older days may be missing${isMoved ? `. The file is kept next to it as ${DAILY_CACHE_FILENAME}.${now.getTime()}.unreadable` : ' this time'}\n`)
    if (!isMoved) return { cache: await adoptOlderDailyCaches(now, false) ?? emptyCache(), mayReplace: false }
  }
  if (text !== undefined) {
    try {
      const parsed: unknown = JSON.parse(text)
      if (isMigratableCache(parsed)) {
        const migrated = setAsideAhead(migratedFrom(parsed), now)
        if (parsed.version < DAILY_CACHE_VERSION) await saveDailyCache(migrated).catch(() => {})
        return { cache: migrated, mayReplace: true }
      }
    } catch {
      // fall through to adoption — a corrupt current file must not cost history
      // that older cache files still hold.
    }
  }
  const adopted = await adoptOlderDailyCaches(now, text === undefined && !retried)
  return adopted ? { cache: adopted, mayReplace: true } : openDailyCache(now, isForSaving, true)
}

type AdoptableCache = { version: number; lastComputedDate?: string | null; savingsConfigHash?: string; tzKey?: string; days: Record<string, unknown>[]; complete?: boolean }

function isAdoptableCache(parsed: unknown): parsed is AdoptableCache {
  if (!parsed || typeof parsed !== 'object') return false
  const c = parsed as Partial<DailyCache>
  return typeof c.version === 'number' && Array.isArray(c.days)
}

/// Versioned file absent (or unreadable): adopt days from EVERY other
/// daily-cache file in the cache dir — the legacy unversioned file, older
/// versioned files, and manual .bak copies. Files are read, never written or
/// deleted (old binaries still own theirs). A candidate at exactly our version
/// (the legacy file written by a same-version binary) is fully trusted and
/// becomes the base; every other candidate contributes per-(day, provider)
/// slices it alone still has, marked `carried`. This is what makes a schema
/// bump lossless: the new version starts from the union of everything every
/// previous version ever recorded, then re-derives what sources still support.
/// Null when another process created the current file meanwhile.
async function adoptOlderDailyCaches(now: Date, saveIfAbsent: boolean): Promise<DailyCache | null> {
  const dir = getCodeburnCacheDir()
  let names: string[] = []
  try {
    names = await readdir(dir)
  } catch {
    return emptyCache()
  }
  let candidates: { parsed: AdoptableCache; mtimeMs: number }[] = []
  for (const name of names) {
    if (!name.startsWith('daily-cache') || !name.includes('.json')) continue
    if (name === DAILY_CACHE_FILENAME) continue
    // .tmp files are included deliberately: a crash between the atomic write
    // completing and the rename landing leaves the NEWEST state only in the
    // .tmp. A truncated half-write fails JSON.parse below and is skipped.
    const path = join(dir, name)
    try {
      const parsed: unknown = JSON.parse(await readWhole(path) ?? '')
      if (!isAdoptableCache(parsed)) continue
      candidates.push({ parsed, mtimeMs: (await stat(path)).mtimeMs })
    } catch {
      continue
    }
  }
  if (candidates.length === 0) return emptyCache()
  // Priority: files finalized by a complete parse first (an interrupted
  // backfill can hold under-read days), then newer schema, then most recently
  // written. Higher priority wins per (day, provider); lower priority only
  // fills what is missing. Not "more calls wins": older generations hold both
  // days a later re-derive truncated and calls a later dedup removed, and a
  // call count cannot tell the two apart.
  candidates.sort((a, b) => Number(b.parsed.complete === true) - Number(a.parsed.complete === true) || (b.parsed.version - a.parsed.version) || (b.mtimeMs - a.mtimeMs))
  // A date is a local-midnight bucket, so two files written under different
  // timezones hold different hours under the same date and any per-slice union
  // of them counts the hours between the two midnights twice. Adopt one
  // timezone only, the top file's, and tag the result with it so hydration
  // re-buckets it if the machine's differs. Preferring the machine's dropped
  // the richest file whenever an older one matched. Files from before tzKey
  // existed cannot be told apart and stay in.
  const adoptTz = candidates.find(c => c.parsed.tzKey !== undefined)?.parsed.tzKey ?? currentTzKey()
  candidates = candidates.filter(c => c.parsed.tzKey === undefined || c.parsed.tzKey === adoptTz)

  let base: DailyCache
  let rest = candidates
  if (candidates[0]!.parsed.version === DAILY_CACHE_VERSION && isMigratableCache(candidates[0]!.parsed)) {
    base = migratedFrom(candidates[0]!.parsed as Parameters<typeof migratedFrom>[0])
    rest = candidates.slice(1)
  } else {
    base = emptyCache(candidates[0]!.parsed.savingsConfigHash)
  }
  let days = base.days
  const newest = candidates[0]!.parsed, newestDays = migrateDays(newest.days)
  const known = new Map(newestDays.map(d => [d.date, d.providers])), owedByNewest = pendingRederiveFor(newest.version, newest) ?? []
  const pending = new Set(base.pendingRederive ?? [])
  for (const { parsed } of rest) {
    const owed = pendingRederiveFor(parsed.version, parsed) ?? []
    let older = await withoutImportReplacedSlices(migrateDays(parsed.days))
    if (newest.complete === true && parsed !== newest && (parsed.lastComputedDate ?? '') <= (newest.lastComputedDate ?? '')) {
      // What the newest file lacks of a provider it has re-derived already, it
      // dropped then. An older file does not bring that back.
      const spent = owed.filter(provider => !owedByNewest.includes(provider)), earliest = earliestDays(newestDays, spent)
      older = withoutSlices(older, (provider, { date }) => spent.includes(provider)
        && (date >= (earliest.get(provider) ?? '9999') || movedToCursor(provider, known.get(date))))
    } else for (const provider of owed) pending.add(provider)
    days = mergeDayEntries(days, older, true)
  }
  const yesterdayStr = toDateString(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1))
  // loadDailyCache has standalone readers, so the adopted result must already
  // satisfy the cache's own invariants: no today/future entries (they would be
  // served frozen instead of recomputed live) and nothing past retention.
  const adopted = setAsideAhead({
    ...base,
    tzKey: adoptTz,
    days: stampOrigins(applyRetention(days, yesterdayStr)),
    // Anything adopted out of an OLDER file was derived under an older
    // accounting, so the providers whose call counts changed meaning get their
    // one guarded-shrink-exempt re-derivation (see
    // PENDING_REDERIVE_PROVIDER_VERSIONS). Every finished file already spent
    // the ones before its own version.
    pendingRederive: pending.size > 0 ? [...pending] : undefined,
    // An untrusted base means nothing here was derived under the current
    // accounting: leave complete unset so the next hydration re-derives every
    // day whose sources survive (the merge keeps the rest).
    complete: rest.length === candidates.length ? false : base.complete,
    watermarkTrusted: rest.length === candidates.length ? false : base.watermarkTrusted,
  }, now)
  // Another process may have adopted, or already re-derived and saved, since
  // this one looked; writing this adoption over it would bring back the old
  // days and the providers still owed a re-derive. So it is saved only where
  // no file exists and a hard link can claim the name. Otherwise (a broken
  // file in the way, or a folder without hard links) it is served from
  // memory, and the next full report's save replaces the file.
  if (!saveIfAbsent) return adopted
  const isOurs = await saveDailyCache(adopted, true).catch(() => true)
  return isOurs ? adopted : null
}

/// Adopted days written before v70 learn the repository of each checkout that
/// still exists, so the record outlives the folder. Days whose folder is gone
/// keep their path alone.
function stampOrigins(days: DailyEntry[]): DailyEntry[] {
  for (const day of days) {
    for (const holder of [day, ...Object.values(day.providers)]) {
      for (const p of Object.values(holder.projects ?? {})) {
        if (p.originKey || !p.path) continue
        const originKey = projectOriginKey(p.path)
        if (originKey) p.originKey = originKey
      }
    }
  }
  return days
}

export async function saveDailyCache({ ahead = [], ...cache }: DailyCache, createOnly = false): Promise<boolean> {
  const dir = getCodeburnCacheDir()
  if (!existsSync(dir)) await mkdir(dir, { recursive: true })
  try {
    await writeWhole(getCachePath(), JSON.stringify({ ...cache, days: [...cache.days, ...ahead] }), createOnly ? link : undefined)
  } catch (err) {
    if (createOnly && (err as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw err
  }
  // Off the hot path and at most once a day: the save is already done.
  await sweepSupersededCacheFiles()
  return true
}

export function addNewDays(cache: DailyCache, incoming: DailyEntry[], newestDate: string): DailyCache {
  const byDate = new Map(cache.days.map(d => [d.date, d]))
  for (const day of incoming) {
    byDate.set(day.date, day)
  }
  const merged = Array.from(byDate.values()).sort((a, b) => a.date.localeCompare(b.date))
  const nextLast = cache.lastComputedDate && cache.lastComputedDate > newestDate
    ? cache.lastComputedDate
    : newestDate
  return {
    version: DAILY_CACHE_VERSION,
    savingsConfigHash: cache.savingsConfigHash,
    tzKey: cache.tzKey,
    lastComputedDate: nextLast,
    days: applyRetention(merged, newestDate),
    complete: cache.complete,
    watermarkTrusted: cache.watermarkTrusted,
  }
}

/// Prune entries older than the retention window so the cache file does not
/// grow unbounded over years of daily use. The cutoff counts back from the
/// newest saved day where that is older than newestDate, so a clock far ahead
/// can't evict everything. Skip the prune entirely if newestDate is malformed:
/// an invalid Date would produce a NaN cutoff and `d.date >= "Invalid Date"`
/// would silently drop every entry.
function applyRetention(days: DailyEntry[], newestDate: string): DailyEntry[] {
  const newestSaved = days.reduce((newest, d) => (d.date > newest ? d.date : newest), '')
  const cutoffDate = new Date(`${newestSaved && newestSaved < newestDate ? newestSaved : newestDate}T00:00:00Z`)
  if (isNaN(cutoffDate.getTime())) return days
  cutoffDate.setUTCDate(cutoffDate.getUTCDate() - DAILY_CACHE_RETENTION_DAYS)
  const cutoff = toDateString(cutoffDate)
  return days.filter(d => d.date >= cutoff)
}

/// Tokens count: a slice with usage but no call or cost (a Hermes session
/// total) is already in the day's totals, so merging over it as a placeholder
/// counts it twice.
function hasSliceData(slice: ProviderDaySlice): boolean {
  return slice.cost > 0 || slice.calls > 0 || (slice.savingsUSD ?? 0) > 0 || TOKEN_KEYS.some(k => (slice[k] ?? 0) > 0)
}

/// A day from a pre-v5-era cache: day-level totals exist but the providers map
/// is empty, so nothing can be attributed per provider. Such a day merges
/// all-or-nothing — filling slices into it would double-count whatever share
/// of its totals the incoming provider already contributed.
function isOpaqueDay(day: DailyEntry): boolean {
  return (day.cost > 0 || day.calls > 0) && Object.keys(day.providers).length === 0
}

function emptyModelStats(): ModelDayStats {
  return { calls: 0, cost: 0, savingsUSD: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
}

/// Fold one provider's day slice into a day: the providers map, the day-level
/// totals, and (when the slice carries them — v14+ slices do) the model and
/// category breakdowns. Skinny slices from pre-v14 caches restore only
/// cost/calls/savings; the day's other totals simply don't grow. A zero-data
/// placeholder already present for the provider (a session that started this
/// day but whose turns all landed on another) only contributes its session
/// count, deduplicated by max — the same real session may be counted on both
/// sides.
/// `residual` marks a slice that came out of the tz subtraction (issue #770):
/// the subtraction already removed the placeholder's sessions (the ones the
/// fresh parse explained), so the residual sessions are all distinct from the
/// placeholder's and must ADD to it, not max-dedup against it. Max would clamp
/// max(placeholder, residual) and permanently drop the source-gone sessions the
/// residual still carries.
function addSliceIntoDay(day: DailyEntry, provider: string, slice: ProviderDaySlice, residual = false): void {
  // Reads keyed by names from foreign caches use hasOwn throughout: a plain
  // lookup of "__proto__" returns the prototype object, and accumulating into
  // it pollutes every object in the process.
  const placeholder = Object.hasOwn(day.providers, provider) ? day.providers[provider] : undefined
  const placeholderSessions = placeholder?.sessions ?? 0
  // A residual over a fresh slice that carries data is content no surviving
  // source explains, so it adds to that slice instead of replacing it.
  const summed = residual && placeholder !== undefined && hasSliceData(placeholder)
  const merged = summed ? addSliceInto(structuredClone(placeholder), slice) : structuredClone(slice)
  if (residual && !summed) {
    // The subtraction removed the placeholder's sessions from this residual, so
    // every remaining session is distinct from the placeholder's - add, don't
    // max (max would clamp 1 + 1 to 1 and lose the source-gone session).
    merged.sessions = placeholderSessions + (merged.sessions ?? 0)
  } else if (placeholderSessions > (merged.sessions ?? 0)) {
    merged.sessions = placeholderSessions
  }
  setOwn(day.providers, provider, merged)
  day.cost += slice.cost
  day.calls += slice.calls
  day.savingsUSD += slice.savingsUSD ?? 0
  day.sessions += residual ? (slice.sessions ?? 0) : Math.max(0, (slice.sessions ?? 0) - placeholderSessions)
  day.inputTokens += slice.inputTokens ?? 0
  day.outputTokens += slice.outputTokens ?? 0
  day.cacheReadTokens += slice.cacheReadTokens ?? 0
  day.cacheWriteTokens += slice.cacheWriteTokens ?? 0
  day.editTurns += slice.editTurns ?? 0
  day.oneShotTurns += slice.oneShotTurns ?? 0
  for (const [name, m] of Object.entries(slice.models ?? {})) {
    const acc = Object.hasOwn(day.models, name) ? day.models[name]! : emptyModelStats()
    acc.calls += m.calls
    acc.cost += m.cost
    acc.savingsUSD += m.savingsUSD ?? 0
    acc.inputTokens += m.inputTokens
    acc.outputTokens += m.outputTokens
    acc.cacheReadTokens += m.cacheReadTokens
    acc.cacheWriteTokens += m.cacheWriteTokens
    setOwn(day.models, name, acc)
  }
  for (const [cat, c] of Object.entries(slice.categories ?? {})) {
    const acc = Object.hasOwn(day.categories, cat) ? day.categories[cat]! : { turns: 0, cost: 0, savingsUSD: 0, editTurns: 0, oneShotTurns: 0 }
    acc.turns += c.turns
    acc.cost += c.cost
    acc.savingsUSD += c.savingsUSD ?? 0
    acc.editTurns += c.editTurns
    acc.oneShotTurns += c.oneShotTurns
    setOwn(day.categories, cat, acc)
  }
  const placeholderProjects = placeholder?.projects ?? {}
  for (const [name, p] of Object.entries(slice.projects ?? {})) {
    if (!p || typeof p !== 'object' || Array.isArray(p)) continue
    const dayProjects = (day.projects ??= {})
    const acc = Object.hasOwn(dayProjects, name) ? dayProjects[name]! : { cost: 0, calls: 0, savingsUSD: 0, sessions: 0 }
    acc.cost += num(p.cost)
    acc.calls += num(p.calls)
    acc.savingsUSD += num(p.savingsUSD)
    if (!acc.path && typeof p.path === 'string') acc.path = p.path
    if (!acc.originKey && typeof p.originKey === 'string') acc.originKey = p.originKey
    // Same session dedup as the slice-level sessions above: a placeholder's
    // project sessions were already counted into the day when the fresh day
    // was built, so only the excess is added.
    const placeholderProjectSessions = Object.hasOwn(placeholderProjects, name) ? num(placeholderProjects[name]?.sessions) : 0
    acc.sessions += residual ? num(p.sessions) : Math.max(0, num(p.sessions) - placeholderProjectSessions)
    setOwn(dayProjects, name, acc)
  }
  if (summed) return
  // Placeholder-only projects (session counted fresh, calls landed elsewhere)
  // survive on the merged slice rather than being dropped by the clone above.
  const mergedProjects = merged.projects
  if (mergedProjects) {
    for (const [name, p] of Object.entries(placeholderProjects)) {
      if (!p || typeof p !== 'object') continue
      if (Object.hasOwn(mergedProjects, name)) {
        if (residual) {
          mergedProjects[name]!.sessions = num(mergedProjects[name]!.sessions) + num(p.sessions)
        } else if (num(p.sessions) > num(mergedProjects[name]!.sessions)) {
          mergedProjects[name]!.sessions = num(p.sessions)
        }
      } else {
        setOwn(mergedProjects, name, { cost: 0, calls: 0, savingsUSD: 0, sessions: num(p.sessions) })
      }
    }
  } else if (placeholder?.projects) {
    merged.projects = structuredClone(placeholder.projects)
  }
}

export function addSliceInto(target: ProviderDaySlice, add: ProviderDaySlice): ProviderDaySlice {
  for (const key of ['calls', 'cost', 'savingsUSD', 'sessions', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'editTurns', 'oneShotTurns'] as const) {
    target[key] = (target[key] ?? 0) + (add[key] ?? 0)
  }
  for (const [name, m] of Object.entries(add.models ?? {})) {
    const models = (target.models ??= {})
    const acc = Object.hasOwn(models, name) ? models[name]! : emptyModelStats()
    for (const key of REMAINDER_KEYS) acc[key] += m[key] ?? 0
    setOwn(models, name, acc)
  }
  for (const [cat, c] of Object.entries(add.categories ?? {})) {
    const categories = (target.categories ??= {})
    const acc = Object.hasOwn(categories, cat) ? categories[cat]! : { turns: 0, cost: 0, savingsUSD: 0, editTurns: 0, oneShotTurns: 0 }
    for (const key of ['turns', 'cost', 'savingsUSD', 'editTurns', 'oneShotTurns'] as const) acc[key] += c[key] ?? 0
    setOwn(categories, cat, acc)
  }
  for (const [name, p] of Object.entries(add.projects ?? {})) {
    const projects = (target.projects ??= {})
    const acc = Object.hasOwn(projects, name) ? projects[name]! : { cost: 0, calls: 0, savingsUSD: 0, sessions: 0 }
    for (const key of ['cost', 'calls', 'savingsUSD', 'sessions'] as const) acc[key] += num(p[key])
    if (!acc.path && p.path) acc.path = p.path
    if (!acc.originKey && p.originKey) acc.originKey = p.originKey
    setOwn(projects, name, acc)
  }
  return target
}

/// Assign via defineProperty so filesystem-derived keys like "__proto__" become
/// ordinary own properties instead of mutating the prototype link.
function setOwn<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true })
}

// --- tz-aware carry subtraction (issue #770) ---------------------------------
//
// After a timezone change the full re-derive re-aggregates the same session
// parse under the CURRENT tz and merges it over the cached (old-tz) days.
// mergeDayEntries carries a baseline slice only when the fresh day has no data
// slice for that (date, provider), so a turn that re-bucketed across local
// midnight leaves its old day sliceless, gets carried there, AND counts again on
// its new day. The fix subtracts from each carried baseline slice the content
// the fresh parse still attributes to that (date, provider) under the OLD
// bucketing (`freshUnderOldTz`): exactly the re-bucketed turns, nothing else.
// A sources-gone slice has no such content and survives untouched; a slice fully
// explained away is dropped.

/// Reduce `base` by `sub` at the slice level, clamping every field at 0 and
/// dropping nested entries that reduce to nothing. Returns null when no positive
/// data remains; the merge then drops the slice instead of carrying an empty
/// one. `sub` is always a subset of `base` in practice (same parse, old bucketing
/// vs cached baseline), so the clamp only guards rounding and cache/baseline skew.
function subtractSlice(base: ProviderDaySlice, sub: ProviderDaySlice): ProviderDaySlice | null {
  const calls = Math.max(0, base.calls - (sub.calls ?? 0))
  const cost = Math.max(0, base.cost - (sub.cost ?? 0))
  const savingsUSD = Math.max(0, (base.savingsUSD ?? 0) - (sub.savingsUSD ?? 0))
  const sessions = Math.max(0, (base.sessions ?? 0) - (sub.sessions ?? 0))
  const inputTokens = Math.max(0, (base.inputTokens ?? 0) - (sub.inputTokens ?? 0))
  const outputTokens = Math.max(0, (base.outputTokens ?? 0) - (sub.outputTokens ?? 0))
  const cacheReadTokens = Math.max(0, (base.cacheReadTokens ?? 0) - (sub.cacheReadTokens ?? 0))
  const cacheWriteTokens = Math.max(0, (base.cacheWriteTokens ?? 0) - (sub.cacheWriteTokens ?? 0))
  const editTurns = Math.max(0, (base.editTurns ?? 0) - (sub.editTurns ?? 0))
  const oneShotTurns = Math.max(0, (base.oneShotTurns ?? 0) - (sub.oneShotTurns ?? 0))
  const totals = { calls, cost, savingsUSD, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, editTurns, oneShotTurns }
  const models = capToTotals(subtractModels(base.models, sub.models), totals, REMAINDER_KEYS)
  const categories = capToTotals(subtractCategories(base.categories, sub.categories), totals, ['cost', 'savingsUSD', 'editTurns', 'oneShotTurns'])
  const projects = capToTotals(subtractProjects(base.projects, sub.projects), totals, ['cost', 'calls', 'savingsUSD'])
  const out: ProviderDaySlice = {
    calls, cost, savingsUSD,
    ...(sessions > 0 ? { sessions } : {}),
    ...(inputTokens > 0 ? { inputTokens } : {}),
    ...(outputTokens > 0 ? { outputTokens } : {}),
    ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
    ...(editTurns > 0 ? { editTurns } : {}),
    ...(oneShotTurns > 0 ? { oneShotTurns } : {}),
    ...(models ? { models } : {}),
    ...(categories ? { categories } : {}),
    ...(projects ? { projects } : {}),
  }
  // Tokens alone do not keep a remainder: it can be drift between two scans or
  // usage whose source is gone, and nothing here tells which.
  return calls > 0 || cost > 0 || savingsUSD > 0 || sessions > 0 ? out : null
}

/// Entries are subtracted key by key, so content the fresh parse files under a
/// key the base lacks (a pre-v67 label-only project, a project now split per
/// worktree, a renamed model) leaves the base's entry whole and the breakdown
/// outgrows the residual. Scale each field back to the residual's own total,
/// keeping whole counts whole; the old keys are the only identity that content has.
function capToTotals<T extends object>(entries: Record<string, T> | undefined, totals: Record<string, number>, keys: readonly string[]): Record<string, T> | undefined {
  if (!entries) return undefined
  // Untouched entries are still the base's own objects.
  const rows = Object.entries(entries).map(([name, r]) => {
    const copy = { ...r }
    setOwn(entries, name, copy)
    return copy as unknown as Record<string, number>
  })
  for (const key of keys) {
    const total = totals[key] ?? 0
    const sum = rows.reduce((s, r) => s + num(r[key]), 0)
    if (sum <= total) continue
    for (const r of rows) r[key] = num(r[key]) * total / sum
    if (key === 'cost' || key === 'savingsUSD') continue
    let left = total
    for (const r of rows) left -= (r[key] = Math.floor(r[key]!))
    rows.reduce((a, b) => (b[key]! > a[key]! ? b : a))[key]! += left
  }
  for (const [name, r] of Object.entries(entries)) {
    if (Object.values(r).every(v => typeof v !== 'number' || v === 0)) delete entries[name]
  }
  return Object.keys(entries).length > 0 ? entries : undefined
}

function subtractModelStats(base: ModelDayStats, sub: ModelDayStats): ModelDayStats | null {
  const calls = Math.max(0, base.calls - (sub.calls ?? 0))
  const cost = Math.max(0, base.cost - (sub.cost ?? 0))
  const savingsUSD = Math.max(0, (base.savingsUSD ?? 0) - (sub.savingsUSD ?? 0))
  const inputTokens = Math.max(0, base.inputTokens - (sub.inputTokens ?? 0))
  const outputTokens = Math.max(0, base.outputTokens - (sub.outputTokens ?? 0))
  const cacheReadTokens = Math.max(0, base.cacheReadTokens - (sub.cacheReadTokens ?? 0))
  const cacheWriteTokens = Math.max(0, base.cacheWriteTokens - (sub.cacheWriteTokens ?? 0))
  if (calls === 0 && cost === 0 && savingsUSD === 0 && inputTokens === 0 && outputTokens === 0 && cacheReadTokens === 0 && cacheWriteTokens === 0) return null
  return { calls, cost, savingsUSD, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens }
}

function subtractModels(base: DailyEntry['models'] | undefined, sub: DailyEntry['models'] | undefined): DailyEntry['models'] | undefined {
  if (!base) return undefined
  const out: DailyEntry['models'] = {}
  for (const [name, stats] of Object.entries(base)) {
    const s = sub && Object.hasOwn(sub, name) ? sub[name] : undefined
    const reduced = s ? subtractModelStats(stats, s) : stats
    if (reduced) setOwn(out, name, reduced)
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function subtractCategoryStats(base: CategoryDayStats, sub: CategoryDayStats): CategoryDayStats | null {
  const turns = Math.max(0, base.turns - (sub.turns ?? 0))
  const cost = Math.max(0, base.cost - (sub.cost ?? 0))
  const savingsUSD = Math.max(0, (base.savingsUSD ?? 0) - (sub.savingsUSD ?? 0))
  const editTurns = Math.max(0, base.editTurns - (sub.editTurns ?? 0))
  const oneShotTurns = Math.max(0, base.oneShotTurns - (sub.oneShotTurns ?? 0))
  if (turns === 0 && cost === 0 && savingsUSD === 0 && editTurns === 0 && oneShotTurns === 0) return null
  return { turns, cost, savingsUSD, editTurns, oneShotTurns }
}

function subtractCategories(base: DailyEntry['categories'] | undefined, sub: DailyEntry['categories'] | undefined): DailyEntry['categories'] | undefined {
  if (!base) return undefined
  const out: DailyEntry['categories'] = {}
  for (const [name, stats] of Object.entries(base)) {
    const s = sub && Object.hasOwn(sub, name) ? sub[name] : undefined
    const reduced = s ? subtractCategoryStats(stats, s) : stats
    if (reduced) setOwn(out, name, reduced)
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function subtractProjectStats(base: ProjectDayStats, sub: ProjectDayStats): ProjectDayStats | null {
  const cost = Math.max(0, base.cost - (sub.cost ?? 0))
  const calls = Math.max(0, base.calls - (sub.calls ?? 0))
  const savingsUSD = Math.max(0, (base.savingsUSD ?? 0) - (sub.savingsUSD ?? 0))
  const sessions = Math.max(0, (base.sessions ?? 0) - (sub.sessions ?? 0))
  if (cost === 0 && calls === 0 && savingsUSD === 0 && sessions === 0) return null
  return { cost, calls, savingsUSD, sessions, ...(base.path ? { path: base.path } : {}), ...(base.originKey ? { originKey: base.originKey } : {}) }
}

function subtractProjects(base: DailyEntry['projects'] | undefined, sub: DailyEntry['projects'] | undefined): DailyEntry['projects'] | undefined {
  if (!base) return undefined
  const out: DailyEntry['projects'] = {}
  for (const [name, stats] of Object.entries(base)) {
    const s = sub && Object.hasOwn(sub, name) ? sub[name] : undefined
    const reduced = s ? subtractProjectStats(stats, s) : stats
    if (reduced) setOwn(out, name, reduced)
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/// How much a nested stat entry actually lost: `base` before minus `reduced`
/// after, or null when nothing was lost. The raw `sub` is only a lower bound -
/// with tz skew it can exceed the slice, and subtracting it would eat OTHER
/// providers' share of the day-level breakdown.
function modelStatsDelta(base: ModelDayStats, reduced: ModelDayStats): ModelDayStats | null {
  const calls = base.calls - reduced.calls
  const cost = base.cost - reduced.cost
  const savingsUSD = (base.savingsUSD ?? 0) - (reduced.savingsUSD ?? 0)
  const inputTokens = base.inputTokens - reduced.inputTokens
  const outputTokens = base.outputTokens - reduced.outputTokens
  const cacheReadTokens = base.cacheReadTokens - reduced.cacheReadTokens
  const cacheWriteTokens = base.cacheWriteTokens - reduced.cacheWriteTokens
  if (calls === 0 && cost === 0 && savingsUSD === 0 && inputTokens === 0 && outputTokens === 0 && cacheReadTokens === 0 && cacheWriteTokens === 0) return null
  return { calls, cost, savingsUSD, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens }
}

function categoryStatsDelta(base: CategoryDayStats, reduced: CategoryDayStats): CategoryDayStats | null {
  const turns = base.turns - reduced.turns
  const cost = base.cost - reduced.cost
  const savingsUSD = (base.savingsUSD ?? 0) - (reduced.savingsUSD ?? 0)
  const editTurns = base.editTurns - reduced.editTurns
  const oneShotTurns = base.oneShotTurns - reduced.oneShotTurns
  if (turns === 0 && cost === 0 && savingsUSD === 0 && editTurns === 0 && oneShotTurns === 0) return null
  return { turns, cost, savingsUSD, editTurns, oneShotTurns }
}

function projectStatsDelta(base: ProjectDayStats, reduced: ProjectDayStats): ProjectDayStats | null {
  const cost = base.cost - reduced.cost
  const calls = base.calls - reduced.calls
  const savingsUSD = (base.savingsUSD ?? 0) - (reduced.savingsUSD ?? 0)
  const sessions = (base.sessions ?? 0) - (reduced.sessions ?? 0)
  if (cost === 0 && calls === 0 && savingsUSD === 0 && sessions === 0) return null
  return { cost, calls, savingsUSD, sessions }
}

/// Remove `sub`'s contribution from a carried baseline day (the baseline-only
/// date branch of the merge, where the whole day clones over). Reduces the
/// provider's slice, the day-level totals, and the day-level models/categories/
/// projects maps that `addSliceIntoDay` would have grown them by.
///
/// Every day-level subtraction uses the EFFECTIVE removal - what the provider
/// slice actually lost (current before minus reduced after) - not the raw `sub`.
/// With tz skew (`freshUnderOldTz` content larger than the baseline slice), the
/// raw sub exceeds the slice and subtracting it would over-remove the day's
/// totals and its nested maps, eating unrelated providers' carried history and
/// breaking the invariant that a day's totals sum to its slices. A provider
/// slice that was absent has an effective removal of zero: nothing is subtracted
/// from the day.
function subtractSliceFromDay(day: DailyEntry, provider: string, sub: ProviderDaySlice): void {
  const current = Object.hasOwn(day.providers, provider) ? day.providers[provider] : undefined
  if (!current) return
  const reduced = subtractSlice(current, sub)
  if (reduced) setOwn(day.providers, provider, reduced)
  else delete day.providers[provider]

  day.cost = Math.max(0, day.cost - (current.cost - (reduced?.cost ?? 0)))
  day.calls = Math.max(0, day.calls - (current.calls - (reduced?.calls ?? 0)))
  day.savingsUSD = Math.max(0, (day.savingsUSD ?? 0) - ((current.savingsUSD ?? 0) - (reduced?.savingsUSD ?? 0)))
  day.sessions = Math.max(0, day.sessions - ((current.sessions ?? 0) - (reduced?.sessions ?? 0)))
  day.inputTokens = Math.max(0, day.inputTokens - ((current.inputTokens ?? 0) - (reduced?.inputTokens ?? 0)))
  day.outputTokens = Math.max(0, day.outputTokens - ((current.outputTokens ?? 0) - (reduced?.outputTokens ?? 0)))
  day.cacheReadTokens = Math.max(0, day.cacheReadTokens - ((current.cacheReadTokens ?? 0) - (reduced?.cacheReadTokens ?? 0)))
  day.cacheWriteTokens = Math.max(0, day.cacheWriteTokens - ((current.cacheWriteTokens ?? 0) - (reduced?.cacheWriteTokens ?? 0)))
  day.editTurns = Math.max(0, day.editTurns - ((current.editTurns ?? 0) - (reduced?.editTurns ?? 0)))
  day.oneShotTurns = Math.max(0, day.oneShotTurns - ((current.oneShotTurns ?? 0) - (reduced?.oneShotTurns ?? 0)))

  for (const [name, m] of Object.entries(current.models ?? {})) {
    const rm = reduced?.models && Object.hasOwn(reduced.models, name) ? reduced.models[name] : undefined
    const removed = rm ? modelStatsDelta(m, rm) : m
    if (!removed) continue
    const acc = Object.hasOwn(day.models, name) ? day.models[name] : undefined
    if (!acc) continue
    const reducedM = subtractModelStats(acc, removed)
    if (reducedM) setOwn(day.models, name, reducedM)
    else delete day.models[name]
  }
  for (const [cat, c] of Object.entries(current.categories ?? {})) {
    const rc = reduced?.categories && Object.hasOwn(reduced.categories, cat) ? reduced.categories[cat] : undefined
    const removed = rc ? categoryStatsDelta(c, rc) : c
    if (!removed) continue
    const acc = Object.hasOwn(day.categories, cat) ? day.categories[cat] : undefined
    if (!acc) continue
    const reducedC = subtractCategoryStats(acc, removed)
    if (reducedC) setOwn(day.categories, cat, reducedC)
    else delete day.categories[cat]
  }
  if (!day.projects) return
  for (const [name, p] of Object.entries(current.projects ?? {})) {
    const rp = reduced?.projects && Object.hasOwn(reduced.projects, name) ? reduced.projects[name] : undefined
    const removed = rp ? projectStatsDelta(p, rp) : p
    if (!removed) continue
    const acc = Object.hasOwn(day.projects, name) ? day.projects[name] : undefined
    if (!acc) continue
    const reducedP = subtractProjectStats(acc, removed)
    if (reducedP) setOwn(day.projects, name, reducedP)
    else delete day.projects[name]
  }
}

/// A Cursor usage import stands in for the replaced providers on the days it
/// covers, and the parse drops their local calls there. A cached slice of one
/// of them on such a day is an old local estimate no parse produces again, so
/// merging it would stack it on the imported rows. Days before the backfill
/// window stay: the re-derive cannot rebuild their imported rows.
async function withoutImportReplacedSlices(days: DailyEntry[]): Promise<DailyEntry[]> {
  const coverage = await loadCursorImport().then(s => s && coverageFor(s), () => null)
  if (!coverage) return days
  const now = new Date()
  const backfillStart = toDateString(new Date(now.getFullYear(), now.getMonth(), now.getDate() - BACKFILL_DAYS))
  return withoutSlices(days, (provider, { date }) => coverage.providers.has(provider) && date >= backfillStart && coversLocalDay(coverage, date))
}

/// Did the tz subtraction leave any positive data on a carried baseline day?
/// Mirrors the merge's own carry criterion (`hasSliceData` or sessions) at the
/// day level, extended to the day's other scalar and nested content.
function hasPositiveDayContent(day: DailyEntry): boolean {
  if (day.cost > 0 || day.calls > 0 || (day.savingsUSD ?? 0) > 0 || day.sessions > 0) return true
  if (day.inputTokens > 0 || day.outputTokens > 0 || day.cacheReadTokens > 0 || day.cacheWriteTokens > 0) return true
  if (day.editTurns > 0 || day.oneShotTurns > 0) return true
  if (Object.keys(day.providers).length > 0) return true
  if (Object.keys(day.models).length > 0 || Object.keys(day.categories).length > 0) return true
  if (day.projects && Object.keys(day.projects).length > 0) return true
  return false
}

/// PARTIAL SURVIVAL (the v14 never-lose contract, extended past all-or-nothing).
/// v14 protected a (date, provider) slice only when the fresh derivation found
/// NOTHING there. But transcripts age out per FILE, not per day: Claude Code
/// deletes them after ~30 days, and turn-anchored bucketing means a handful of
/// turns from surviving later files still land on a mostly-aged-out day. The
/// fresh slice is then non-empty but truncated, and replacing the baseline with
/// it silently deletes the rest (measured on a real cache upgrading 17 -> 19:
/// 2026-07-16 fell from $1,685.17 / 12,530 calls to $385.44 / 560 calls).
///
/// So a fresh slice replaces a settled baseline slice only when it carries at
/// least as many CALLS — the same or more evidence. Fewer calls means the
/// source set demonstrably lost data, and the baseline is kept whole.
///
/// Why calls and not sessions: session counts shrink routinely on days whose
/// sources are entirely intact (a session's turns re-attribute to a neighbouring
/// day), measured at 1-5 sessions on recent days whose call counts were
/// identical across the re-derivation. A sessions test would freeze stale slices
/// on healthy days. Why not cost/tokens: those are re-priced accounting on the
/// same evidence — exactly what a legitimate re-derivation changes (#1015 Grok
/// keeps its per-day calls and raises cost, and is unaffected by this guard).
///
/// Why no source-set test instead: a day entry records no source files, counts
/// or fingerprints, and the session cache is keyed by file rather than by day,
/// so "were this day's sources all present?" cannot be answered from the cache.
/// The calls comparison is the available proxy.
///
/// TRADE-OFF: a future fix that legitimately REDUCES calls on a settled day
/// (deduplication) is blocked, and that day keeps the older, higher value until
/// its slice is re-derived under an equal-or-greater call count. That is the
/// "estimate high, never lose" direction v14 already chose over silent loss.
///
/// Recent days stay authoritative: within the settle window their session files
/// are still on disk, so a shrink there is a real change (the user deleted a
/// transcript), not aged-out sources. Seven days is far inside the ~30-day
/// retention floor of the shortest-lived source we know of, so any shrink older
/// than that is source loss with overwhelming likelihood.
const SETTLE_DAYS = 7

function settleCutoffDate(now: Date): string {
  return toDateString(new Date(now.getFullYear(), now.getMonth(), now.getDate() - SETTLE_DAYS))
}

function isPartialSurvival(date: string, baseline: ProviderDaySlice, fresh: ProviderDaySlice, settleCutoff: string): boolean {
  return date < settleCutoff && fresh.calls < baseline.calls
}

/// Whether a slice a pending re-derivation would shrink or drop may have lost a
/// source instead. A durable provider's deleted source is known for
/// DURABLE_SOURCE_DAYS; before that, less money is taken as a source that is
/// gone. A copy that was counted twice looks the same and stays counted.
function mayHaveLostSource(provider: string, date: string, baseline: ProviderDaySlice, fresh?: ProviderDaySlice): boolean {
  const now = new Date()
  return DURABLE_PROVIDER_NAMES.has(provider) && (!fresh || fresh.cost < baseline.cost)
    && date <= toDateString(new Date(now.getFullYear(), now.getMonth(), now.getDate() - DURABLE_SOURCE_DAYS))
}

/// The read path's rule: keep whichever derivation explains MORE calls, on
/// every date, with ties going to the baseline. Unlike the write path this is
/// not deciding what to freeze, so it has no reason to prefer a thinner slice
/// on a recent day — but it is also not the place a re-pricing lands, so an
/// equal-call slice leaves the durable value alone.
function baselineExplainsMore(baseline: ProviderDaySlice, fresh: ProviderDaySlice): boolean {
  return fresh.calls <= baseline.calls
}

/// Index `freshUnderOldTz` (the same parse re-aggregated under the cache's OLD
/// tzKey) by date then provider, so the merge can subtract exactly what the
/// fresh parse still explains under the old bucketing.
function buildTzSubtraction(days: DailyEntry[]): ReadonlyMap<string, ReadonlyMap<string, ProviderDaySlice>> {
  const byDate = new Map<string, Map<string, ProviderDaySlice>>()
  for (const day of days) {
    if (Object.keys(day.providers).length === 0) continue
    const byProvider = new Map<string, ProviderDaySlice>()
    for (const [provider, slice] of Object.entries(day.providers)) {
      byProvider.set(provider, slice)
    }
    byDate.set(day.date, byProvider)
  }
  return byDate
}

/// Merge two day lists per (date, provider): `primary` wins wherever both have
/// data; `secondary` only fills dates primary lacks entirely and provider
/// slices primary lacks on shared dates. Nothing in secondary can overwrite or
/// double into primary. With markSecondaryCarried, every day that received a
/// secondary contribution is flagged `carried`.
///
/// Days that cannot be attributed per provider merge all-or-nothing:
///  - an OPAQUE primary day (pre-v5-era: totals but empty providers map) is
///    never slice-filled — its totals may already contain the incoming
///    provider's share, so adding would double-count;
///  - an opaque secondary day on a date primary already has contributes
///    nothing — its day-level totals cannot be attributed without slices.
/// A primary slice blocks a secondary one only when it carries DATA; a
/// zero-data placeholder (sessions only) is merged into, not treated as a
/// re-derivation of the provider's day — UNLESS that data is a strict shrink of
/// the baseline on a settled day, see `isPartialSurvival`.
/// `subtract`, present ONLY on the tz-change re-derive, maps (date, provider)
/// to the content the fresh parse still attributes there under the OLD
/// bucketing. Every baseline slice the merge would otherwise carry has that
/// content subtracted first (clamped at 0, dropped when nothing positive
/// remains), so turns that re-bucketed across local midnight are not counted on
/// both their old and new days. What remains is by construction content NO
/// surviving source explains, so it is added even when the fresh slice for that
/// (date, provider) already carries data — the tz path's form of the
/// partial-survival rule, exact instead of heuristic. Absent (undefined) on
/// every other path, which keeps those merges byte-identical to the pre-fix
/// behavior apart from that rule.
export function mergeDayEntries(
  primary: DailyEntry[],
  secondary: DailyEntry[],
  markSecondaryCarried: boolean,
  subtract?: ReadonlyMap<string, ReadonlyMap<string, ProviderDaySlice>>,
  /// Set ONLY by the complete-parse re-derive, where `primary` is a fresh
  /// derivation from live sources and `secondary` is the cache baseline: a
  /// primary slice with fewer calls there means sources aged out, so the
  /// baseline wins on settled days (`isPartialSurvival`). The adoption union
  /// leaves it off - both sides are cache generations there and the newer
  /// schema deliberately wins per (date, provider).
  ///
  /// `'prefer-richer'` is the read-path union's rule (`unionDaysForPeriod`):
  /// on EVERY date, keep the slice explaining more calls, ties to the baseline.
  /// That path is choosing what to REPORT, not what to freeze, so a thinner
  /// derivation is never the better answer there — while the write path still
  /// lets a recent day shrink, on the grounds that a still-settling day is
  /// defined by its fresh parse.
  guardPartialSurvival: boolean | 'prefer-richer' = false,
  /// Providers whose baseline slices were recorded under an accounting where a
  /// call meant something else, so a shrink is not evidence of source loss for
  /// this one re-derivation (see PENDING_REDERIVE_PROVIDER_VERSIONS). Only consulted
  /// where the fresh parse actually produced a slice for the (date, provider);
  /// a slice it could not produce at all is carried by the branch above,
  /// exactly as before.
  pendingRederive?: ReadonlySet<string>,
  /// Days before this date count as settled for the guard even inside the
  /// settle window: the gap path passes today, so a day it re-derives after
  /// saving it before can grow or re-price but never shrink.
  sealedBefore?: string,
): DailyEntry[] {
  const byDate = new Map<string, DailyEntry>()
  const windowCutoff = settleCutoffDate(new Date())
  const settleCutoff = sealedBefore && sealedBefore > windowCutoff ? sealedBefore : windowCutoff
  for (const day of primary) byDate.set(day.date, structuredClone(day))
  for (const day of secondary) {
    const existing = byDate.get(day.date)
    if (!existing) {
      const copy = structuredClone(day)
      if (subtract) {
        const subForDate = subtract.get(day.date)
        if (subForDate) {
          for (const [provider, slice] of Object.entries(copy.providers)) {
            const subSlice = subForDate.get(provider)
            if (!subSlice) continue
            subtractSliceFromDay(copy, provider, subSlice)
          }
          if (!hasPositiveDayContent(copy)) continue
        }
      }
      if (markSecondaryCarried) copy.carried = true
      byDate.set(day.date, copy)
      continue
    }
    if (isOpaqueDay(existing)) continue
    for (const [provider, slice] of Object.entries(day.providers)) {
      // Sessions-only slices (a session whose calls all landed on another
      // day) still carry a real session count — worth preserving.
      if (!hasSliceData(slice) && !(slice.sessions ?? 0)) continue
      const existingSlice = Object.hasOwn(existing.providers, provider) ? existing.providers[provider] : undefined
      let toAdd = slice
      let residual = false
      if (subtract) {
        const subSlice = subtract.get(day.date)?.get(provider)
        if (subSlice) {
          const reduced = subtractSlice(slice, subSlice)
          if (!reduced) continue
          toAdd = reduced
          // The subtraction already removed the sessions the fresh parse
          // explained, so the residual's sessions are distinct from the fresh
          // placeholder's: merging over it must ADD, not max-dedup (fix round
          // 1 - max would drop the source-gone sessions the residual carries).
          residual = true
        }
      }
      if (existingSlice && hasSliceData(existingSlice) && !residual) {
        const keepBaseline = guardPartialSurvival === 'prefer-richer'
          ? baselineExplainsMore(slice, existingSlice)
          : isPartialSurvival(day.date, slice, existingSlice, settleCutoff)
        const isRecounted = pendingRederive?.has(provider) && !mayHaveLostSource(provider, day.date, slice, existingSlice)
        if (!guardPartialSurvival || isRecounted || !keepBaseline) continue
        // The baseline holds more evidence than the sources can still produce:
        // swap the fresh slice back out for it (inverse of addSliceIntoDay, so
        // the day's totals and nested maps stay reconciled with its slices).
        subtractSliceFromDay(existing, provider, existingSlice)
      }
      addSliceIntoDay(existing, provider, toAdd, residual)
      // The result day is seeded from `primary`, which has no provenance, so a
      // secondary day already marked carried would silently lose the mark on
      // every date both sides hold. Re-assert it only where this slice brought
      // calls the primary could not produce — that is what "preserved from
      // expired session logs" claims. An equal-call slice claims nothing.
      if (markSecondaryCarried || (day.carried && slice.calls > (existingSlice?.calls ?? 0))) existing.carried = true
    }
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date))
}

const SAVED_DAYS_REFUSED = 'the saved days cannot be read right now'

/// Asked before an import is changed, which is of no use when the days it
/// replaces can't be derived again. It only looks: there may be nothing to
/// change.
export async function requireSavedDays(): Promise<void> {
  await readWhole(getCachePath()).catch(() => { throw new Error(SAVED_DAYS_REFUSED) })
}

/// Forget the given providers' slices on the local days `start`..`end` and pull
/// the watermark back before them, so the next hydration re-derives those days
/// from sources. For a provider whose data changed on settled days by the
/// user's own hand (a usage import added or removed), which the partial-
/// survival guard would otherwise read as sources aging out and keep the old
/// slices over.
export async function invalidateProviderDays(providers: readonly string[], start: string, end: string): Promise<void> {
  await withDailyCacheLock(async () => {
    const { cache: c, mayReplace } = await openDailyCache(new Date(), false)
    if (!mayReplace) throw new Error(SAVED_DAYS_REFUSED)
    const days = [...c.days, ...(c.ahead ?? [])]
    for (const day of days) {
      if (day.date < start || day.date > end) continue
      for (const provider of providers) {
        if (Object.hasOwn(day.providers, provider)) subtractSliceFromDay(day, provider, day.providers[provider]!)
      }
    }
    const before = toDateString(new Date(Number(start.slice(0, 4)), Number(start.slice(5, 7)) - 1, Number(start.slice(8, 10)) - 1))
    const lastComputedDate = c.lastComputedDate !== null && c.lastComputedDate > before ? before : c.lastComputedDate
    await saveDailyCache({ ...c, days: days.filter(hasPositiveDayContent), ahead: undefined, lastComputedDate })
  })
}

export function getDaysInRange(cache: DailyCache, start: string, end: string): DailyEntry[] {
  return cache.days.filter(d => d.date >= start && d.date <= end)
}

function phantomAmountBucket(cost: number): string {
  if (cost < 1) return '<$1'
  if (cost < 10) return '$1-10'
  if (cost < 100) return '$10-100'
  if (cost < 1000) return '$100-1000'
  return '>$1000'
}

/// DETECTION-ONLY tripwire for the "phantom spend" anomaly: a rare, non-repro
/// over-count that attributed cost/calls to days with ZERO underlying source
/// records. Pure observer — never changes a day, a total, or any output; it only
/// warns (at most once per run). A non-carried day is expected to be backed by a
/// fresh source record for its date; a carried/preserved day legitimately has
/// spend with no live records (its session files expired), so it is never
/// suspect. `datesWithSourceRecords` is the set of dates the fresh parse
/// actually produced records for (a date is in it iff it had >=1 record).
export function detectPhantomSpend(
  days: DailyEntry[],
  datesWithSourceRecords: ReadonlySet<string>,
  warn: (message: string) => void = message => console.warn(message),
): void {
  for (const day of days) {
    if (day.carried === true) continue
    if (day.cost <= 0 && day.calls <= 0) continue
    if (datesWithSourceRecords.has(day.date)) continue
    warn(`codeburn: phantom-spend guard tripped — ${day.date} has spend without source records (${phantomAmountBucket(day.cost)}); totals unchanged, please report`)
    return
  }
}

let lockChain: Promise<unknown> = Promise.resolve()

export function withDailyCacheLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = lockChain.then(() => fn())
  lockChain = next.catch(() => undefined)
  return next
}

export const MS_PER_DAY = 24 * 60 * 60 * 1000
export const BACKFILL_DAYS = 365
// Ten years. This cache is the ONLY durable record of carried days (their
// session files are long deleted), and the uncapped `lifetime` period reads
// from it via buildDurablePeriod, so pruning at the old 2-year mark would
// have replayed the lost-history bug in slow motion at that horizon.
// Measured envelope keeps this honest: ~2.3 MB / ~11 ms JSON parse per 730
// days of fully dense data, so even a decade of daily use stays ~11 MB and
// well under 100 ms on the polling path.
export const DAILY_CACHE_RETENTION_DAYS = 3650

export function toDateString(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

/// A day whose ONLY content is turn-anchored residue (one straddling turn's
/// category/edit counts, no calls) is not a derived day — it is a day the parse
/// under-read. Re-derive it instead of serving it.
export function isTurnResidueOnly(day: DailyEntry): boolean {
  if (day.cost > 0 || day.calls > 0 || day.sessions > 0) return false
  if (day.inputTokens + day.outputTokens + day.cacheReadTokens + day.cacheWriteTokens > 0) return false
  return Object.values(day.categories).some(c => c.turns > 0)
}

/// Keep only the days a RANGED parse actually covered (issue #1130): a turn
/// anchored before the range start survives range slicing whole, so the
/// aggregator can emit a residue day outside the parsed range — and out-of-range
/// residue days must not reach durable history even with the merge guards.
/// Date keys are zero-padded YYYY-MM-DD, so a string compare is exact.
export function daysInRange(days: DailyEntry[], range: DateRange, dateKeyFn: (date: Date) => string = toDateString): DailyEntry[] {
  const first = dateKeyFn(range.start)
  const last = dateKeyFn(range.end)
  return days.filter(d => d.date >= first && d.date <= last)
}

/// The first day each of the providers has usage on.
function earliestDays(days: DailyEntry[], providers: string[]): Map<string, string> {
  const earliest = new Map<string, string>()
  for (const { date, providers: slices } of days) {
    for (const provider of providers) {
      const seen = earliest.get(provider)
      if (slices[provider] && hasSliceData(slices[provider]) && (seen === undefined || date < seen)) earliest.set(provider, date)
    }
  }
  return earliest
}

/// The days without the slices `isGone` names.
function withoutSlices(days: DailyEntry[], isGone: (provider: string, day: DailyEntry) => boolean): DailyEntry[] {
  return days.flatMap(day => {
    const gone = Object.keys(day.providers).filter(provider => isGone(provider, day))
    if (gone.length === 0) return [day]
    const copy = structuredClone(day)
    for (const provider of gone) subtractSliceFromDay(copy, provider, copy.providers[provider]!)
    return hasPositiveDayContent(copy) ? [copy] : []
  })
}

/// Whether a day's cursor-agent slice is what its cursor slice counts now.
function movedToCursor(provider: string, slices?: Record<string, ProviderDaySlice>): boolean {
  return provider === 'cursor-agent' && !!slices?.cursor && hasSliceData(slices.cursor) && !slices['cursor-agent']
}

/// The complete re-derive's merge of fresh days over the cache baseline.
async function rederivedDays(
  freshDays: DailyEntry[],
  baseline: DailyEntry[],
  pendingRederive: ReadonlySet<string> | undefined,
  tzSubtraction?: ReadonlyMap<string, ReadonlyMap<string, ProviderDaySlice>>,
  guardPartialSurvival = true,
): Promise<DailyEntry[]> {
  let carriedBaseline = baseline
  const freshProviders = new Map(freshDays.map(d => [d.date, d.providers]))
  // v73 moved Cursor IDE chat transcripts from cursor-agent to cursor. A day
  // the fresh parse explains with a cursor slice and no cursor-agent slice
  // is that move, not pruned history, so the old cursor-agent slice goes.
  if (pendingRederive?.has('cursor-agent')) {
    carriedBaseline = withoutSlices(carriedBaseline, (provider, day) => movedToCursor(provider, freshProviders.get(day.date)))
  }
  // A pending provider's new accounting can empty a settled day outright (a
  // Codex day of rate-limit pings, a Goose session moved across midnight,
  // a Quick Desktop estimate its metrics replaced), and the merge would
  // carry that slice as pruned history. Sources are pruned oldest first,
  // so a day on or after the provider's earliest fresh day still has its
  // sources: its missing slice goes on this one re-derive. Days before it
  // stay carried. TRADE-OFF: a user who deleted one mid-history source
  // file loses that day's carried slice once.
  if (pendingRederive) {
    const earliestFresh = earliestDays(freshDays, [...pendingRederive])
    carriedBaseline = withoutSlices(carriedBaseline, (provider, day) => {
      const earliest = earliestFresh.get(provider)
      return earliest !== undefined && day.date >= earliest && !freshProviders.get(day.date)?.[provider] && !mayHaveLostSource(provider, day.date, day.providers[provider]!)
    })
  }
  return mergeDayEntries(freshDays, await withoutImportReplacedSlices(carriedBaseline), true, tzSubtraction, guardPartialSurvival, pendingRederive)
}

/// The tz-change re-derive's step over the baseline, given the fresh parse
/// through now aggregated under the cache's OLD zone (see ensureCacheHydrated).
function tzChangeStep(
  baseline: DailyEntry[],
  daysUnderOldTz: DailyEntry[],
  sameConfig: boolean,
): { carriedBaseline: DailyEntry[]; tzSubtraction: ReadonlyMap<string, ReadonlyMap<string, ProviderDaySlice>> | undefined } {
  const freshUnderOldTz = buildTzSubtraction(daysUnderOldTz)
  if (sameConfig) return { carriedBaseline: baseline, tzSubtraction: freshUnderOldTz }
  const carriedBaseline = structuredClone(baseline)
  for (const day of carriedBaseline) {
    for (const [provider, slice] of Object.entries(day.providers)) {
      const explained = freshUnderOldTz.get(day.date)?.get(provider)
      if (explained && hasSliceData(explained)) subtractSliceFromDay(day, provider, slice)
    }
  }
  return { carriedBaseline: carriedBaseline.filter(hasPositiveDayContent), tzSubtraction: undefined }
}

/// The cache as the complete re-derive would leave `provider`'s slices, built
/// in memory from that provider's own fresh days over the backfill window (for
/// a pending cursor-agent, cursor's days too: the re-derive reads them). Other
/// providers' slices and the file are untouched. `pending` says the cache
/// still owes the provider its re-derive. After a zone change, `tzChange`
/// carries the provider's parse through now aggregated under the cache's old
/// zone, for the same step the full re-derive applies.
export async function withProviderRederived(
  cache: DailyCache,
  provider: string,
  freshDays: DailyEntry[],
  pending: boolean,
  tzChange?: { daysUnderOldTz: DailyEntry[]; sameConfig: boolean },
): Promise<DailyCache> {
  const sliceOf = (day: DailyEntry) => Object.hasOwn(day.providers, provider) ? day.providers[provider] : undefined
  const blank = (date: string): DailyEntry => ({
    date, cost: 0, savingsUSD: 0, calls: 0, sessions: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
    editTurns: 0, oneShotTurns: 0, models: {}, categories: {}, providers: {},
  })
  const baseline: DailyEntry[] = []
  const byDate = new Map<string, DailyEntry>()
  for (const day of cache.days) {
    const slice = sliceOf(day)
    if (!slice) {
      byDate.set(day.date, day)
      continue
    }
    const own = blank(day.date)
    addSliceIntoDay(own, provider, slice)
    baseline.push(own)
    const rest = structuredClone(day)
    subtractSliceFromDay(rest, provider, slice)
    byDate.set(day.date, rest)
  }
  const { carriedBaseline, tzSubtraction } = tzChange
    ? tzChangeStep(baseline, tzChange.daysUnderOldTz, tzChange.sameConfig)
    : { carriedBaseline: baseline, tzSubtraction: undefined }
  for (const day of await rederivedDays(freshDays, carriedBaseline, pending ? new Set([provider]) : undefined, tzSubtraction, !tzChange || tzSubtraction !== undefined)) {
    const slice = sliceOf(day)
    if (!slice) continue
    const target = byDate.get(day.date) ?? blank(day.date)
    addSliceIntoDay(target, provider, slice)
    if (day.carried) target.carried = true
    byDate.set(day.date, target)
  }
  const untouched = new Set(cache.days)
  const days = [...byDate.values()].filter(day => untouched.has(day) || hasPositiveDayContent(day))
  return { ...cache, days: days.sort((a, b) => a.date.localeCompare(b.date)) }
}

export async function ensureCacheHydrated(
  parseSessions: (range: DateRange) => Promise<ProjectSummary[]>,
  aggregateDays: (projects: ProjectSummary[]) => DailyEntry[],
  /// Hash of the active `localModelSavings` config. When this changes
  /// (user re-mapped a baseline) the cached `savingsUSD` totals are no
  /// longer accurate, so we treat the cache as stale and force a full
  /// re-hydration. Pass `''` for "no savings config" to disable.
  savingsConfigHash: string = '',
  /// Whether the session parse that fed this backfill left the session cache
  /// fully hydrated. A partial (interrupted) session cache yields empty/partial
  /// older days; finalizing them would freeze that gap into the daily history.
  /// So the backfill is only marked `complete` when this returns true. Defaults
  /// to a trusting `true` for callers that don't (or can't) supply it.
  sessionComplete: () => boolean = () => true,
  /// Re-aggregate the SAME parsed projects under an explicit timezone instead of
  /// the machine's local one. Used only on a tz-change re-derive: the result is
  /// compared against the fresh local-tz days to subtract the turns that
  /// re-bucketed across local midnight from the carried baseline (issue #770).
  /// Absent, the tz-change path carries forward exactly as it did before.
  aggregateDaysInTz?: (projects: ProjectSummary[], tz: string) => DailyEntry[],
): Promise<DailyCache> {
  const now = new Date()
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const yesterdayEnd = new Date(todayStart.getTime() - 1)
  const yesterdayStr = toDateString(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1))

  return withDailyCacheLock(async () => {
    const opened = await openDailyCache(now, true)
    let c = opened.cache
    // The numbers are right whether or not they can be saved: a full disk
    // costs the next run the same work again, and this one nothing.
    const save = async (cache: DailyCache): Promise<void> => {
      if (!opened.mayReplace) return
      try {
        await saveDailyCache(cache)
      } catch (err) {
        process.stderr.write(`codeburn: cannot save the daily history (${err instanceof Error ? err.message : String(err)}); the next run works it out again\n`)
      }
    }

    // A cache can claim `complete` while its watermark points PAST its newest
    // populated day — what a run finalizing off a degraded (read-only) parse
    // leaves behind: it advanced lastComputedDate over days the parse never
    // covered. Since gapStart is lastComputedDate + 1, that hole is invisible
    // to the gap logic forever. Trust the DATA over the marker: pull the
    // watermark back to the newest day actually present so the ordinary gap
    // parse re-derives the tail. Nothing is dropped — the cached days all stay.
    //
    // Only UNSTAMPED caches are distrusted here. A degraded parse can no longer
    // set `complete` (that is this fix), so the corrupt state can only be
    // written by pre-fix code: an unstamped cache. A stamped one whose watermark
    // outruns its newest day is a legitimately idle tail (recent days had no
    // activity), and re-deriving that empty tail on every launch is the
    // regression this guard avoids. A cache with NO days is exempt: it has no
    // newest day to trust, and a machine with no history at all must still be
    // able to finalize (below) rather than re-backfill on every launch.
    const newestCachedDate = c.days.reduce<string | null>((max, d) => (max === null || d.date > max ? d.date : max), null)
    if (c.watermarkTrusted !== true && newestCachedDate !== null && c.lastComputedDate !== null && c.lastComputedDate > newestCachedDate) {
      c = { ...c, lastComputedDate: newestCachedDate }
    }

    // Never seal a residue-only day (issue #1127): a day whose only content is
    // turn-anchored residue was under-read by the parse that produced it, so
    // trust the DATA over the marker again — pull the watermark back to just
    // before the oldest such day and let the ordinary gap parse re-derive it.
    // This is what heals every already-broken cache on the next launch, with
    // no version bump.
    //
    // Caveat: a day that GENUINELY held only one straddling turn and no other
    // activity re-derives to the same residue shape and would be re-parsed on
    // every launch. Bound that cost: skip the pull-back when the residue day
    // is the oldest day in the cache, and only pull back inside the settle
    // window — outside it the source files are gone and re-deriving cannot
    // recover the day anyway.
    const oldestCachedDate = c.days.reduce<string | null>((min, d) => (min === null || d.date < min ? d.date : min), null)
    const residueSettleCutoff = settleCutoffDate(now)
    const oldestResidueDate = c.days.reduce<string | null>(
      (min, d) => (d.date >= residueSettleCutoff && d.date !== oldestCachedDate && isTurnResidueOnly(d) && (min === null || d.date < min) ? d.date : min),
      null,
    )
    if (oldestResidueDate !== null && c.lastComputedDate !== null && c.lastComputedDate >= oldestResidueDate) {
      const pulledBack = new Date(
        parseInt(oldestResidueDate.slice(0, 4)),
        parseInt(oldestResidueDate.slice(5, 7)) - 1,
        parseInt(oldestResidueDate.slice(8, 10)) - 1
      )
      c = { ...c, lastComputedDate: toDateString(pulledBack) }
    }

    // Four reasons to re-derive the whole retention window (the fourth: a
    // provider is still listed in pendingRederive, which a cache already marked
    // complete would otherwise never spend):
    //  1. Savings config changed — cached `savingsUSD` totals are stale.
    //  2. The cache was never finalized against a COMPLETE session parse (an old
    //     pre-marker cache, an adoption from older cache files, or one frozen
    //     from a partial/interrupted hydration).
    //  3. The local timezone changed — days are bucketed by local midnight, so a
    //     TZ change mis-buckets every cached day. Only invalidate when a tzKey is
    //     present and differs (a cache written before this field, or a test
    //     fixture, has none → left alone rather than force a spurious rebuild).
    //
    // Re-derive, NOT discard. Session files are ephemeral; a cached day whose
    // sources are gone exists nowhere else, so the old days stay as a baseline
    // and the fresh parse overrides per (day, provider) wherever it actually
    // produced data. What it could not re-derive is carried forward (marked
    // `carried`) with its old accounting — every wipe here before v14 turned
    // into permanently lost history.
    const tzKey = currentTzKey()
    const tzChanged = c.tzKey !== undefined && c.tzKey !== tzKey
    if (c.savingsConfigHash !== savingsConfigHash || c.complete !== true || tzChanged || (c.pendingRederive?.length ?? 0) > 0) {
      const baseline = c.days
      const priorWatermark = c.lastComputedDate
      const backfillStart = new Date(now.getFullYear(), now.getMonth(), now.getDate() - BACKFILL_DAYS)
      let freshDays: DailyEntry[] = []
      let projects: ProjectSummary[] = []
      if (backfillStart.getTime() <= yesterdayEnd.getTime()) {
        // Hoisted so a tz-change re-derive can aggregate the SAME parse twice
        // (once under the current tz as freshDays, once under the cache's old
        // tzKey as freshUnderOldTz) without a second session parse.
        //
        // The parse stops at yesterdayEnd. Keeping it a HISTORY parse is what
        // makes the parser slice a midnight-straddling turn at the yesterday
        // boundary: day-N's turn-level category/counts then carry only the
        // pre-midnight half and today's live parse carries the rest, so the two
        // sides reconcile (issue #852). Widening THIS parse through now would
        // leave the full turn on day N while today's half was excluded from the
        // cache, breaking that reconciliation - so the subtraction below gets
        // its own through-now parse instead.
        projects = await parseSessions({ start: backfillStart, end: yesterdayEnd })
        freshDays = daysInRange(aggregateDays(projects), { start: backfillStart, end: yesterdayEnd })
      }
      const parseWasComplete = sessionComplete()
      // Only a complete parse can tell which calls changed the day. Until then
      // the days keep the zone, and the prices, they were saved with.
      if (tzChanged && !parseWasComplete) return c
      // A PARTIAL parse must not overwrite finalized baseline days with
      // undercounts (if their sources die before the next complete parse, the
      // undercount would be what survives). Partial fresh data only fills days
      // and slices the baseline lacks; the next complete parse gets to win.
      //
      // On a complete-parse TZ re-derive (savings config untouched), subtract
      // from each carried baseline slice the content the fresh parse still
      // attributes to that (date, provider) under the OLD bucketing: the turns
      // that re-bucketed across local midnight. That is the issue #770
      // double-count. Re-pricing drift (a savings-hash change) must never be
      // subtracted, so with a hash change in the same re-derive every baseline
      // slice a surviving source touches under the old bucketing is dropped
      // whole and the fresh parse wins there: a tz change must never inflate,
      // even if that loses the source-gone part of a partly surviving slice.
      let tzSubtraction: ReadonlyMap<string, ReadonlyMap<string, ProviderDaySlice>> | undefined
      let carriedBaseline = baseline
      if (parseWasComplete && tzChanged && aggregateDaysInTz && c.tzKey !== undefined) {
        // The subtraction re-parses THROUGH NOW (fix round 1): a call bucketed
        // to OLD-tz yesterday that re-buckets to NEW-tz TODAY sits past the
        // history parse's yesterdayEnd, so `freshUnderOldTz` built from `projects`
        // would never see it - the baseline slice would be carried un-subtracted
        // while today's live parse counts it again. This second parse exists
        // ONLY for the subtraction; it never feeds freshDays, so the merged
        // days written to the cache stay exactly the history days and today is
        // still owned by the caller's live parse.
        const wideProjects = await parseSessions({ start: backfillStart, end: now })
        if (!sessionComplete()) return c
        ;({ carriedBaseline, tzSubtraction } = tzChangeStep(baseline, aggregateDaysInTz(wideProjects, c.tzKey), c.savingsConfigHash === savingsConfigHash))
      }
      const pendingRederive = c.pendingRederive?.length ? new Set(c.pendingRederive) : undefined
      // Without the subtraction an old-zone slice is never a partial survivor
      // of the fresh one, so the guard would swap a shifted day back in.
      const merged = parseWasComplete
        ? await rederivedDays(freshDays, carriedBaseline, pendingRederive, tzSubtraction, !tzChanged || tzSubtraction !== undefined)
        : mergeDayEntries(baseline, freshDays, false)
      // Only the complete re-derive re-parses the whole window, so freshDays is
      // the authoritative record set and every non-carried merged day should be
      // one of them; the partial path only fills gaps and cannot vouch for
      // record presence, so it is not checked. Observer only — wrapped so it can
      // never affect hydration.
      if (parseWasComplete) {
        try { detectPhantomSpend(merged, new Set(freshDays.map(d => d.date))) } catch { /* detection must never break hydration */ }
      }
      // After a zone change the days ahead are days of the old zone, and the
      // fresh ones hold their hours already. The providers owed a new count
      // get it from their logs alone once those days have passed.
      const ahead = tzChanged ? [] : withoutSlices(c.ahead ?? [], provider => parseWasComplete && !!pendingRederive?.has(provider))
      c = {
        version: DAILY_CACHE_VERSION,
        savingsConfigHash,
        tzKey,
        // Spent: this re-derivation was the one the migration owed those
        // providers. A PARTIAL parse never got to use it (its fresh data only
        // filled gaps), so the entitlement is kept for the next complete run.
        ...(parseWasComplete || !c.pendingRederive ? {} : { pendingRederive: c.pendingRederive }),
        // The watermark records how far history has actually been derived, so
        // only a COMPLETE parse may advance it. A partial one produced no data
        // for whatever it could not read; moving the watermark to yesterday
        // anyway would place those days behind the next run's gapStart and
        // freeze the hole in (retention still anchors on yesterdayStr — the
        // real calendar edge — so holding the watermark can't evict anything).
        lastComputedDate: parseWasComplete ? yesterdayStr : priorWatermark,
        days: applyRetention(merged, yesterdayStr),
        ...(ahead.length > 0 ? { ahead } : {}),
        complete: parseWasComplete,
        // Stamp the watermark as trusted only when a COMPLETE parse produced it,
        // so a later idle tail under this watermark is not distrusted above.
        watermarkTrusted: parseWasComplete,
      }
      await save(c)
      return c
    }
    if (c.tzKey === undefined) {
      // First write under the tzKey scheme: tag the cache so a later TZ change is
      // detectable, without discarding the (still-valid, same-TZ) cached days.
      c = { ...c, tzKey }
    }

    const gapStart = c.lastComputedDate
      ? new Date(
          parseInt(c.lastComputedDate.slice(0, 4)),
          parseInt(c.lastComputedDate.slice(5, 7)) - 1,
          parseInt(c.lastComputedDate.slice(8, 10)) + 1
        )
      : new Date(now.getFullYear(), now.getMonth(), now.getDate() - BACKFILL_DAYS)

    if (gapStart.getTime() <= yesterdayEnd.getTime()) {
      // Sealing a new day also re-derives the still-settling ones before it. A
      // day sealed once is otherwise frozen, while every surface that parses
      // that date live (report --day, a week period) prefers the live parse
      // whenever it finds more calls: a call that landed after the seal, or a
      // price change since, then made history.daily disagree with report for
      // the same date. The merge below lets the fresh parse win there when it
      // explains at least as many calls; a sealed day never shrinks, since a
      // transcript cleaned up or a partial provider sync looks the same.
      const settleStart = new Date(now.getFullYear(), now.getMonth(), now.getDate() - SETTLE_DAYS)
      const gapRange: DateRange = { start: settleStart < gapStart ? settleStart : gapStart, end: yesterdayEnd }
      // A re-derived window starts on a day sealed together with the day before
      // it, which already holds any turn crossing that midnight. Parse from that
      // day so the turn stays whole there instead of being cut and its later
      // part counted again on the window start.
      const parseStart = settleStart < gapStart
        ? new Date(now.getFullYear(), now.getMonth(), now.getDate() - SETTLE_DAYS - 1)
        : gapStart
      const gapProjects = await parseSessions({ start: parseStart, end: yesterdayEnd })
      const gapDays = daysInRange(aggregateDays(gapProjects), gapRange)
      const parseWasComplete = sessionComplete()
      const priorWatermark = c.lastComputedDate
      // Gate the merge on parse completeness (issue #1127): replacing cached
      // days wholesale with the gap parse's days let a PARTIAL parse overwrite
      // a populated baseline day with its under-read version — and if the
      // day's sources die before the next complete parse, the undercount is
      // what survives. A complete parse still wins per (date, provider)
      // exactly as the re-derive path does (partial-survival guarded); a
      // partial one only fills days and slices the baseline lacks, so the gap
      // merge is strictly additive and no cached data can shrink.
      const merged = parseWasComplete
        ? mergeDayEntries(gapDays, c.days, false, undefined, true, undefined, toDateString(now))
        : mergeDayEntries(c.days, gapDays, false)
      // Finalize as complete ONLY when the session parse that produced these days
      // was itself complete. If it was partial, leave `complete: false` so the
      // next launch (once the session cache is whole) re-backfills instead of
      // freezing the partial history — and hold the watermark where it was, for
      // the same reason as the re-derive path above: a partial parse cannot
      // vouch for the days it never read, and gapStart is the only thing that
      // will ever bring them back.
      c = { ...c, days: applyRetention(merged, yesterdayStr), lastComputedDate: parseWasComplete ? yesterdayStr : priorWatermark, complete: parseWasComplete, watermarkTrusted: parseWasComplete }
      await save(c)
    } else if (c.complete !== true && sessionComplete()) {
      // No gap to fill (already current through yesterday) but not yet marked —
      // e.g. a brand-new machine whose only data is today. Finalize so future
      // launches don't re-backfill the whole window every time.
      c = { ...c, complete: true, watermarkTrusted: true }
      await save(c)
    }
    return c
  })
}

/// The projects the day cache still knows about over a range, whose sources may
/// be long expired. A --project/--exclude pattern is only reported as naming
/// nothing once it has missed here too: the cache is what the totals are built
/// from, so a path it carries is a path the report bills, whatever the live
/// parse can still see. Read all-provider on purpose, like the day split itself,
/// so a provider-scoped command does not call a path wrong because the spend
/// sits under another tool.
export function cachedProjectIdentities(cache: DailyCache, startStr: string, endStr: string): ProjectFilterTarget[] {
  const identities: ProjectFilterTarget[] = []
  for (const day of cache.days) {
    if (day.date < startStr || day.date > endStr || !day.projects) continue
    for (const [key, stats] of Object.entries(day.projects)) {
      identities.push(projectDayIdentity(key, stats))
    }
  }
  return identities
}

export async function cachedProjectIdentitiesForRange(range: DateRange): Promise<ProjectFilterTarget[]> {
  return cachedProjectIdentities(await loadDailyCache(), toDateString(range.start), toDateString(range.end))
}
