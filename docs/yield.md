# Track what shipped

```bash
codeburn yield                  # last 7 days (default)
codeburn yield -p today         # today only
codeburn yield -p 30days        # last 30 days
codeburn yield -p month         # this calendar month
codeburn yield --format json    # productive/reverted/abandoned/ambiguous/untracked spend as JSON
```

Did the spend actually ship? `codeburn yield` correlates AI sessions with git commits by timestamp:

| Category | Meaning |
|----------|---------|
| Productive | Work from this session reached main |
| Reverted | Work reached main and was later reverted |
| Abandoned | No commits near the session, or commits that never reached main |
| Ambiguous | Session ran parallel to another and its window's commits were attributed to the tighter one |
| Untracked | No git history to check: the session has no repository of its own, or its repository has no commits at all. Not judged, and not counted as abandoned |

Attribution is timestamp-window based (heuristic): each commit is credited to at most one session, the tightest window containing it. Commits reachable only from reflogs count too, so a branch deleted after its merge is still seen. The JSON report carries `methodology: "timestamp-window"`.

"Main" is the local default branch together with its remote-tracking ref as it exists locally (`origin/main`, say), so pushed work counts even when your local main is behind. `yield` never fetches. A commit reached main when it is an ancestor of either, and also when it shipped under another commit:

- a main commit has the same patch (cherry-pick or rebase);
- a main commit made after it has exactly its tree (a squash merge of one commit);
- a local or remote-tracking branch containing it has a tip whose tree is on a main commit made after that tip (a squash merge of the whole branch).

A tree that matches an older main commit does not count: restoring an earlier state is not shipping. Only main commits from a day before the period to 30 days after it are read for these checks. When the main commit that carried the work was later reverted, the session is reverted. A session the window heuristics leave as abandoned or ambiguous is also rescued to productive when a branch it was observed on carries commits of its own, its tip's tree is on a main commit made after the tip, and one of those commits falls inside the session's window. That needs branch metadata in the session logs, which Claude Code records and most other providers do not.

A subagent is judged with its family: the parent session and all its subagents, linked by the parent id the provider recorded (Claude Code and Kimi Code record it). The family is judged on every commit attributed to any member, and each member gets that category; cost and session counts stay per session, and `commitCount` is the session's own. Subagents whose parent has no spend in the period still form one family with their siblings. A family is untracked only when no member has a repository with history.

A session is checked against the git repository of its own project folder and nothing else. When git finds no repository there, the session is untracked, whichever directory you run `codeburn yield` from; results are the same from any directory. That covers a folder that is not a repository, a provider that records no folder, and cases where git could not look: the folder was deleted or moved, git is not installed or failed, or permission was denied. A repository with commits, none in the session's window, still makes the session abandoned.

Known limit: a commit no ref or reflog can reach any more (worktree removed, branch force-deleted and its reflog expired) cannot be found, so its session stays abandoned.
