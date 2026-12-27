# Drill-through: from aggregates to the sessions behind them

CodeBurn Desktop can open what a chart is made of (a project, a branch, a work
folder, a model, a kind of work, a pull request) as a session list that explains
exactly what composes it, without losing your place.

## Using it

- **Click a day** in the Overview's chart to look at that day alone.
- **Click a name** on Breakdown and choose *See its sessions*. A **pull
  request** opens its sessions from Pull requests.
- **Click a session** in any list to open its page, matched by provider + id, so
  a duplicate id or title under another provider never opens the wrong one.
- While you look at a selection, choosing something else **adds** to it: values
  of one kind union (two models), different kinds intersect (branch AND model).

## Reading the numbers

The cost of the list counts only what you chose: a session that spent $100
overall but only $20 on the selected model adds $20. The page also says what
these sessions cost in full, so the two can never be confused.

Pull requests keep the by-PR report's attribution semantics: turns split
across a multi-PR set contribute their share to each, so PR rows are not an
exclusive partition. A session's spend that is tied to no selected PR is
labeled "Not tied to a specific PR". When older transcripts cannot be
attributed per turn, the rows carry the by-PR report's `~` even-split marker.

Sessions that cannot be attributed to the selection (no per-turn detail
survived for them) are left out, and the page says how many, instead of being
silently dropped or zero-valued.
The same disclosure applies to ambiguous session identities and old cached
reports without per-model usage when a model filter is active.

Days follow each call's timestamp, so a turn crossing midnight contributes to
both days. Model filters use the model's actual calls and tokens, independently
of its cost; free models retain their usage. Supplementary accounting retains
cost and tokens without adding requests.

## Session page, history, and focus

- A session opens as a page of its own: its prompts with their steps, models,
  time and cost, and the reasons for what it cost. PR URLs open outside the app.
- The ‹ / › buttons (or `⌘[` / `⌘]` on macOS, `Alt+←` / `Alt+→` elsewhere)
  walk the in-app history, and Back returns you to where you were.
- Reloading the app restores the last position.

## Data path

The renderer stays a pure view over CLI JSON. The drill-through report is
`codeburn sessions --format json --contributions` — the same session rows and
the same `--project`/`--exclude`/`--provider` filtering semantics as the plain
report, plus per-session `contributions.segments` (call-day slices with
category, git branch, model costs and usage, and active PR set) and canonical identities
(`projectId`, `provider`, `sessionId`). Transcripts never cross the IPC
boundary; the report is fetched only while a selection is active, and every
chip combination is computed client-side over the full fetched population.
With `--id <id>` it answers with that one session.

Session rows name what they can be found by: `branches`, `place` (the project
as the Overview names it) and `opening` (the first prompt somebody typed,
secrets hidden) for a session without a title.
