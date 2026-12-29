# QwenPaw

[QwenPaw](https://github.com/agentscope-ai/QwenPaw) (formerly CoPaw), the AgentScope personal assistant agent. Separate from the [Qwen](qwen.md) provider, which reads Qwen Code CLI sessions from `~/.qwen/projects`.

- **Source:** `src/providers/qwenpaw.ts`
- **Loading:** eager (`src/providers/index.ts`)
- **Test:** `tests/providers/qwenpaw.test.ts`

## Where it reads from

One usage file per candidate working directory, resolved through a single helper shared by `discoverSessions()` and `probeRoots()`:

| Priority | Env var / default | Notes |
|---|---|---|
| 1 | `QWENPAW_WORKING_DIR` | Explicit QwenPaw working directory (`~` expanded; must be set in CodeBurn's environment) |
| 2 | `COPAW_WORKING_DIR` | Legacy fallback honored by QwenPaw Desktop (Tauri) when `QWENPAW_WORKING_DIR` is unset or blank |
| 3 | `~/.qwenpaw` and `~/.copaw` | Both checked when neither override is set; upgraded CoPaw installs keep writing to `~/.copaw` even when `~/.qwenpaw` exists |

The filename defaults to `token_usage.json` and honors `QWENPAW_TOKEN_USAGE_FILE` (leading `~` is expanded as a CodeBurn convenience). Resolution uses `path.resolve(workingDir, fileName)` (matching Python's `WORKING_DIR / TOKEN_USAGE_FILE`), so an absolute `QWENPAW_TOKEN_USAGE_FILE` replaces the working directory and deduplicates across candidate roots. Note that env overrides must be visible in the process environment where `codeburn` runs.

On Windows, CodeBurn also probes running WSL distributions (`wslHomes()`) for `<wslHome>/.qwenpaw` and `<wslHome>/.copaw` when no explicit working-directory override is set. Docker deployments using a named volume (`QWENPAW_WORKING_DIR=/app/working`) are not auto-discovered unless bind-mounted to the host and pointed to with `QWENPAW_WORKING_DIR`.

On Linux Snap builds, `app/package.json` grants read-only `personal-files` access strictly to `$HOME/.qwenpaw/token_usage.json` and `$HOME/.copaw/token_usage.json` (never the whole working directory, which can contain `.env` or secret files). Users who relocate their ledger via `QWENPAW_WORKING_DIR`, `COPAW_WORKING_DIR`, or a custom `QWENPAW_TOKEN_USAGE_FILE` outside Snap confinement should run the unconfined CLI.

## Storage format

QwenPaw flushes `token_usage.json` atomically every 10 seconds and on shutdown. Unlike session-transcript providers, the file stores **daily aggregated buckets** keyed by local calendar date (`YYYY-MM-DD`):

```json
{
  "2026-12-29": {
    "default\u001fdeepseek\u001fdeepseek-chat": {
      "provider_id": "deepseek",
      "model_name": "deepseek-chat",
      "prompt_tokens": 3128,
      "completion_tokens": 2,
      "cache_read_tokens": 1408,
      "cache_write_tokens": 0,
      "cache_eligible_input_tokens": 3128,
      "cache_observed_calls": 2,
      "call_count": 2,
      "agent_id": "default"
    },
    "dashscope:qwen3.5-plus": {
      "provider_id": "dashscope",
      "model_name": "qwen3.5-plus",
      "prompt_tokens": 120000,
      "completion_tokens": 8500,
      "call_count": 14
    }
  }
}
```

Two inner key formats coexist in the same file (QwenPaw leaves older rows unmigrated):

- **Current (`v2`):** `<agent_id>\u001f<provider_id>\u001f<model_name>` (ASCII Unit Separator `\x1f`, including empty `agent_id` as `\u001f<provider_id>\u001f<model_name>`), with optional cache and agent counters.
- **Legacy:** `<provider_id>:<model_name>` (or bare `<model_name>`), with the original 5 counters (`provider_id`, `model_name`, `prompt_tokens`, `completion_tokens`, `call_count`).

When `model_name`, `provider_id`, or `agent_id` is omitted or empty in an entry body, the parser falls back to the composite key segments (unit-separator triple, first colon split, or bare key), matching QwenPaw's own `TokenUsageManager._query()`.

## Caching

`token_usage.json` is cached by the shared session cache and loaded in full (`FULL_LOAD_PROVIDER_NAMES`) so local-date timezone drift is checked on every run: if the machine's local timezone changes after caching, `cachedFileNeedsProviderReparse` triggers a re-parse (and read-only serves re-anchor turns to local noon) so cached buckets never shift onto an adjacent calendar day.

## Deduplication & Multi-Ledger Behavior

- **Symlink deduplication:** `discoverSessions()` resolves `realpath` on each candidate file so symlinks pointing to the same physical `token_usage.json` are read only once.
- **Distinct physical ledgers:** Each physical file gets a short stable hash prefix (`sourceTag`) in its dedup key: `qwenpaw:<sourceTag>:<sessionId>:<rowFormat>:<providerId>:<model>`, where `sessionId` is `<date>:<agentId>` (or `<date>` when `agent_id` is unset) and `rowFormat` is `v2` or `legacy`.
  - Independent ledgers on the same machine (for example, an active `~/.qwenpaw/token_usage.json` alongside `~/.copaw/token_usage.json`, or Windows native + WSL distros) both contribute their rows without one silently hiding the other during cold or warm-cache updates.
  - Separating `v2` and `legacy` keeps an unmigrated colon row and a `\x1f` empty-agent row on the same day distinct, matching QwenPaw's own storage rules.

## Quirks

- **Daily buckets, not per-call transcripts.** Each bucket yields one `ParsedProviderCall` with `requestCount` set to `call_count` (when `> 1`), so call counts reflect every LLM request without fabricating synthetic rows. No per-call timestamps, reasoning tokens, or tool sequences exist in `token_usage.json`.
- **Per-average-request long-context tiering.** Because a bucket sums an entire day's tokens across `call_count` requests, pricing evaluates per-request long-context tiers against the **average prompt size per call** (`totalPromptTokens / call_count`) across fresh parses (`src/providers/qwenpaw.ts`), cached re-pricing (`src/parser.ts`), audit breakdowns (`src/audit-report.ts`), and session cost breakdowns (`src/session-why.ts`). Ten 50k-token calls (500k daily total) stay in the base tier instead of falsely triggering a 200k long-context rate.
- **Included in headline totals.** QwenPaw calls LLM APIs directly via AgentScope (`TokenRecordingModelWrapper`). When QwenPaw delegates to external coding CLIs over ACP (`claude_code`, `codex`, `opencode`, `qwen_code`), those external CLIs do not write to `token_usage.json`, so there is no double-counting overlap.
- **Cache-inclusive vs cache-separate `prompt_tokens`.** QwenPaw stores raw provider `input_tokens` into `prompt_tokens` and records the normalized denominator in `cache_eligible_input_tokens`. When `cache_eligible_input_tokens > prompt_tokens`, `prompt_tokens` is treated as uncached-only (Anthropic cache-separate semantics). When every call in the bucket observed cache (`cache_observed_calls >= call_count`) and `cache_eligible_input_tokens <= prompt_tokens`, `prompt_tokens` is mathematically cache-inclusive, so `cache_read_tokens + cache_write_tokens` is subtracted even for custom OpenAI-compatible adapters whose `provider_id` contains `"anthropic"` (such as `anthropic-proxy`) or an overridden built-in slug routed through an OpenAI-compatible wire proxy. For partial observation (`cache_observed_calls < call_count`) or rows without `cache_eligible_input_tokens`, QwenPaw's exact built-in `AnthropicChatModel` slugs (`anthropic`, `minimax`, `minimax-cn`) are treated as cache-separate; a custom non-built-in Anthropic-protocol adapter with mixed observed/unobserved calls on the same day falls back to cache-inclusive subtraction when `cache_eligible_input_tokens <= prompt_tokens`.
- **Local non-API runners price at `$0`.** QwenPaw records local inference runners (`ollama`, `lmstudio`, and managed/legacy `qwenpaw-local` / `copaw-local`) with bare model names such as `deepseek-r1` or `qwen3-32b`. CodeBurn scopes those local rows strictly under the QwenPaw-only `qwenpaw-local/` prefix (`qwenpaw-local/ollama/deepseek-r1`, `qwenpaw-local/lmstudio/qwen3-32b`, `qwenpaw-local/qwen3-8b`) so they price at `$0`, stay separate from paid cloud models of the same bare name, do not trigger unpriced-model warnings, and leave other providers' `ollama/*` / `lmstudio/*` rows untouched. Explicit user `priceOverrides` or priced `modelAliases` on a `qwenpaw-local/...` id still apply and include those calls in cost coverage. Ollama models carrying an explicit `:cloud` suffix (e.g. `deepseek-v4-pro:cloud` or `kimi-k2.5:cloud`) are NOT wrapped in `qwenpaw-local/` and pass through to CodeBurn's standard `:cloud` pricing rules.
- **Unreadable ledger recovery.** If `token_usage.json` cannot be read due to permissions (`EACCES`/`EPERM`) or a transient lock (`EBUSY`), CodeBurn degrades cleanly without persisting an empty cache entry for that fingerprint, so restoring read access makes the ledger visible on the next refresh even when `mtime` and `size` do not change.
- **Cost is estimated from tokens.** QwenPaw does not record dollar costs; every bucket is priced through `calculateCost` with `costIsEstimated: true`. Registered router slugs (`openrouter`, `bedrock`, `vertex`) are attached via `routeFromProviderField`.
- **Local date keys.** QwenPaw computes date keys with Python's local `date.today().isoformat()`. Buckets are stamped at local noon (`new Date(y, m - 1, d, 12, 0, 0)`) and re-anchored across timezone changes so day grouping stays on `YYYY-MM-DD` across every timezone and DST boundary.

## When fixing a bug here

1. Confirm which file `codeburn doctor` sees (`~/.qwenpaw/token_usage.json`, `~/.copaw/token_usage.json`, or an env override). Upgraded CoPaw installs keep using `~/.copaw` even when `~/.qwenpaw` exists.
2. Reproduce with a minimal `token_usage.json` under a temporary `QWENPAW_WORKING_DIR`.
3. Run `npx vitest run tests/providers/qwenpaw.test.ts`.
