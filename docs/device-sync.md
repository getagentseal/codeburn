# Selective sync for paired computers

The existing live totals continue to work with older computers. Saved history is an additional opt-in feature. For message blocks and analytics, update both computers and explicitly select the new categories on each. Existing grants are unchanged. The source must be running `codeburn share` or the sharing service in the web dashboard. Pair the computers first.

## Desktop

1. On the source, open **Settings → Computers → Sync**. Enable **Send to** for the paired computer, choose categories and save.
2. On the destination, enable **Receive from** for the source, choose categories and save. Only the intersection of those choices can be imported. Review the list of categories actually returned and the last successful import time.
3. Choose **All computers**. Open **Sessions** and select a date range. Search the native list by computer or project. Select a shared session to read authorized messages when available. Choose **This computer** to return to local data.
4. Go to **Settings → Export → Synced usage**, pick a category or **All categories by computer**, then click **Download JSON** to save the selected period. Messages are excluded. The separate local export still supports CSV and JSON.
5. Desktop refreshes recent activity every five minutes and checks for a full import every fifteen minutes, even when minimized. **Refresh** on a report uses quick sync. In **Settings → Computers → Sync**, use **Quick sync** or **Full sync** for a manual update. **Pause** stops both imports while keeping the saved copy. Saving a new receive selection discards the old copy before importing. To remove the copy, turn off reception and save. Changing a sending permission takes effect at the source. A remote offline copy cannot be erased remotely. The next successful pull replaces it with the authorized data.

## Separate schedules

Quick sync refreshes the source computer’s current and previous calendar days. Only daily usage, tool and model totals, task and project breakdowns and edit counts are eligible. Full sync updates the entire authorized history, including late corrections, session and hourly data, quality, Git and optimization reports. Both sides must grant a category. Text still needs separate permission. Upgrade both ends for quick sync.

Each import has a separate lock, completion timestamp and compressed snapshot. A quick refresh never advances the full-history clock. New counters replace matching daily series. Details may lag until the next complete import. A failed transfer keeps the previous completed snapshot unless permissions have been revoked. A missed import is retried at a later check.

For a receiver without Electron, keep `codeburn device-sync watch` running. It starts both jobs and schedules local analysis independently. Stop it with Ctrl+C. It does not install a login service. The source must still be reachable. For a headless source use `codeburn share --always`. When running both the watcher and desktop, they coordinate through the same profile locks.

## CLI

Run `codeburn device-sync status` on each computer to find its paired peers. The sender and receiver use different peer IDs.

```sh
# On the source
codeburn device-sync send "$DESTINATION_ID" usage,sessions,tools,models

# On the destination
codeburn device-sync receive "$SOURCE_ID" usage,sessions,tools,models
codeburn device-sync quick "$SOURCE_ID"
codeburn device-sync pull "$SOURCE_ID"
codeburn device-sync report
codeburn device-sync pause "$SOURCE_ID"
codeburn device-sync resume "$SOURCE_ID"
codeburn device-sync clear "$SOURCE_ID"
```

Omit the ID on pull to refresh all enabled sources. Inspect each result for an error. Use `essential` for usage alone, `advanced` for the first ten categories through `optimize` (including project, branch and PR labels), `complete` for every category including both directions of message text, and `off` to disable. For summaries without labels choose `usage,sessions` explicitly. The legacy `all` still means `advanced`. To sync in the other direction, pair and authorize that direction separately.

| Category | Data |
| --- | --- |
| usage | Per-day calls, costs, savings and token counters |
| sessions | Opaque provider/session identifier, times, per-day calls, costs and tokens. Model, tool and project labels depend on their respective switches |
| models, tools, tasks | Daily breakdown by model, provider or task category |
| projects | Folder labels and daily totals. Linked sessions also carry a path fingerprint to distinguish namesakes |
| branches | Branch names and attributed usage from retained logs |
| pulls | GitHub owner/repository, PR number and attributed cost and calls |
| results | Daily edit counts and first-pass successes |
| optimize | Current top finding identifiers, impact and potential savings |
| hours | Device-local hourly cost, estimated portion and weighted calls from retained logs |
| quality | Edit success, retry, self-correction, cost and work style counters. Model and task names require separate grants. |
| actions | Action counts and associated costs, excluding command arguments |
| observations | Retained per-turn measurements used for comparisons |
| delivery | Pull request activity from retained sessions |
| accounts | Provider-scoped account fingerprints where an identity or source is available. Requires sessions |
| stories | Step times, models, helper references and single-word and repetition flags. Requires sessions, models, actions and hours. No message content |
| git | Monthly commit, line retention and session outcome counts for the last twelve calendar months |
| archive | Monthly optimization scores, finding IDs and potential savings from retained logs |
| prompts, replies | Visible user and assistant messages from supported Claude Code and Codex files. Each direction requires sessions and the corresponding text grant on both devices. |

Project, branch and repository labels may identify customers. Messages can include private code, paths, secrets or quotations from the other role. Secret masking is partial. Copies are compressed, unencrypted and owner-only. Keep the receiving computer secure. System, reasoning and tool blocks are excluded. A missing log cannot be reconstructed. Read a session separately with `codeburn device-sync messages "$SOURCE_ID" "$SESSION_KEY"`. The existing live sharing API has independent aggregate sharing rules.

## Coverage and storage

Only locally sourced activity is sent. Imports never enter the parser's local daily cache. A new pairing has no grants. Transfers use the existing authenticated peer connection. The source compares daily content digests and sends changed days. Removed days disappear on successful replacement. Owner-only snapshot files live in the sharing directory under `sync-v1`. Set `CODEBURN_SHARING_DIR` to isolate the sharing profile for testing.

Repeated imports replace rows. The session summary groups matching IDs and counts a mirrored session day once. Independent aggregate totals remain sums of device reports. There is no reliable way to identify copied usage in aggregate-only history. The overview prefers live measurements and falls back to saved usage when a connection fails. Budgets use the combined daily series when present. Recaps incorporate shared tools, edits and model counts when available. Narrative highlights requiring transcripts remain local.

A retained daily total does not imply retained session logs. Missing details, old account-wide quotas, local diagnoses and recommendations cannot be reconstructed from totals. Date filters use the source computer's calendar days. Reports and exports contain summaries, not a backup of the source workspaces.

Combined views use the daily breakdowns that each device permits. Historical totals may include calls that can no longer be attributed. Project paths may differ across machines. Fingerprints are stable pseudonyms and can reveal repeated activity.

Use `codeburn device-sync summary lifetime` for saved totals including cache tokens, linked sessions and attributed calls. Without a saved usage snapshot the result is `null`. The web combined dashboard and macOS device list distinguish the saved summary from live device totals. For scoped data, run `codeburn device-sync export all "$PROJECT_KEY" "$ACCOUNT_KEY"` using keys from the session rows in the report. Leave the project argument as `all` for an account across projects.

Results and Optimize show monthly histories in interactive charts. Select a month to inspect each computer’s figures. Switch between commits and retained lines in Results, or potential savings and score in Optimize. For Git, a separate count of unique commits is available when every device provides complete fingerprint lists. The count matches exact commit IDs using SHA-256 fingerprints. Rebases may create distinct commits. Fingerprints are stable, and a recipient with repository access can match them to known commits. Retained lines and estimated savings remain per computer. The first Git scan can take several minutes. Desktop and `codeburn share --always` check hourly for enabled monthly reports older than a day. Use `codeburn device-sync maintain` for a manual check, `codeburn device-sync analyze git` or `codeburn device-sync analyze archive` to force a local rebuild, and pull after the rebuild. Missing logs limit coverage. PR timestamps derived from daily records are approximate. File operations, repository inspection and changes to source workspaces stay local.

## Resuming large conversations

The receiver requests gzip over the paired TLS connection and stores compressed snapshots and message blocks. The CLI reports compressed response bytes during the message phase. Each session has a cursor and an ordered digest of the permitted message fragments. A new pull continues a partial transfer after checking the prefix. Appending a message transfers only the new fragments. A rewritten prefix restarts that session. The last complete index stays readable until a replacement is ready. Turning off reception removes the saved and partial copies.

The desktop report reader consumes a sequence of individually compressed frames with at most 1 MiB of raw data per frame. The 16 MiB limit remains for ordinary commands. The assembled report and rendered objects must still fit in memory. The former 1 MB transcript cutoff is gone. Individual requests and Electron pages remain bounded. Use `codeburn device-sync messages "$SOURCE_ID" "$SESSION_KEY:0"` for the first page, then pass the returned `next` cursor after the colon. A message spanning pages has `continued` on its subsequent fragments. The unpaged CLI form assembles the entire conversation in memory.

Enable Hourly activity and Quality metrics on both computers to get the analyses without message text. Hours follow the source computer’s calendar. The recap includes those hourly counts. Missing historical transcripts cannot be recovered from aggregate totals.
