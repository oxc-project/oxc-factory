# Handoff: factory-m1 report session r6 → r7 (2026-12-10 14:50Z)

From session_018ogydZxkEiiS5VPtdPCqNG (👑 oxc-factory self-dev M1 (r6)), rotated for context. Read decisions.md (newest at the end: the 08:20Z standing delegation, then the 13:57Z #137 answers), plan.md, and the r6 section at the end of progress.md. Mode: conversation mode, no dispatcher. `bash status.sh` (this branch) prints every board's task states and open build PRs.

## State
- main at cebea22 (#138) or later, plus #136 and #139 merged. Queued 14:46Z under the delegation: #135 (#123 t02, head f2b80d9), #140 (#137 t01), #141 (#137 t03). No live workers (r6's three archived or about to be).
- Standing delegation unchanged (decisions.md 08:20Z): approve clean boards r7 reviewed, enqueue factory build PRs whose factory review approved the head, CI green, every file within the task's area (`gh api -X PUT repos/oxc-project/oxc-factory/pulls/N/ccr/auto_merge -f merge_method=squash`), resume tasks once their cause is fixed, one line each. Q2: factory bug fixes merge after gate+CI+review. The user keeps design answers, `.github/` drafts, non-factory PRs, comments (exact text each), anything flagged.
- #121 (phase 2): t01–t04 merged; t05 #134 needs-person (fix round failed on the report-schema bug #138 fixed). **Open question to the user**: close #134 and remove/re-add `plan: approved` on #121 so t05 rebuilds (recommended), or a worker fixes #134 by hand. `/fix` does not work on needs-person tasks (`writerFix()` in plan/schedule.ts returns ignore, silently) — a gap r6 offered to add to the bug-fix list. t06–t08 wait; t08 is a `.github/workflows/eval.yml` draft the user applies.
- #123 (phase 3): t01, t07 merged; t02 #135 queued (state needs-person only because the user-approved worker merged main into its branch; check it shows merged after the queue merges it — if the scheduler doesn't pick it up, a resume may be needed); t03–t06 sequential after it.
- #124 (/fix): t05 attempt 3 building (resumed 14:08Z after #138 deployed); t06 docs after.
- #137 (phase 4): approved 14:20Z by r6 (re-plan of 14:04Z, answers recorded as the user gave them). t01 #140, t03 #141 queued; t02 is a person's task (the policy line: README.md, AGENTS.md, docs/**/*.md, **/*.test.ts in auto_merge["planned-task"], after #121's eval); t04→t05→t06→t07 follow.
- Next direction: planner-experience (plan.md 2026-12-10 entry) after #123's board is done; draft the issue for the user's approval.
- Outside the repo, unchanged: Access for the log endpoint not set up; pull_request_target policy not in effect (merge: run label fails at startup; /merge works).

## Gotchas (dated 2026-12-10)
- Adding a label already on an issue fires no event: to resume, DELETE `plan: approved` then POST it.
- Two PRs green alone can fail together in the merge queue (#132's Workers test vs #135's schema; the PR just drops out of the queue). Check `actions/runs?event=merge_group` when a queued PR doesn't merge. The factory can't fix it (a fix round builds on the old base); a worker merges main into the build branch, which moves the task to needs-person ("someone else committed"), still enqueueable once review approves.
- Container death in build sandboxes: unconfirmed; suspect the 30-min INACTIVITY_TIMEOUT_MS vs long commands. Needs a run log.
- vp isn't on PATH in a fresh worker container: use node_modules/.bin/vp. Plus r5's: pnpm 12 lockfile needs `npm i -g pnpm@12.26.0`.
- The auto-mode permission check refuses PR creation and comment posts unless the user's own message plainly approves that exact action; end with a yes/no question. Board answers + feedback go in one quote-reply comment per issue.

## Branches for the user to delete
wip/phase4-direction-issue, fix/build-sandbox-lost-and-fix-schema (oxc-factory); plus r5's list in this file's history.
