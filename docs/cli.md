# Command reference

Every CodeBurn command and keyboard shortcut, plus the report-focused flags for filtering, JSON output, and diagnosing detection.

Run `codeburn` for the dashboard, or use a subcommand below. Most commands also accept `--provider`, `--project` / `--exclude`, and a period flag (`-p today|week|30days|month|all|lifetime`).

**Dashboard & reports**

| Command | What it does |
|---------|--------------|
| `codeburn` | Interactive dashboard, today (falls back to the last 7 days when today is empty) |
| `codeburn today` | Today's usage |
| `codeburn month` | This calendar month's usage |
| `codeburn overview` | Plain-text monthly summary, copy-pasteable (`--no-color`, `--from`/`--to`) |
| `codeburn report -p 30days` | Rolling 30-day window |
| `codeburn report -p all` | Every recorded session |
| `codeburn report --from 2026-04-01 --to 2026-04-10` | An exact date range |
| `codeburn report --format json` | Full dashboard data as JSON, printed to stdout |
| `codeburn recap` | Your year with AI as a card, a short film and a ready-made post, in the browser. Nothing is uploaded, and no project, session title or prompt is in it |
| `codeburn recap --scope combined` | Adds reachable paired computers' shared daily history. Coverage is limited to the days each peer retains and shares. Unlisted model calls count as Others. Days and model calls include peers. Session, tool and edit highlights come from this computer only. |
| `codeburn recap -p 30days` | The same for the last 30 days (also what you get while your history is shorter than a month) |
| `codeburn report --refresh 60` | Auto-refresh every 60s (the minimum and default; `--refresh 0` disables) |

**Status & export**

| Command | What it does |
|---------|--------------|
| `codeburn status` | Compact one-liner: today + month totals |
| `codeburn status --format json` | The same totals as JSON |
| `codeburn export` | CSV covering today, 7 days, and 30 days |
| `codeburn export -f json` | Export as JSON instead of CSV |
| `codeburn export -f json -o <dir>/` | Write the export inside a folder, as `codeburn-export-YYYY-MM-DD.json` |

**Sync (team telemetry)** _preview_

| Command | What it does |
|---------|--------------|
| `codeburn sync setup <url>` | One-time setup: OIDC login via browser, stores token securely |
| `codeburn sync push` | Push unsent usage to remote endpoint (default: last 7 days) |
| `codeburn sync push --since 30d` | Push a larger window |
| `codeburn sync status` | Show endpoint, auth state, last sync time |
| `codeburn sync logout` | Revoke token and remove credentials |
| `codeburn sync reset --confirm` | Clear sent-ledger (re-send all data on next push) |

Sync sends token counts, costs, models, and projects, never prompts or code. This feature is in preview; the protocol may change between releases. See [sync/](sync/) for details.

**Web & devices**

| Command | What it does |
|---------|--------------|
| `codeburn web` | Local browser dashboard with charts (http://localhost:4747) |
| `codeburn share --pair` | Share this device's usage to your other devices (PIN pairing) |
| `codeburn devices add` | Find and pair a nearby device |
| `codeburn devices` | Combined usage totals across your paired devices |

**Analysis**

| Command | What it does |
|---------|--------------|
| `codeburn quota` | Live provider capacity: quota windows for each signed-in coding tool |
| `codeburn quota --format json` | The same capacity readings as JSON |
| `codeburn quota --provider <name>` | One provider only, such as `claude`, `codex` or `antigravity` |
| `codeburn gateway-totals` | Show whether Vercel AI Gateway spend counts toward totals (`include`, `exclude`) |
| `codeburn doctor` | Per-provider detection status: paths probed, sessions found, parse health (`--json`, `--provider`) |
| `codeburn audit` | Per provider-model token source table: where every number comes from |
| `codeburn context` | What fills a session's context window: interactive browser (Claude Code, Codex and Grok Build) |
| `codeburn context <id> --json` | The same context tree, scriptable |
| `codeburn sessions --id <id> --why` | Why one session cost what it did: findings, spend by prompt, and each prompt's model calls and tools (`--format json` for the desktop view). Claude Code sessions are read from their transcript; Antigravity, Copilot, Codex and Grok Build sessions from CodeBurn's stored data, or from their files when not stored yet, without writing to the cache. Grok Build chats also show what their files still hold: each step's input and output, helpers' tasks, goals and what fills the context |
| `codeburn optimize` | Scan for waste and print copy-paste fixes (last 30 days) |
| `codeburn optimize -p week` | Scope the waste scan to the last 7 days |
| `codeburn compare` | Side-by-side model comparison |
| `codeburn yield` | Productive vs reverted, not merged yet or no-commit spend, correlated against git |
| `codeburn yield -p 30days` | Yield analysis for the last 30 days |
| `codeburn --classic` | The previous dashboard |
| `codeburn lines` | How many of the lines your sessions committed are still on main, by the month they were written |

**Fix & control**

| Command | What it does |
|---------|--------------|
| `codeburn optimize --apply` | Interactively apply config-class fixes (`--yes`, `--dry-run`, `--only <ids>`) |
| `codeburn act list` | Every change CodeBurn has applied, newest first |
| `codeburn act undo <id>` | Roll a change back (`--last` for the most recent, `--force` if files drifted) |
| `codeburn act report` | Realized vs estimated savings for applied fixes |
| `codeburn act set-retention <days>` | Set Claude Code transcript retention (`cleanupPeriodDays`) in `settings.json`; journaled, undo with `act undo` |
| `codeburn act clear-retention` | Remove `cleanupPeriodDays`, back to Claude Code's default retention; journaled |
| `codeburn guard install` | Budget-cap hooks for Claude Code (`--global`, `--statusline`) |
| `codeburn guard status` | Show caps, install locations, and flagged projects |
| `codeburn guard allow` | Lift the hard cap for the current session |
| `codeburn mcp` | MCP server (stdio) exposing usage and savings to AI agents |

**Models**

| Command | What it does |
|---------|--------------|
| `codeburn models` | Per-model token + cost table (last 30 days) |
| `codeburn models --by-task` | Break each model into per-task-type rows |
| `codeburn models --by-agent` | Break each model into per-agent rows: which agent drove which model's spend (`(main)` covers non-agent sessions; `--min-cost 0` shows sub-cent agents) |
| `codeburn models --top 10` | Only the 10 most expensive models |
| `codeburn models --unpriced` | Only models with usage that currently price at $0 — the copyable form of the unpriced-models warning. Shows raw model IDs (not friendly names). Per-token gaps go to `model-alias`; subscription / flat-rate SKUs go to `model-flat-rate`. JSON keeps IDs exact |
| `codeburn models --format markdown` | Emit a paste-friendly markdown table |
| `codeburn models --task feature` | Filter to feature-development work |
| `codeburn models --provider claude` | Filter to a single provider |

DeepSeek and GLM/Z.ai rows carry a Peak / Off-peak column when their calls have usable timestamps. The split is a consumption report, not a repricing: both amounts are shares of the stored list-rate cost, so they always add up to the Cost column. DeepSeek peak hours are Mon–Fri 01:00–04:00 and 06:00–10:00 UTC (excluding Chinese public holidays), and their bill discounts off-peak usage to 0.5x. GLM/Z.ai peak hours are Mon–Fri 14:00–18:00 Singapore time, and the 0.5x off-peak discount applies to plan credits. Only first-party routes are split (`dsh` for DeepSeek, `zcode` for Z.ai): the same model reached through a gateway does not carry the vendor discount, and provider-billed costs are left alone.

### In the terminal

`codeburn` opens on today, or on the last 7 days while today is empty. The very first start reads your history once: the last 30 days open first, 6 months and Lifetime follow when they are read. Later starts show today first.

| Key | What it does |
|-----|--------------|
| `w` `i` `s` `e` `l` `o` `c` | Overview, Live, Sessions, Breakdown, Plans, Optimize, Compare |
| Left, Right or `1` to `6` | Today, 7 days, 30 days, This month, 6 months, Lifetime (use `--from` / `--to` for an exact range) |
| `d` | One day. Left and Right then go from day to day |
| `j` `k` or Up, Down | Choose a row. `Enter` opens it, `Esc` or `b` goes back |
| `Tab` | The next panel |
| `Space`, Page Up, Page Down, Home, End, `g`, `G` | Scroll |
| `/` | Find a page, project, model, session or action |
| `p` | One tool, on every page |
| `u` | Cost or tokens |
| `v` | The next tab of a page |
| `x` | Sort the list on Sessions |
| `h` | Hide or show panels |
| `t` | Colors |
| `f` | Apply the chosen fix on Optimize |
| `r` | Read the plan limits again |
| `m` | Mouse on or off. While it is on, hold Shift to select text (Option in iTerm2, Fn in Terminal on a Mac) |
| `?` | All keys |
| `q` | Quit |

Everything can be clicked, and the wheel scrolls the panel under the mouse. The layout follows the size of the window. Colors follow the background of your terminal, and `NO_COLOR=1` turns them off. What is on screen is read again once a minute (`--refresh 0` turns that off).

A session that another one started with a shell command, such as `codex exec` from Claude Code, is its sub session. The list shows the session that started it with `+9 sub sessions` and what all of them cost, and opening it lists each one. Totals do not change. `codeburn sessions --format json` has the id of that session in `startedBy`.

`codeburn --classic` opens the previous dashboard. `today`, `month` and `report` take `--classic` too. A screen reader (`INK_SCREEN_READER=true`) and `TERM=dumb` get it without asking.

## Your month at a glance

```bash
codeburn overview                                    # this month, clean tables
codeburn overview --no-color                         # plain text, ready to paste
codeburn overview --from 2026-06-01 --to 2026-06-15  # any date range
codeburn overview -p all                             # last 6 months
codeburn overview -p lifetime                        # full history (uncapped)
codeburn overview --provider claude                  # one tool only
```

`codeburn overview` prints a copy-pasteable summary of where your AI spend went: totals (cost, tokens, cache hit), a breakdown by tool and by top model, your highest-value days, top projects, a per-day table, and activity and tool usage. Pipe it anywhere (into `pbcopy`, a PR, Slack, or a tweet); color drops automatically when the output is not a terminal, or pass `--no-color`.

```text
CodeBurn  June 2026

Totals
  Cost       $2,795.10
  Tokens     3.49B   in 23.9M / out 20.2M / cache-w 72.5M / cache-r 3.38B
  Calls      14,755   sessions 753
  Cache hit  99.3%

By tool
┌──────────┬───────────┬────────┬───────┐
│ Tool     │      Cost │ Tokens │ Share │
├──────────┼───────────┼────────┼───────┤
│ claude   │ $2,662.37 │  3.34B │   95% │
│ codex    │   $119.12 │ 128.1M │    4% │
└──────────┴───────────┴────────┴───────┘

(plus Top models, Highest-value days, Top projects, a per-day table, By activity, and Tools)
```

## Compare models

```bash
codeburn compare                        # interactive model picker (default: last 6 months)
codeburn compare -p week                # last 7 days
codeburn compare -p today               # today only
codeburn compare --provider claude      # Claude Code sessions only
```

Which model is actually better for *your* work? Press `c` in the dashboard, or run `codeburn compare`. Arrow keys switch periods, `b` to return.

| Section | Metric | What it measures |
|---------|--------|-----------------|
| Performance | One-shot rate | Edits that succeed without retries |
| Performance | Retry rate | Average retries per edit turn |
| Performance | Self-correction | Turns where the model corrected its own mistake |
| Efficiency | Cost per call | Average cost per API call |
| Efficiency | Cost per edit | Average cost per edit turn |
| Efficiency | Output tokens per call | Average output tokens per call |
| Efficiency | Cache hit rate | Proportion of input from cache |

Also compares per-category one-shot rates, delegation rate, planning rate, average tools per turn, and fast mode usage.

## Filtering

```bash
codeburn report --project myapp                  # show only projects matching "myapp"
codeburn report --exclude myapp                  # show everything except "myapp"
codeburn report --exclude myapp --exclude tests  # exclude multiple projects
codeburn month --project api --project web       # include multiple projects
codeburn export --project inventory              # export only "inventory" project data
```

Filter by provider, project, or exact date range. The `--project` and `--exclude` flags work on every reporting command and can be combined with `--provider`. A plain word matches a project's name or path as a case-insensitive substring, so `--project my-company` also covers `my-company-kit` and its worktrees. An absolute path selects that one project and anything inside it, so `--exclude /Users/me/work/my-company` leaves the sibling `/Users/me/work/my-company-kit` alone. A leading `~` is expanded against your home directory, so a quoted `'~/work/my-company'` selects the same project as the path the shell would have expanded. An absolute POSIX path is case-sensitive, the same rule that decides project identity everywhere else (`/Users/me/Vault` and `/Users/me/vault` are two projects); a Windows drive or UNC path folds case. An absolute path that matches no project in the period you asked for is reported on stderr, since it would otherwise leave a total that looks right.

```bash
codeburn report --from 2026-04-01 --to 2026-04-10   # explicit window
codeburn report --from 2026-04-01                    # this date through today
codeburn report --to 2026-04-10                      # the 6 months up to this date
```

Either flag alone is valid. Inverted or malformed dates exit with a clear error. In the TUI, the custom range sets the initial load only; pressing `1` through `6` switches back to predefined periods.

## JSON output

`report`, `today`, and `month` support `--format json` to output the full dashboard data as structured JSON to stdout:

```bash
codeburn report --format json             # 7-day JSON report
codeburn today --format json              # today's data as JSON
codeburn month --format json              # this month as JSON
codeburn report -p 30days --format json   # 30-day window
```

The JSON includes all dashboard panels: overview (cost, calls, sessions, cache hit %), daily breakdown, projects (with `avgCostPerSession`, and `contextTokens` for the first eight: about how many tokens a session there starts with), models with token counts and `tokensPerSecond` (null for tools that do not record it), `coachingNotes`, activities with one-shot rates, core tools, MCP servers, and shell commands. Pipe to `jq` for filtering:

```bash
codeburn report --format json | jq '.projects'
codeburn today --format json | jq '.overview.cost'
```

For lighter output, use `status --format json` (today and month totals only), `optimize --format json` (setup health, findings, and copy-paste fixes), `yield --format json` (spend by outcome: productive, reverted, not merged yet, no commit, ambiguous, untracked), `lines --format json` (lines your sessions committed and how many main still has, by month), or file exports (`export -f json`).

Every dollar says where it came from. Each record in `export -f json` and `records.csv` has a `costBasis`: `recorded` is the tool's own figure, `calculated` is measured tokens at published prices, `estimated` is tokens guessed from content length, `included` is $0 a subscription already paid for, and `unpriced` is $0 for a model with no known price. Sessions and days in the JSON export, `sessions --format json` rows and their `subagents`, and the MCP `get_usage` totals carry `costBasis` as the share of cost that is `recorded`, `calculated` or `estimated`, from 0 to 1, with zero shares left out. Keys like this can be added under the same schema string, so read fields by name.

Since `codeburn.export.v3` the JSON export uses fixed camelCase keys on every row (`period`, `date`, `cost`, `saved`, `apiCalls`, `sessions`, `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `share`, ...), and money keys carry no unit: the values are in the active currency, stated once at the top in `currency.code`. The CSV headers are unchanged. A v2 consumer must rename its keys, for example `Cost (USD)` to `cost` and `API Calls` to `apiCalls`. New keys can still appear under v3.

When a tool deletes a session's transcript, the session's spend stays in every total through the daily cache. The session itself stays in `codeburn sessions` and the per-PR report only when it had PR links (copilot and quickdesk keep theirs for 90 days), and it is marked retained: `sessions --format json` rows carry `retained.since`, the date CodeBurn first found the transcript missing, the table puts `*` after the start time, and `export` adds a `retained` column to records and sessions.

## Diagnosing detection

When a tool shows zero (or a number that looks wrong), `codeburn doctor` explains why. It runs fully offline and read-only, and never writes to caches or config. One exception it only reports: Claude Code deletes transcripts after `cleanupPeriodDays` (default 30 days), so doctor warns when per-session detail will age out — daily totals survive in CodeBurn's cache either way. To keep transcripts, run `codeburn act set-retention 3650`, which writes the key into Claude Code's `settings.json` as a journaled, undoable action (`codeburn act clear-retention` removes it again); doctor itself never makes that edit.

```bash
codeburn doctor                     # every provider, human-readable table
codeburn doctor --provider opencode # diagnose one provider
codeburn doctor --json              # machine-readable, pipe to jq
```

For each provider it shows the exact directories or databases probed (with any env override such as `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, or `OPENCODE_DATA_DIR` and whether the path exists), how many session files were found, how many of a bounded sample parsed cleanly, the cached file count, and a one-line verdict: `OK (n sessions)`, `NOTHING FOUND` with the likely cause (directory missing, override points at an empty dir, or the tool is not installed), or `ERRORS (n parse failures)`. A provider that throws is caught and reported as its own error row, never crashing the rest of the report.

