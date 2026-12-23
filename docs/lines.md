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

One month alone gives the same numbers as its row in the year. The commits of all 12 months are read either way, so it also takes as long.

**Which commits.** The commits `codeburn yield` credits to a session, by the same rules and with the same evidence ([Track what shipped](yield.md)), as far as they are yours. A commit is yours when a session's own record names it (`recorded` and `confirmed` in the JSON), whoever its author is, or when you are its author. You are who git would name as the author of a new commit in that repository or in one of its work trees: `author.*` and `user.*` in its config, the environment, and the `.mailmap` file on main. The address decides, not the name. When git can't say who you are, only recorded commits count. Your own commits under another address, such as edits made on GitHub's website, are left out until a line in `.mailmap` ties that address to you:

```
Ana Reyes <ana@example.com> <12345+ana@users.noreply.github.com>
```

A commit you made by hand while a session ran can still be among them. The JSON gives commits and lines for each kind of evidence in `byEvidence`; the text names the share that rests on time alone.

**Work of several people.** Of a squash you get the lines of your own commits, as long as git still has the branch, if only in its reflog. When it has not, a squash made on GitHub that names another person in a `Co-authored-by` line is left out as a whole. One that names nobody else counts with everything in it, since nothing shows that others took part. Coding agents named there are not people.

**Which lines.** The lines a commit added, counted when the commit is on main. A line is still there when `git blame -w` on main gives it to that commit. So:

- A line that was changed, removed or moved to another file no longer counts. A renamed or moved file keeps its lines, also when it moved to a folder that is left out below. Changes in indentation and line endings are ignored on both sides; a line that was wrapped or reformatted in any other way counts as changed.
- Work merged under another commit (a squash, a rebase, a cherry-pick) is found the way `yield` finds it, and each line is given back to the branch commit that wrote it, also when one branch was built on another. Lines a branch rewrote before its merge count as written and as gone. This looks further than `yield` does: however long after the commit the merge came, also through a branch that was deleted since, as long as git's reflog has it (90 days, unless told otherwise), that others have commits on, or that went on after its merge. With git 2.40 or newer it is also found when main had changed the same files, by merging the branch again: when git makes of it exactly what main has, that was its squash. An older git compares the lines both added, and finds it only when one file gained ten or more. So a session can read "not merged yet" in `yield` while its lines count here. A squash that was edited by hand is not found.
- Lines that main already had before a branch took them over stay with the commit that wrote them first. This goes by the dates in git, so a wrong clock can give them to the other one.
- Lines that were reverted are gone, and there again once the revert is reverted or the branch is squashed or merged again. A revert writes nothing: what it puts back belongs to whoever wrote it, also when the file was renamed in between, as long as its message has git's "This reverts commit" with the full id and it changed nothing else. An edited one, or one whose message names only a pull request, counts as new work of whoever made it.
- Copies count once: a branch commit and the squash that carried it, the versions of a commit that was amended or rebased, the same commit in two clones, the same work in a clone with a rewritten history, a change main has twice from a cherry-pick and a merge. The same change made in two projects within the same second also counts once. Clones are read together: what one of them knows, such as a branch the others never had, holds for all, and the one whose main moved last decides what is still there. When the local and the remote main differ, the one with more commits of its own is read first.
- Merge commits have no lines of their own.
- A branch that was squashed and later merged as well can still be counted wrong. If you made the squash and a colleague wrote the branch, its lines count as yours. If one of its files was renamed on main in between, main has that file twice, and some of its lines can be missing from what is still there.

**What is left out of both numbers.** The report lists:

- commits that aren't known to be yours: made while a session ran or in files it edited, such as a colleague's you pulled, or in a squash of which your part is counted. Merges are not listed;
- squashes that several people wrote, when git no longer shows whose line is whose;
- commits that added no lines that count: they only removed lines, or changed only files that are left out;
- commits that are not on main yet, with their lines. What is in the stash or in a git note is not a commit of a branch, so it is not listed;
- commits that no branch has any more and that were not found on main, such as those of a branch that was given up, or edited by hand while it was squashed and then deleted. One that was amended or rebased is not listed, since the new one counts for it. Git shows that by the time the commit was written, or by its reflog;
- lines in lock files, copied-in packages (`node_modules`, `vendor`, `third_party`, `dist` and the like), generated files (`*.min.js`, `*.pb.go`, `*.generated.*`, snapshots, whatever `.gitattributes` marks as `linguist-generated`, `linguist-vendored`, `-diff` or Git LFS), and files that gained more than 10,000 lines in one commit. Binary files, symbolic links and submodules have no lines;
- files git could not follow, such as a name that is not UTF-8 or one that takes longer than a minute;
- commits in a repository with no main branch, in a partial clone, or in one git can't read; commits that are gone, alone or with their repository; and the oldest commit of a shallow clone, which looks as if it had added every file;
- projects not reached in the time limit: four minutes for all of them, after the commits are found. Projects with the latest work are read first, and a project is read whole or not at all;
- sessions that changed files but whose commits can't be named.

**Old sessions.** Tools delete old sessions (Claude Code after 30 days, unless told otherwise). Each run keeps which commits it credited, in `line-credits.v2.json` in CodeBurn's cache folder: commit id, time, evidence, whether you were its author, tool, session id, project and folder, never code. Later runs use it for sessions that are gone, for up to 800 days, also when another session ran at the same time as the commit and has weaker evidence for it. A session that still exists is judged anew each time, except while its repository is away or can't be read. A commit that was yours when it was found stays yours when your address in git changes.

**Git is only read.** Nothing is fetched, checked out or written in a repository, no program its config names is started, and nothing leaves the computer. Blames, patches and trial merges run over the repository's objects from an empty temporary folder, so none of its config, hooks, text converters, attribute drivers or index is used, and what git makes for a trial merge stays in that folder. The folder is removed at the end, also when the command is stopped. The commits are found by the same git calls as in `yield`.

In the JSON, `points` are the days main was read for (the end of each month, then today) and each month's `present` has one number for each of them.
