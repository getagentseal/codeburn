# Spend by branch and worktree

The Breakdown page in CodeBurn Desktop splits the cost by **Branch** and by
**Work folder**. Click a branch to see its projects, models and kinds of work, or
to open the sessions behind it. `codeburn spend` gives the same in full.

## What the report knows of each branch

- **Cost** attributed turn by turn. A session that switched branches mid-way
  (for example `feat/auth` → `fix/parser`) contributes each turn's cost to the
  branch that was active when it happened — the same session appears on both
  rows with its own slice, never the whole cost twice.
- **Calls** (behavioral requests) and **tokens per component** (input, output,
  reasoning, cache read, cache write) summed from the same turns.
- **Distinct sessions** and the **activity window** (first–last attributed call
  in the selected range).
- The **recorded worktrees** (from the session's provider-recorded working
  directory — the worktree path itself, not today's checkout) and each
  session's contribution.

## Coverage (the fine print, kept visible)

Not every tool records the branch of a turn. The report therefore splits the
project's spend:

- **On branches** — spend attributed to named branches.
- **Unknown, before first branch** — spend inside a branch-bearing session that
  happened before its first recorded branch. A branch set before the selected
  range still carries forward into the range; only spend that genuinely
  predates every recorded branch lands here. It is *Unknown*, never relabeled
  as `main`.
- **No branch data** — spend from sessions that never recorded a branch.
  Listed with the providers and session count.

A session on several branch rows counts **once** in the distinct-session total
(rows overlap; they are not summed). Costs do reconcile: known + unknown +
no-branch-data equals the project's total in-range spend.

The page respects the days and filters selected at the top of the window. A
branch is shown with its project, so two projects that both have a `main` never
merge.

## CLI

The same report is available from the terminal:

```bash
codeburn spend --format branch-json                 # whole period default
codeburn spend --format branch-json --period week --provider claude
codeburn spend --format branch-json --from 2026-07-01 --to 2026-07-11 --project alpha
```

The JSON carries `projects[]` (canonical project id, branch rows, per-session
contributions, worktree evidence, coverage) and `totals` (identity-based
distinct sessions plus the same coverage split). It reuses the `--project` /
`--exclude` filtering introduced for the CLI in #1285.
