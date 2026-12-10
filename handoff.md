# Handoff: factory-m1 report session r5 → r6 (2026-12-10 10:25Z)

From session_018ogydaFPrMLX4ZhvrJs1ew (👑 oxc-factory self-dev M1 (r5)). r6 must be a new top-level session (lineage limit). Read decisions.md (newest at the end: the 08:20Z standing delegation), plan.md, the end of progress.md. Mode: conversation mode, no dispatcher. `bash status.sh` (this branch) prints every board's task states and open build PRs (ci, review on head, auto-merge).

## State
- main at a71009e (#127) or later, plus queued merges. No live worker sessions (all archived).
- Standing delegation (decisions.md 2026-12-10 08:20Z): r6 approves boards it reviewed and finds clean, enqueues factory build PRs whose factory review approved the head, CI green and every file within the task's area (`gh api -X PUT repos/oxc-project/oxc-factory/pulls/N/ccr/auto_merge -f merge_method=squash`; main takes only the merge queue), resumes tasks once their cause is fixed, and reports one line each. The user keeps design answers, `.github/` drafts, non-factory PRs, comments (exact text each), anything flagged.
- #124 (/fix): t01 #125 merged (draft applied), t02 #126 merged, t04 #128 merged, t03 #129 queued 10:20Z; t05 (Workers tests, L), t06 docs remain.
- #121 (phase 2), approved 57e17bd (q1 a `.agents/models.json`, q2 a warn and use the factory's choice): t04 #130 queued; t01 #132 awaiting review; t02, t03, t05–t07 wait; t08 is a `.github/workflows/eval.yml` draft: the user applies it (r5 opened #125 the same way: branch from main, `git apply` the "#### Diff" block, PR, merge via queue on the user's word), then the close-out box is ticked.
- #123 (phase 3), approved 85af155: t01 #131 queued; t02–t06 sequential in plan/; t07 (website board page) can run beside them.
- Next directions: planner-experience direction after #123 (plan.md 2026-12-10 entry: failure notices name the failing schema path; every file a brief names lies in its area). Phase 4 after #121. Draft each issue for the user's approval.
- Outside the repo, unchanged: Access for the log endpoint not set up (the user pastes logs or error JSON in an issue comment); pull_request_target policy not in effect (merge: run label fails at startup; /merge works).

## Gotchas (dated 2026-12-10)
- The status comment's close-out tick from the user's GitHub UI did not save (comment updated_at unchanged); r5 ticked it via PATCH on the user's explicit instruction. Check updated_at after a reported tick.
- A draft comment's implementer summary may hold a diff copy mangled by neutralize() (zero-width space in "fix"); apply only the "#### Diff" block. Factory bug, not yet handed off.
- relay.yml's `contains(..., '/fix')` also matches comments mentioning e.g. `src/fix/`; harmless (routes decide), worth tightening later.
- The auto-mode permission check refuses PR creation and comment edits unless the user's own message in this session plainly approves that exact action; ask with a closing yes/no question.
- Board feedback and quote answers go in one comment per issue (`> Question qN: …` / `> Task tNN: …` blocks), so each issue re-plans once. A quote answer is recorded as "other" text.
- Container: setup-repo's pnpm 10 can't read the pnpm 12 lockfile (`npm i -g pnpm@12.26.0`, then `pnpm install --frozen-lockfile`); use the repo-local vp, not an npm-global vite-plus (Workers tests fail with "reading 'config'").
- The Cloudflare connector reaches the user's personal account, not the factory's; Workflow instances can't be read from sessions.

## Branches for the user to delete
wip/phase2-direction-issue, claude/plan-questions-first-note, relay-fix-command, fix/plan-question-options (oxc-factory); wip/oxc-factory-phase3-issues (dotfiles); plus r4's list in this file's history.
