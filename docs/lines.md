# Lines still on main

```bash
codeburn lines                  # 12 calendar months, this one included
codeburn lines --from 2026-09-01 --to 2026-11-30   # commits of these days only
codeburn lines --provider codex --project api      # one tool, one project
codeburn lines --format json    # the same for scripts
```

Of the lines your sessions committed, how many are still in the project? `codeburn lines` counts them by the month they were written, and says how many of each month main still had at the end of every month since.

```
Written    Commits           Lines   Still on main
2026-10         41           9,120           7,402   81%
2026-11         57          12,655          11,890   93%
Total           98          21,775          19,292   88%
```

**Which commits.** The commits `codeburn yield` credits to a session, by the same rules and with the same evidence ([Track what shipped](yield.md)). A commit that a session made counts with everything in it: when it is the squash of a branch, also what others wrote there, and when it took over somebody's open pull request, that work too as soon as main has it. One that is credited by time alone counts only when its author is you: the name or email git is set to use, or one that a commit a session itself made has. A commit you made by hand while a session ran can still be among them. The JSON gives commits and lines for each kind of evidence in `byEvidence`; the text names the share that rests on time alone.

**Which lines.** The lines a commit added, counted when the commit is on main. A line is still there when `git blame -w` on main gives it to that commit. So:

- A line that was changed, removed or moved to another file no longer counts. A renamed or moved file keeps its lines. Changes in indentation and line endings are ignored on both sides; a line that was wrapped or reformatted in any other way counts as changed.
- Work merged under another commit (a squash, a rebase, a cherry-pick) is found the way `yield` finds it, and each line is given back to the branch commit that wrote it, also when one branch was built on another. Lines a branch rewrote before its merge count as written and as gone. This looks further than `yield` does: however long after the commit the merge came, also through a branch that was deleted since, as long as git's reflog has it (90 days, unless told otherwise), and also when main had changed the lines around it, if it changes at least ten lines of one file. So a session can read "not merged yet" there while its lines count here.
- Lines that main already had before a branch took them over stay with the commit that wrote them first. This goes by the dates in git, so a wrong clock can give them to the other one.
- Lines that were reverted are gone, and there again once the revert is reverted. A revert writes nothing: what it puts back belongs to whoever wrote it, as long as its message has git's "This reverts commit" with the full id and it changed nothing else. An edited one, or one whose message names only a pull request, counts as new work of whoever made it.
- Copies count once: a branch commit and the squash that carried it, a commit amended or rebased before its merge, the same commit in two clones, the same work in a clone with a rewritten history, a change main has twice from a cherry-pick and a merge. When clones differ, the one whose main moved last decides. When the local and the remote main differ, the one with more commits of its own is read first.
- Merge commits have no lines of their own.

**What is left out of both numbers.** What can't be known never counts as removed. The report lists:

- commits that someone else made while a session ran, such as a colleague's you pulled or merged, when only the time ties them to it;
- commits that are not on main yet, with their lines;
- commits that no branch has any more and that were not found on main, such as those of a branch that was given up, or edited by hand while it was squashed and then deleted. One that was amended or rebased is not listed, since the new one counts for it;
- lines in lock files, copied-in packages (`node_modules`, `vendor`, `third_party`, `dist` and the like), generated files (`*.min.js`, `*.pb.go`, `*.generated.*`, snapshots, whatever `.gitattributes` marks as `linguist-generated`, `linguist-vendored`, `-diff` or Git LFS), and files that gained more than 10,000 lines in one commit. Binary files, symbolic links and submodules have no lines;
- files git could not follow, such as a name that is not UTF-8 or one that takes longer than a minute;
- commits in a repository with no main branch, in a partial clone, in a repository or folder that is gone or git can't read, and the oldest commit of a shallow clone, which looks as if it had added every file;
- projects not reached in the time limit: four minutes for all of them, after the commits are found. Projects with the latest work come first, and a project is read whole or not at all;
- sessions that changed files but whose commits can't be named.

**Old sessions.** Tools delete old sessions (Claude Code after 30 days, unless told otherwise). Each run keeps which commits it credited, in `line-credits.v1.json` in CodeBurn's cache folder: commit id, time, tool, project and folder, never code. Later runs use it for sessions that are gone, for up to 800 days. A session that still exists is judged anew each time, except while its repository is away or can't be read.

**Git is only read.** Nothing is fetched, checked out or written, and nothing leaves the computer. Blames and patches run over the repository's objects from an empty temporary folder, so none of its config, hooks, text converters, attribute drivers or index is used. The folder is removed at the end, also when the command is stopped. The commits are found by the same git calls as in `yield`.

In the JSON, `points` are the days main was read for (the end of each month, then today) and each month's `present` has one number for each of them.
