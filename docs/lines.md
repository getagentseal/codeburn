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

One month alone gives the same numbers as its row in the year, and the numbers of all tools or all projects add up to the whole: everything is read either way and only the answer is cut, so a filter also takes as long.

**Which commits.** The commits `codeburn yield` credits to a session, by the same rules and with the same evidence ([Track what shipped](yield.md)), as far as they are yours. A commit is yours when a session's own record names it (`recorded` and `confirmed` in the JSON), whoever its author is, or when you are its author. A recorded commit that has somebody else's name and date is their commit, copied, and not yours. You are who git would name as the author of a new commit in that repository, or in one of its work trees, right now: `author.*` and `user.*` in its config, the environment, and the `.mailmap` file on main. The address decides, not the name, and nothing is kept of who you were in an earlier run. The address of a bot is nobody's. When git can't say who you are, only recorded commits count. Your own commits under another address, such as edits made on GitHub's website, are left out until a line in the `.mailmap` file on main ties that address to you:

```
Ana Reyes <ana@example.com> <12345+ana@users.noreply.github.com>
```

A commit you made by hand while a session ran can still be among them. Lines first added by a commit of yours that no session is credited with are not your sessions': they are left out and listed, also when a session squashes them later. An amended or rebased version of a session's commit stays the session's. The JSON gives commits and lines for each kind of evidence in `byEvidence`; the text names the share that rests on time alone.

**Whose line it is.** All commits git still has are gone through once, oldest first: of every branch, of the reflogs, those earlier runs found, and those of other people whose branch was deleted. A line belongs to whoever added it first. When a commit adds a line that somebody had added to the same file before, on whichever branch, it is that line again and not a new one, so:

- Of a squash, a cherry-pick, a file taken from another branch or a conflict you settled, you get the lines nobody else had written. What a colleague wrote stays theirs, whatever else is in the commit.
- A line counts once, for the first commit of yours that had it: not again for a squash that carries it, a merge, an amended or rebased version, a second clone, or a branch that was squashed into another one. Clones are read together as one project when the main of one is in the history of another's, on this computer and as last fetched. A shallow clone is read alone.
- Lines that were reverted are gone, and there again once the revert is reverted or the branch is merged again. A revert writes nothing.
- A file that is the same as one the project already had has that file's lines, whoever copied it. Lines that leave one file and are in another after the same commit are the same lines, when the block says more than something like `}`. So splitting a file or moving a function writes nothing. A copy with changes made to it in the same commit counts as written by who made it, unless its source was changed in that commit too: to find the source, git would have to compare it with every file of the project.
- A line that says as little as `}` is taken for the same one only when it is where that one last was, when it left another place of the file in the same commit, or when other lines of the same commit came along. Whoever writes such a line where a colleague's once was gets it as "can't be told", and so does whoever puts a second copy of a colleague's lines into the same file. Git can't tell equal lines apart, so of lines like these a few can be put down to the wrong one of your commits, or count as still there because another one like them is.
- When a run saw that a commit has lines that don't count for it, such as work of somebody else, work no session made or a copy made on a branch, it remembers by which commits that showed. Once git has thrown those away, the lines that can't be told apart any more are left out, never counted. A squash whose branch was gone before the first run counts for its author. It is left out when it names somebody else in a `Co-authored-by` line, unless that is you under another address, by `.mailmap`, or a tool.
- A name there is a tool when it has `[bot]` in it or in its address, when the address is `noreply@` something, or when it is the name of a tool CodeBurn reads and either nobody commits under that address or its domain bears the name too (`cursoragent@cursor.com`). Any other name is taken for a person, so a tool CodeBurn doesn't know gets the commit left out.

**Which lines are there.** A line is still there as long as main has it. It ends when it is changed or removed; moved, by anybody, it is the same line.

- A renamed file keeps its lines, also when it moved to a folder that is left out below, and so does one made from another in the same commit, as far as git finds them alike. When it doesn't, because a file was renamed and mostly rewritten in one commit, the lines count as new ones of whoever did that.
- Changes in indentation and line endings are ignored; a line that was wrapped or reformatted in any other way counts as changed, and as written by whoever reformatted it, as in `git blame`.
- Only lines main has had count as written. A line that a branch replaced before it was squashed never was on main.
- Merge commits have no lines of their own: what is typed while a merge is settled is not counted.
- Main is the server's as last fetched, of all clones the one that is furthest along: it has the others in it, or else more commits of its own. The local one takes its place only when it has that in it and goes further, so commits on a local main that went out as a squash don't count twice. What only another main has is listed as not on main yet. Without a server it is the local one, by the same rule.
- This looks further than `yield` does, so a session can read "not merged yet" there while its lines count here.

**What is left out of both numbers.** The report lists:

- commits that aren't known to be yours: made while a session ran or in files it edited, such as a colleague's you pulled, and those whose lines a commit of yours brought to main. Merges are not listed;
- commits that aren't known to be from a session and whose lines a commit of yours brought to main: written by hand, or by an agent nobody ran here;
- commits with other work in them, when git has nothing that shows whose line is whose: they name somebody else as an author too, or an earlier run saw what git has thrown away since;
- commits that added no lines that count: they only removed, moved, copied or brought back lines, or changed only files that are left out;
- commits that are not on main yet, with their lines, each version of one commit once. What is in the stash or in a git note is not a commit of a branch, so it is not listed;
- commits that no branch has any more and none of whose lines were found on main, such as those of a branch that was given up. One that was amended is not listed, since the new one counts for it;
- lines in lock files, copied-in packages (`node_modules`, `vendor`, `third_party`, `dist` and the like), generated files (`*.min.js`, `*.pb.go`, `*.generated.*`, snapshots, whatever `.gitattributes` marks as `linguist-generated`, `linguist-vendored`, `-diff` or Git LFS, the marks with git 2.40 or newer), and files that gained more than 10,000 lines in one commit. Binary files, symbolic links and submodules have no lines;
- lines that can't be told from what somebody else wrote: those of a file git can't compare, and common ones, as described above;
- commits in a repository with no main branch, in a partial clone, or in one git can't read; commits that are gone, alone or with their repository; and the oldest commit of a shallow clone, which looks as if it had added every file;
- projects not reached in the time limit, four minutes for all of them after the commits are found, and those with more lines than fit in memory (several million). Projects with the latest work are read first, and a project is read whole or not at all;
- sessions that changed files but whose commits can't be named.

**Old sessions.** Tools delete old sessions (Claude Code after 30 days, unless told otherwise). Each run keeps which commits it credited, in `line-credits.v4.json` in CodeBurn's cache folder: commit id, time, evidence, tool, session id, project and folder, and the ids of the commits by which it showed that some of its lines don't count; never code. Later runs use it for sessions that are gone, for up to 800 days, also when another session ran at the same time as the commit and has weaker evidence for it. Git deletes old commits as well, about two weeks after nothing names them any more, unless it is told otherwise. For a branch you had checked out that is 30 days after it was deleted, for one that was only fetched it is the next `git fetch --prune`. Until then a squash made from them is still split. After that your own are listed as gone, and what they brought counts only as far as the squash itself is a session's; a squash that was seen to have lines that don't count for it is left out.

**Git is only read.** Nothing is fetched, checked out or written in a repository, no program its config names is started, and nothing leaves the computer. History and files are read over the repository's objects from an empty temporary folder, so none of its config, hooks, text converters, attribute drivers or index is used. The folder is removed at the end, also when the command is stopped. The commits are found by the same git calls as in `yield`.

In the JSON, `points` are the days main was read for (the end of each month, then today) and each month's `present` has one number for each of them.
