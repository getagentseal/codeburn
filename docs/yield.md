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

Attribution is timestamp-window based (heuristic): among the sessions whose own folder is in one repository, each commit is credited to at most one, the tightest window containing it. A session judged where it worked (see below) can be credited with a commit that one of those sessions also holds. Commits reachable only from reflogs count too, so a branch deleted after its merge is still seen. `codeburn sync push --attribution` sends only commits a branch or tag reaches, never reflog-only commits or any credit found where a session worked; its merged and reverted flags use the same checks as `yield`. The JSON report carries `methodology: "timestamp-window"`.

"Main" is the local default branch together with its remote-tracking ref as it exists locally (`origin/main`, say), so pushed work counts even when your local main is behind. `yield` never runs `git fetch`, and it switches off git's on-demand fetching (see the last paragraph). A commit reached main when it is an ancestor of either, and also when it shipped under another commit:

- a main commit made at or after it that shares its author time, its subject, or its set of changed paths has the same patch (a cherry-pick, a rebase, or a one-commit pull request squash-merged after main moved; a subject or path set that more than 20 main commits share, among main commits from a day before the period to 30 days after it, is compared with its 20 newest occurrences only);
- a main commit made after it has exactly its tree (a squash merge of one commit);
- a local or remote-tracking branch containing it has a tip whose tree is on a main commit made after that tip (a squash merge of the whole branch).

A patch or tree that matches an older main commit does not count: re-applying or restoring an earlier state is not shipping. Only main commits from a day before the period to 30 days after it are read for these checks. When the main commit that carried the work was later reverted, the session is reverted. A session the window heuristics leave as abandoned or ambiguous is also rescued to productive when a branch it was observed on carries commits of its own, its tip's tree is on a main commit made after the tip, and one of those commits falls inside the session's window. That needs branch metadata in the session logs, which Claude Code records and most other providers do not.

A subagent belongs to a family: the parent session and its subagents, linked by the parent id the provider recorded (Claude Code and Kimi Code record it). Subagents whose parent has no spend in the period still form one family with their siblings. A member with commits of its own is judged on them alone, so a family that shipped never makes a member's unshipped work productive. A member with no commits of its own takes the verdict of the family's commits in its own repository, if there are none, it is judged alone. A member with no repository with history and no place of work (see below) has nowhere to be judged: the family's root session, which orchestrated the work, takes the verdict of all the family's commits, including those credited to its subagents where they worked; a subagent stays untracked, since nothing shows what it worked on. Losing a commit to another member of the family never makes a session ambiguous; losing one to a session outside the family does. Cost, session counts and `commitCount` stay per session.

A session is checked against the git repository of its own project folder, never against the directory you run `codeburn yield` from; results are the same from any directory. When that folder has no history to check (no repository, or a repository with no commits), the session is judged where it worked instead: the repository most of its own tool calls point at, counting the files it read, edited or wrote and the directory of each git command it ran (`git -C <dir>`, or `cd <dir> && git ...`), one vote per tool call. There it is credited only with commits it has evidence for, and each commit goes to at most one such session. By its commit command: the nearest commit made within 10 minutes after a `git commit -m` it ran there whose subject equals that message's subject (a plain `-m` or the `-m "$(cat <<'EOF' ... EOF)"` form); when several sessions ran such a command, the commit goes to the one whose call came nearest before it. A commit command whose recorded result is an error or an interruption is not evidence, when it is the only tool in that step and nothing follows the commit in the command. By its edits (a file it only read is never evidence): a commit inside its window at least half of whose changed paths are files it edited there (every path the commit touches counts, a deleted file included and a rename as both its old and its new path), unless a commit command already gave that commit to a session; it goes to the session that edited the largest share of its paths, and to no one on a tie. Timing alone is never evidence. With credited commits it is judged on them; without, it takes the verdict of its family's commits in that repository, and otherwise stays untracked: a missing link is never called abandoned. A session whose folder has history is never judged elsewhere, and nothing about this reaches `codeburn sync`. When git finds no repository and no place of work, the session is untracked. That covers a folder that is not a repository, a provider that records no folder, and cases where git could not look: the folder was deleted or moved, git is not installed or failed, or permission was denied. A repository with commits, none in the session's window, still makes the session abandoned.

Known limit: a commit no ref or reflog can reach any more (worktree removed, branch force-deleted and its reflog expired) cannot be found, so its session stays abandoned.

When git fails while listing a repository's commits or trees (a damaged repository, say), that repository's sessions are untracked rather than guessed abandoned or productive.

Known limits, accepted: a family's root session with nowhere of its own to be judged is productive when any commit of its family shipped. In a repository with history, the time window can still credit a session with a commit someone else made inside that window. A desktop app older than the `untracked` category shows a split that does not reach 100%, because it leaves that bucket out.

Every git command `yield` runs only reads. Each runs with lazy fetching of missing objects switched off (`GIT_NO_LAZY_FETCH=1`, honoured by git 2.44 and later), with no prompt, no optional lock writes and no signature program, and with any `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_COMMON_DIR` or `GIT_ALTERNATE_OBJECT_DIRECTORIES` from your environment removed. Because older git ignores that switch, a repository that is a partial clone (a promisor remote, or `extensions.partialClone` set) never gets the reads that need trees or blobs: there, matching a copied commit by its patch, crediting by edited files and searching unreachable commits are skipped, and every other rule still applies.
