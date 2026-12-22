# Antigravity

Google Antigravity (CLI and IDE). CodeBurn discovers session files on disk and queries the local language-server RPC endpoint to parse them.

- **Source:** `src/providers/antigravity.ts`
- **Loading:** lazy via `src/providers/index.ts`. Lazy because the protobuf dependency is heavy.
- **Test:** focused helper coverage in `tests/providers/antigravity.test.ts`.

## Where it reads from

CodeBurn discovers Antigravity sessions from local directories on disk, then queries the live language-server process (if running) to fetch detailed trajectory generator metadata:

1. **Session Discovery:** It scans the following folders for `.pb` or `.db` files:
   - **Antigravity CLI:** `%USERPROFILE%\.gemini\antigravity-cli\conversations` (and `implicit`)
   - **Antigravity App/older path:** `%USERPROFILE%\.gemini\antigravity\conversations`. The standalone app (2.19+, `language_server --standalone --subclient_type hub --app_data_dir antigravity`) writes here too: new conversations as `.db`, older ones stay `.pb`.
   - **Antigravity IDE:** `%USERPROFILE%\.gemini\antigravity-ide\conversations` (and `implicit`). The IDE also maintains VSCode-style global state at `%APPDATA%\Antigravity IDE\User\globalStorage\state.vscdb`, but that DB stores trajectory metadata (titles, timestamps, workspace paths) — not token usage. Token usage data still comes from the `.db` conversation files.
   - **Antigravity ACP:** `%USERPROFILE%\.gemini\antigravity-acp\conversations` (`.db` only). Each conversation's `<id>.meta` beside it is JSON with `cwd`, its working directory, used when the conversation records no workspace. A conversation found in two folders counts once.
   - **Orca (macOS and Windows):** `~/Library/Application Support/orca/antigravity-chat/antigravity-acp/` and every `~/Library/Application Support/orca/agy-sessions/<session-hash>/` folder, each with `conversations` and `implicit`. On Windows the same folders sit under `%APPDATA%\orca` (`~/AppData/Roaming/orca` when APPDATA is unset). Orca runs `agy acp` with its own `--gemini-dir` and `--app-data-dir`, so these sessions are not under `~/.gemini`. The Linux path is not known and not read.
2. **Language Server RPC Query:** It locates the active language-server process via `ps` on POSIX or `Get-CimInstance Win32_Process` on Windows. It extracts the port and CSRF token from the process arguments, and queries the local HTTPS RPC endpoint `GetCascadeTrajectoryGeneratorMetadata` to parse the session.
3. **Cache Fallback:** If the language server is not running, it falls back to the local results cache.

Antigravity exposes slightly different process flags across platforms:
POSIX builds have used `--https_server_port` and `--csrf_token`; Windows
builds can expose `--extension_server_port` and
`--extension_server_csrf_token`. Both space-separated and `--flag=value`
forms are supported. The parser identifies the target app type using the `--app-data-dir` flag (e.g., `antigravity`, `antigravity-cli`, or `antigravity-ide`).

For Antigravity CLI (`agy`), CodeBurn can also install an opt-in status line
hook with `codeburn antigravity-hook install`. The hook records the CLI's
sanitized `context_window.current_usage` payload while `agy` is still alive,
without prompts or local working-directory paths. It also attempts a best-effort
RPC snapshot for full response metadata. The installed command points at a
persistent `codeburn` binary from PATH rather than a local build artifact, and
running `codeburn antigravity-hook install` again repairs older CodeBurn-owned
statusLine commands that used stale absolute paths. Remove it with `codeburn
antigravity-hook uninstall`; if `--force` replaced an existing statusLine
command, uninstall restores that previous command.

## Storage format

Protobuf and SQLite.

### SQLite `.db` Files
Native Antigravity Desktop, IDE, and CLI sessions store structured state in SQLite databases under `~/.gemini/<app>/conversations/<id>.db`:

1. **`gen_metadata` (Model Generations)**:
   - Each row represents a completed LLM completion turn.
   - `data` BLOB Protobuf:
     - **Field 1 (`ChatModel`)**: Token usage (`Field 4`, see Accuracy), model config id (`Field 19`, e.g. `gemini-pro-default`), key/value metadata including `model_enum` (`Field 20`), display name (`Field 21`, absent in the standalone app), and generation timestamp (`Field 9 -> Field 4`).
     - **Field 2 (`stepIndices`)**: Packed varints listing the exact `steps.idx` rows produced during that generation turn.
     - **Field 4**: Generation UUID used for deduplication (`<cascadeId>:<responseId>`).
2. **`steps` (Execution Steps & Tools)**:
   - Monotonic step records (`idx`, `step_type`, `status`, `metadata`).
   - `metadata` BLOB Protobuf:
     - **Field 4 (`ToolCallMetadata`)**: Contains `call_id` (Field 1), canonical `tool_name` (Field 2), and `argumentsJson` (Field 3).
     - Standard tool calls are mapped directly:
       - Edit tools (`edit_file`, `replace_file_content`, `multi_replace_file_content`, `sed_file`) are listed as `Edit`, `write_file` and `write_to_file` as `Write`, `read_file` and `view_file` as `Read`, and `run_command` as `Bash`, so edit turns, retries and one-shot rate count them. The plan list `update_steps` is listed as `TodoWrite`, `search_web` as `WebSearch`, `read_url_content` as `WebFetch` and `invoke_subagent` as `Agent`. Other tools, `manage_task` (background tasks) among them, keep their own names.
       - **Shell commands:** a `run_command` call stores its command line (`CommandLine`) the way a Claude Code shell command is stored, cut at the same length, with the folder it ran in (`Cwd`, cut like a file path) beside it, and its command names count in the shell command breakdown. Its output and any error text are read only to find the commit ids git reported, which are kept; the output and error text themselves are never stored or shown.
       - **Failed steps:** a step of any tool whose `status` is 7, and a shell command whose result records a non-zero exit code or a time-out: in the generic step (`step_payload` #140 → #2 → #6, an Any holding a `RunCommand` with #1 exit code and #2 timed out, or a whole typed `Step` whose `run_command` #28 has #6 exit code and #37 timed out) or in the typed `run_command` step (#28). Status 6 (canceled) and 12 (interrupted) mark a step as stopped.
       - **Lines changed:** an edit or write whose result holds a `FileEdit` adds its diff stats (#4: #1 lines added, #2 removed) to the call's `locAdded` and `locRemoved`.
       - **Step details** kept for the session view, numbers and fixed labels only: each tool step's start (`steps.metadata` #32 `started_at`, else #1 `created_at`) and length (to #8 `completed_at`, only when both #32 and #8 are recorded), a file read's size in bytes (`ReadFile` #2), a command's size as the byte length of the result text its step holds (`step_payload` #140 #2 #1, measured from that text alone), and a failed or stopped step's recorded exit code and cause. Each model call keeps how long its generation ran, from its start to #7 `finished_generating_at` on its first listed step; a tool step's own #7 is never used for the call.
       - `run_command`: populates `bashCommands`.
       - `call_mcp_tool`: extracts `ServerName` and `ToolName` as `mcp__<server>__<tool>`.
       - `read_file` and `view_file`: any argument holding a path ending in `<name>/SKILL.md` names an activated skill.
       - `invoke_subagent`: the helper's `TypeName` or `Role`, from each entry of `Subagents` or from the top level of the arguments.
       - Assistant-to-assistant replies (`send_message`) are explicitly excluded from developer tools.
     - **Turns:** a new turn starts at each user-input step (`step_type` 14, prompt text in `step_payload` #19 #2, else #1, cut to 500 characters; the items list #3 is not read). Every model call, compaction steps included, belongs to the turn of the latest user-input step before its first step, or before its time when it lists no step. Calls before the first user-input step join its turn; a conversation with none is one turn with its first prompt. A call that counts in another conversation (see Accuracy) leaves its turn on its own, and the rest of the turn still counts.
     - **Failed prompts:** in a conversation with at least one call, a prompt whose model call failed without recording tokens (an error-message step, `step_type` 17, follows it before the next prompt and no call does) gets a turn with one call of no tokens and no cost, keyed `failed:<step>`, at the error step's time. Its `failure` is `quota` (error name `RESOURCE_EXHAUSTED` or code 429), `unavailable` (`UNAVAILABLE` or 503) or `API error`, read from the error details (`step_payload` #24 #3: name #2, code #7); the error's message is never read into the cache. Its model is the nearest earlier call's (the first call's when the failed prompt comes first). A conversation whose every prompt failed has no session.
     - **Cancelled runs:** a run the user cancelled (`executor_metadata` #1 = 2) marks its last call `interrupted`: the last generation with the run's execution id (#9 = `gen_metadata` #4), else the generation holding the run's last step (#3). A planner response whose stop reason is client canceled (`step_payload` #20 #12 = 16) marks its own call. Either marks the call only when it ran no tool or its last tool step neither ended (status 3 or 7) nor recorded an exit code: a cancel after a finished command leaves that call as it was.
3. **Concurrency & Lifecycle**:
   - Operates in SQLite WAL mode.
   - Transient database write locks during progressing sessions propagate `SQLITE_BUSY` to allow automatic retry on the next refresh pass.
   - In-flight steps (`status = 2`) settle into subsequent generation records once completed.
   - User-cancelled turns (`status = 7`) commit partial token spend to `gen_metadata`.

For older `.pb` files, cascade and response objects map to `ParsedProviderCall` directly via the language-server RPC.

### Conversation summary store

Each app folder (`antigravity`, `antigravity-cli`) keeps `conversation_summaries.db`, one row per conversation in `conversation_summaries`. A conversation's row is looked up in its own app folder's store first, then in every other app folder discovery reads; the helper lists are searched the same way. Only `conversation_id` is required: a store without `title`, `raw_summary`, `parent_conversation_id` or `battle_id` gives everything its other columns hold. A store is opened read-only and never copied into the cache folder; one that is missing or cannot be read in place reads as absent. Each store is read once per refresh and the helper lists are indexed once per refresh. A title the store gains later reaches the session on the next refresh without the conversation being read again. A parent id is taken only in the shape of a conversation id (letters, digits, `.`, `_`, `-`, at most 128 characters), and a column of another type than expected gives nothing.

Side data (the title, a helper link, the ACP working directory, step times, sizes, changed lines and failure labels) is read apart from the calls: whatever goes wrong while reading it, the conversation keeps every call, token and dollar, and only that piece is missing. A time no date can hold is a missing time.

- **Title:** the `title` column when not empty, else the generated title in `raw_summary` (#1), trimmed and cut to 200 characters like a Claude Code session title. Shown through the same secret masking.
- **Helper link for a conversation CodeBurn cannot read** (a `.pb` file): the row's `parent_conversation_id` (not for a battle-mode arm, `battle_id` set), else the conversation whose `brain/<parent>/.system_generated/subagents/<helper>.json` names it in `conversationId` (with or without `spawnStepIndex`). A readable conversation is linked from its own metadata only.

The session's working directory is the workspace folder its conversation metadata records (#1 #1, else #1 #2, else #7), or the ACP `.meta` `cwd`. A conversation that records neither is placed by its steps: the command working directory its shell steps name most often, else the deepest folder holding every file its edit and write steps name, else every file its read steps name. Paths under `~/.gemini` and the app folders (the tool's brain and artifacts) are passed over; a root, a drive or share root, the home folder or a folder above it is no project, so the next most frequent command folder is taken, then the files; and the folder is kept as recorded (a path starting with `/` read the POSIX way on every system). The project of such a session is taken from the folders its steps name; that folder, like a path found only as text in the metadata, sets the project and never the working directory, and `yield` judges the session from its steps as it judges one with no folder. A `yield` row of such a session carries the project name taken from its steps.

## Accuracy

The usage message is `exa.codeium_common_pb.ModelUsageStats`; field numbers
come from the descriptor embedded in the `language_server` binary and match the
RPC JSON names:

| Field | Name | CodeBurn |
|---|---|---|
| 1 | `model` (enum, e.g. 1016 = `MODEL_PLACEHOLDER_M16`) | not read; the same id comes from the `model_enum` key |
| 2 | `input_tokens` (uncached) | `inputTokens` |
| 3 | `output_tokens` (= 9 + 10) | fills `outputTokens` when 9 and 10 are missing or disagree |
| 4 | `cache_write_tokens` | `cacheCreationInputTokens` |
| 5 | `cache_read_tokens` | `cacheReadInputTokens` |
| 6 | `api_provider` (24 = `API_PROVIDER_GOOGLE_GEMINI`) | ignored |
| 9 | `thinking_output_tokens` | `reasoningTokens`, billed at the output rate |
| 10 | `response_output_tokens` | `outputTokens` |
| 11 | `response_id` | dedup key |

- **Exact:** call count, input, output, thinking and cache-read tokens, from
  both `.db` files and the RPC. Cache read is separate from input (it is often
  larger), so it is priced at the cache-read rate on top of input.
- **Also counted in `.db` files:** failed attempts that were retried (each
  `ChatModel` retry entry with a failure reason adds its tokens to that
  generation), and context-compaction steps (`step_type` 23, usage in the step
  metadata), each as a call of its own. A generation that a fork or battle copy
  holds under the same response id counts once, in the parent conversation,
  and so does a compaction step it copied from before its fork point. A `.pb`
  conversation's call whose response id a `.db` conversation also holds counts
  once, in the `.db`.
- **Estimated:** the model of `.db` calls that carry only a placeholder. The
  standalone app writes `model_enum=MODEL_PLACEHOLDER_M16` and
  `gemini-pro-default`, with no display name. CodeBurn maps the placeholder
  through a small table taken from the app's own `GetAvailableModels` catalog
  (6 Oct 2026, app 2.19.1): `M16` and `M37` are Gemini 3.1 Pro (High), `M36`
  Gemini 3.1 Pro (Low), `M84` Gemini 3.5 Flash (High), `M18` Gemini 3 Flash,
  `M35` Claude Sonnet 4.6, `M26` Claude Opus 4.6 (Thinking). These calls carry
  `costIsEstimated`, because a later app build can repoint a placeholder.
  `.pb` calls resolve the placeholder through the live catalog at parse time
  and are not flagged. Gemini 3.1 Pro prices as `gemini-3.1-pro-preview`:
  $2/M input, $12/M output, $0.20/M cache read, and $4/$18/$0.40 per request
  whose prompt (input + cache read) reaches 200,000 tokens. Google's rule is
  "over 200k", so a prompt of exactly 200,000 gets the higher rate one token
  early; the shared threshold check uses `>=` for every tiered provider.
- **Timestamps:** `ChatStartMetadata.created_at` when present. Standalone-app
  rows leave it out; they take the time of the generation's first step
  (`steps.metadata` #1), which equals `created_at` to the second wherever both
  exist. The file mtime is the last resort.
- A placeholder that is in neither the table nor the live catalog stays
  unpriced and shows as `$0` under `codeburn models --unpriced`.

## Session view

`codeburn sessions --id <id> --why` and the desktop Sessions view open an Antigravity session from CodeBurn's stored session data, read through `src/providers/antigravity-session-why.ts`; only the Antigravity part of the session cache is loaded. A session the cache does not hold (not refreshed yet, held unpublished by the desktop's background process, or stored under another spelling of `CODEBURN_CACHE_DIR`, which the stored copy's fingerprint records as spelled) is read in memory the way a refresh of Antigravity serves it: stored conversations from the store, the rest from their files, so a fork's copied calls count in its parent exactly as in the list. A cache folder in an older layout is never migrated by the view; it reads as empty and the session is read in memory. Nothing is written to the session cache or the results cache either way, and a conversation SQLite can only read through a copy in the cache folder is not read for the view. Tool names, file paths and shell commands pass through the same secret masking as Claude Code step labels.

- **Totals** are the stored session's calls, so cost, tokens and the model split match `codeburn sessions`.
- **Turns** are the stored turns with their stored prompt (at most 500 characters). Each model call is a step with its cost, tokens, model and time; its tools follow it in order under their common names, with the file an edit, write or read touched, or a shell step's command shown as the Claude Code view shows one (its label and `detail.command`, masked). Tool output and error text are never shown.
- **Times:** a model step runs from its call's start to the end of its generation (`finished_generating_at` of the generation's first step, only when that step is the model's own response), a tool step from its recorded start for its recorded length; a time that was not recorded, lies before the turn's start or more than a day after its last call counts as not recorded and gives the step no length (`end = start`, never a negative start). Units are not guessed: a time written in milliseconds lands thousands of years away and is dropped by that rule. A turn's wall time runs to its last step's end, and a helper's span to the end of its last step. An idle gap or slow call is reported only when every time it uses was recorded.
- **Failed and stopped** steps are marked one by one, with `error.exitCode` the recorded exit code (or null) and `error.cause` one of a fixed list: `non-zero exit`, `timed out`, `step error` (status 7), `canceled` (status 6), `interrupted` (status 12). No text from the file is stored or shown.
- **Result size:** a file read's `resultChars` is the size in bytes its result recorded, and a command's the byte length of the result text its step holds; other steps show 0.
- **Failed prompts:** a prompt whose only call failed is a turn with its prompt and one model step of no tokens and no cost, whose `failure` holds the cause. A step of no cost leaves the median, costly-prompt and time findings as they are.
- **Compactions** are listed under their turn and counted once, as their own model step.
- **Helpers** that name this conversation as their parent are listed under the prompt they started in, with their own steps, built like the parent's, and the cost, calls and tool calls those steps add up to. A helper's own view names its parent in `parentId`.
- **Findings:** costly prompts, tool-heavy prompts, re-reading, helpers, idle gaps and slow model calls. Idle gaps are not produced in a prompt that ran a helper, whose wait is not a recorded step. Failed steps, carried results and starting context need error text, result text or the cache-write split, which are not stored, so they are not produced.

## Caching

Custom file cache at `$CODEBURN_CACHE_DIR/antigravity-results.v<n>.json` (defaults to `~/.cache/codeburn/`), where `<n>` is the reader's current cache version. The unsuffixed `antigravity-results.json` is left for older binaries; a matching-version copy is adopted once and never overwritten. The cache is also used as the data source when the RPC endpoint is unavailable, not just as an optimization. Bumping the cache version forces a recompute.

## Deduplication

Per `<cascadeId>:<responseId>` for RPC data. The status line fallback collapses
repeated identical usage snapshots, ignores singleton intermediate snapshots
when a later stabilized usage total is observed for the same conversation, and
uses positive deltas for monotonic snapshots so cumulative counters are not
double-counted.

## Quirks

- **`.pb` conversations need the live process.** `.db` conversations are read straight from SQLite; `.pb` ones only through the RPC, so with Antigravity closed they come from the results cache. After a cache-version bump, a `.pb` cascade missing from the new file is served from the newest older version's file that can be read and holds it, however many versions back (stored with `mtimeMs: -1`), until a run with Antigravity open re-fetches it. Only the call's usage, model, cost, time, keys, first prompt and project are carried, never tool calls or command text an older file may hold.
- `~/.gemini/antigravity-backup` is not scanned. On the machine checked it held only a copy of a conversation also under `antigravity` and `antigravity-ide`, which the cascade-id dedup would drop anyway.
- **Antigravity CLI has a shorter capture window than the desktop app.** `agy`
  exposes its language server only while the CLI session is active. The status
  line hook closes that gap for future sessions; older CLI `.pb` files still
  cannot be priced exactly unless an RPC snapshot was captured.
- The 16 MB cap on RPC responses is necessary because individual cascades can balloon. Raising it risks OOM on the user's machine.

## When fixing a bug here

1. Reproducing the full provider path requires Antigravity running locally.
   The unit tests cover process flag parsing and wrapped/unwrapped RPC response
   extraction, but they do not stand up a live Antigravity RPC endpoint.
2. Before any change, capture a sample protobuf response (anonymized) so future regressions can be tested against a recording.
3. If the bug is "no data after Antigravity update", the protobuf schema may have shifted. The parser's response handling is the place to look.
4. If the bug is "stale data", check whether the RPC is reachable; the cache fallback can mask connectivity issues.
