# OMP

OMP CLI. Same parser as Pi, different data directory.

- **Source:** `src/providers/pi.ts` (the `omp` export)
- **Loading:** eager (`src/providers/index.ts:9`)
- **Test:** `tests/providers/omp.test.ts` (225 lines)

## Where it reads from

`~/.omp/agent/sessions/` (`pi.ts:59-61`).

## Storage format

JSONL, identical schema to Pi.

## Caching

None.

## Deduplication

Identical to Pi: `<provider>:<path>:<responseId>` with timestamp / line-index fallbacks (`pi.ts:164`).

Forks count the history they copied once, as for Pi (see [`pi.md`](pi.md)). OMP's `parentSession` is a file path only for a branch at an entry; `fork`, `forkFrom` (`--fork`, `/fork pane`, transfers, `/tan` clones) and a move to a sibling file write the parent's session id. The parser finds that parent as the file named `<time>_<id>.jsonl` in any project folder under the OMP sessions directory (an index built once per parse run, `indexSessionIds`), and uses it only if it passes the same file checks as a path and its header carries that id. A `/tan` clone nests one level below its parent and has its copied costs zeroed; it is matched the same way. OMP's own `inheritedThroughEntryId` and `tan-fork-boundary` markers are not used: plain forks do not set them, and trusting them without the parent would drop usage when the parent is gone.

Two cases still count the copied history twice, as before this change: a fork whose parent is itself a nested session (such as a `/tan` clone, named `<agent>.jsonl` rather than `<time>_<id>.jsonl`), and a parent stored under `~/.pi` rather than `~/.omp`. The vendor source shows neither tool writing a parent into the other's directory, so the lookup stays inside the provider's own root.

## Quirks

- OMP and Pi share the **same** `createParser` function. The provider object differs only in name, displayName, and the discovery directory.
- If OMP and Pi diverge in a future release, do **not** copy-paste the parser. Add a discriminator to `createParser` and branch.

## When fixing a bug here

1. Check if the bug also reproduces against Pi. If yes, fix both with one change; the parser is shared.
2. If the bug is OMP-specific, the right fix is usually to pass an option into `createParser` rather than to fork the file.
3. Read [`pi.md`](pi.md) for the parser-level details.
