# Pi

Pi agent CLI.

- **Source:** `src/providers/pi.ts`
- **Loading:** eager (`src/providers/index.ts:9`)
- **Test:** `tests/providers/pi.test.ts` (336 lines)

## Where it reads from

`<agentDir>/sessions/<cwd folder>/`, where `agentDir` is `~/.pi/agent` and, when set, also `PI_CODING_AGENT_DIR`. When Pi is set to keep sessions in a custom folder, through `PI_CODING_AGENT_SESSION_DIR` or else the `sessionDir` setting in `<agentDir>/settings.json`, the session files sit directly in that folder; it is read as well, and a file both scans find is listed once (`piSessionRoots`, issue #1987), also when a symlink or another letter case leads to it. A leading `~` is expanded; a relative value is skipped, because Pi resolves it from its own working directory. `--session-dir` and a project's `.pi/settings.json` are not read. OMP honours the same two variables: files inside `~/.omp/agent/sessions/` are left to the OMP provider, and OMP sessions in any other folder they name show as Pi.

## Storage format

JSONL (`pi.ts:98`).

## Caching

None.

## Deduplication

Per `<provider>:<path>:<responseId>` when a response ID is present, falling back to the entry timestamp, and finally to a line index (`pi.ts:164`).

Forked or branched sessions (and OMP clones) are a new file whose `session` header names the parent in `parentSession`, followed by the parent's entries copied with the same ids and timestamps. Because the key carries the path, the parser reads the parent file and skips assistant messages and `model_usage` entries whose `id` and `timestamp` the parent also has, so copied history is counted once, in the parent (`readParentEntryKeys`, issue #1986). The timestamp is part of the match because entry ids are short and only unique within one session. Pi names the parent by absolute path; for OMP's id form see [`omp.md`](omp.md). Because that path comes from inside a file, the parent is read only if it is a regular `.jsonl` file (a symlink, FIFO or device is not) whose real path lies inside the provider's own sessions directory. If the parent cannot be found, fails that check, or cannot be read when the fork is parsed, the fork counts everything it holds. The session cache keys a fork on its own file only: a fork cached while its parent existed keeps its deduplicated result after the parent is deleted, and a fork cached before its parent appeared keeps counting the copies, until the fork file itself changes. Within one parse run the parent's entries are read once and shared by all its forks.

## Quirks

- Cache warming (Pi 1.8.0+), written as `usage` entries of kind `cache_warm`, counts as its own calls, like OMP's `model_usage` entries: the reported `cost.total` when nonzero, else priced from tokens, with the tool column `pi:cache_warm`. A pure cache write counts too. `usage` entries of any other kind are not counted: extensions record them with `pi.appendUsage()`, often for a subagent whose own session is saved and counted as well, and the entry does not say whether it is. The `usage` field on `compaction` and `branch_summary` entries is not counted either, because those entries do not name the model that produced the summary.

- Undefined token fields in `message.usage` are coerced to `0` (`pi.ts:156-159`); never `undefined`.
- The provider name is taken from `source.provider` (`pi.ts:182`), not hard-coded. This matters because `pi.ts` is the parser for **both** Pi and OMP; see [`omp.md`](omp.md).
- Tool-call content type is extracted from the message envelope (`pi.ts:169-176`).
- Pi/OMP have no dedicated skill tool: a native skill load is a `read` whose path points at a skill's `SKILL.md` (or a `skill://<name>` URI in newer OMP builds). The parser surfaces these as the `Skill` tool and records the name in `skills` (mirroring the Claude parser) instead of counting a `Read`, so the shared classifier tags the turn `general` and the Skills & Agents breakdown picks it up (`skillLoadName`, issue #588).

## When fixing a bug here

1. If you change parsing logic, also run `tests/providers/omp.test.ts` because OMP shares this code.
2. If the bug is "tokens are NaN", look at the coercion at `pi.ts:156-159`. A regression on this is silent and easy to miss.
3. If the bug is specific to the dedup behavior, decide which of the three fallback keys was used by adding a temporary log; the keys collide differently for old vs. new Pi versions.
