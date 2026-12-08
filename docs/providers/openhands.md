# OpenHands

Conversations written by the OpenHands agent SDK (`openhands-sdk` 1.x), which the OpenHands CLI uses.

- **Source:** `src/providers/openhands.ts`
- **Loading:** eager (`src/providers/index.ts`)
- **Test:** `tests/providers/openhands.test.ts`

## Where it reads from

One root, resolved the way the OpenHands CLI resolves it (`openhands_cli/locations.py`):

| Level | Env var | Default |
|---|---|---|
| conversations | `OPENHANDS_CONVERSATIONS_DIR` | `<persistence>/conversations` |
| persistence | `OPENHANDS_PERSISTENCE_DIR` | `~/.openhands` |

A folder is a conversation only when it holds a readable `base_state.json`. `probeRoots()` reports the resolved conversations dir, so `codeburn doctor` can tell "not installed" from "override pointing somewhere else".

The SDK itself has no default folder: a program that embeds it passes its own `persistence_dir`. Finding those folders is out of scope for this first version; only the CLI's default folder and the two env vars are read.

## Storage format

```
conversations/<conversation id as hex>/
  base_state.json                      state + usage ledger
  events/event-00000-<uuid>.json       one file per event
```

`base_state.json` carries `id`, `workspace.working_dir` and the usage ledger:

```jsonc
"stats": { "usage_to_metrics": { "agent": {
  "model_name": "openai/gpt-4o-mini",
  "costs":        [{ "model": "...", "cost": 0.0001503, "timestamp": 1796726119.864 }],
  "token_usages": [{ "model": "...", "prompt_tokens": 1350, "completion_tokens": 41,
                     "cache_read_tokens": 1024, "cache_write_tokens": 0,
                     "reasoning_tokens": 0, "response_id": "chatcmpl-..." }]
} } }
```

One `token_usages` entry becomes one parsed call. Dedup key: `openhands:<conversationId>:<response_id>`.

Event files carry `kind`, `source`, `timestamp` and, on the agent's events, `llm_response_id`. An `ActionEvent` adds `tool_name` and the `action` body (`command`, `path`). The first `MessageEvent` with `source: "user"` supplies the prompt.

## Caching

None at the provider level. `base_state.json` is the cached source path; the SDK rewrites it as the conversation advances, so its fingerprint moves with new activity.

## Quirks

- **`prompt_tokens` is the whole prompt.** Cache reads and writes are inside it, so input is `prompt_tokens - cache_read_tokens - cache_write_tokens`.
- **`completion_tokens` includes reasoning.** The call reports `reasoning_tokens` separately and the rest as output, so the two still add up to what the API reported.
- **`costs[]` has no `response_id`.** The SDK appends a cost only when it has a price for the response, so the list can be shorter than `token_usages[]`. Costs are paired with calls by position only when both lists have the same length; otherwise every call in that ledger is priced from its tokens and marked estimated.
- **A recorded cost is kept** (`costFromBilling`), including a recorded `0`. It is the figure OpenHands shows the user.
- **Two ledgers can hold the same response.** A session's metrics can also be recorded into the LLM's own ledger, which is why the dedup key uses the response id and not the ledger name. A usage entry with no `response_id` is keyed `<usage_id>:<index>`.
- **Call time comes from `costs[].timestamp`** (epoch seconds). A value below 10^12 is read as seconds, anything larger as milliseconds. Event timestamps have no zone and are read as local time; they are the fallback when a call has no paired cost.
- **Tools are joined through `llm_response_id`.** `terminal` maps to Bash, `file_editor` to Edit (Read for its `view` command), `task_tracker` to TodoWrite. `finish` is not counted.
- **Model ids keep the SDK's route prefix** (`openai/gpt-4o-mini`, `anthropic/...`).

## Not covered

- The OpenHands web app run through Docker keeps conversations inside its sandbox (`workspace/conversations` relative to the agent server), not under `~/.openhands/conversations`.

## When fixing a bug here

1. Reproduce with a minimal folder: `base_state.json` plus the `events/` files the case needs.
2. Run `tests/providers/openhands.test.ts`.
