# Freehand

[Freehand](https://github.com/microsoft/FreeHand) (PyPI `freehand-ai`), Microsoft's minimal agent harness: one `bash` tool and a model that manages its own context.

- **Source:** `src/providers/freehand.ts`
- **Loading:** eager (`src/providers/index.ts`)
- **Test:** `tests/providers/freehand.test.ts`

## Where it reads from

| Level | Env var | Default |
|---|---|---|
| sessions | — | `<home>/sessions` |
| home | `FREEHAND_HOME` | `~/.freehand` |

An empty `FREEHAND_HOME` is treated as unset, as Freehand itself does. `probeRoots()` reports the resolved sessions dir.

A directory under `sessions/` is a session only when it has a readable `session.json`.

## Storage format

```
sessions/<YYYYMMDD-HHMMSS-xxxxxx>/
  session.json          id, cwd, project, created, title
  .state/meta.json      running totals and session_id (a UUID)
  log/journal.jsonl     one event per line, append-only
  transcript.json       the model's editable context (not read)
  config.json           provider, model, auth (not read)
```

The journal is the source. Each event has `ts` (epoch **seconds**, float), `turn` and `kind`. Three kinds matter:

```jsonc
{"ts":1797070993.489,"turn":0,"kind":"user","text":"<context>…</context>\n\nfix the gateway"}
{"ts":1797070998.879,"turn":1,"kind":"model_call","request":1,"model":"claude-opus-5-5",
 "input_tokens":9904,"cached_tokens":0,"cache_write_tokens":9900,"output_tokens":363,
 "reasoning_tokens":0,"cost_usd":0.056776, …}
{"ts":1797070998.88,"turn":1,"kind":"tool_call","tool":"bash","args":"{\"command\": \"ls\"}"}
```

One `model_call` becomes one parsed call. The `tool_call` events after it, up to the next `model_call`, are that call's tools. A `user` event starts a new turn. Its text is used with the leading `<context>…</context>` block (environment and project instructions) removed.

## Token and cost semantics

- `input_tokens` is the whole prompt, cache reads (`cached_tokens`) and writes (`cache_write_tokens`) included. The uncached input is `input - cached - cache_write`.
- `output_tokens` already holds reasoning (Responses and Chat report it that way; Anthropic reports none), so `freehand` is in `REASONING_INCLUDED_IN_OUTPUT`.
- `cost_usd` is not a bill. Freehand prices calls at API list rates from its own table, or copies a gateway's figure, and writes `null` when it can do neither (Copilot sign-ins). CodeBurn prices the tokens itself and uses `cost_usd` only as `fallbackCostUSD` for a model it cannot price.

## Deduplication and forks

Dedup key: `freehand:<meta.session_id>:<ts in ms>`.

`/fork` and `--resume ID --fork` create a new session directory and copy the parent's `journal.jsonl` and `meta.json` into it, `session_id` included. Keying on `session_id` and the event time counts the copied calls once, in whichever copy is read first, and the branch's own later calls count as its own. `request` is not used: it restarts at 1 every time the process restarts. A session without `meta.json` falls back to its directory name.

## Quirks

- **`transcript.json` is deliberately ignored.** The model is told it may edit it to manage its context, so it is not a record of what was sent.
- **Model ids are passed through as recorded.** Copilot sessions record `claude-opus-5.5`, gateway sessions `claude-opus-5-5`. Both resolve to the same pricing.
- **Title** comes from `session.json` `title`, which Freehand fills in after the first turn. A forked session's title ends in `(branch)`.

## When fixing a bug here

1. Reproduce with a minimal session directory: `session.json`, `.state/meta.json`, `log/journal.jsonl`.
2. Run `tests/providers/freehand.test.ts`.
3. Compare with Freehand's own totals: the sum of parsed calls must equal `meta.json` `model_calls`, `input_tokens`, `cached_tokens`, `cache_write_tokens` and `output_tokens`.
