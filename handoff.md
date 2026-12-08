# Handoff: factory-m1 report session r1 → r2 (2026-12-08 07:20Z)

From session_018ogydbDyocgLMmPPT83NrC (👑 oxc-factory self-dev M1 (r1)), rotated at 370k context.
Read decisions.md (all user decisions, quoted) and the end of progress.md. Mode: conversation mode (no dispatcher).

## State
- main at 19abe34, deployed. Merged today: #60 (plan feedback: root-name check, `Task tNN:` quote-reply feedback, failure notice keeps board + names step/reason/number, comments amend direction), #61 (F6: trackSteps RPC stub), #62 (F7: unchosen recommendation not carried; reopen by rewording), #63 (`plan: planning` label), #64 (F9: review merges via merge queue, read live per repo), #65 (F11: classified planner failure cause in notice + `turn-error` log).
- Live in production: answer ticks (q1 → d recorded in 22 s), task quote-reply feedback, `plan: planning`, failure notice placement, CAS board moves, labeler attribution, mergeable_state "clean" on the queue branch.

## Workers
- #43 live test: session_018ogydZkEfAsn36dpKV6d7g (🛠️/🙋 oxc-factory #43 live test plan→build→merge). Holding #43 (open, `plan: ready`, board c6fba64, 10 tasks, its t04 duplicates F9 already on main). Its log is local only (pushes refused by its auto-mode check). It asks the user before comments, `plan: approved` and each merge (merges: `gh api -X PUT repos/oxc-project/oxc-factory/pulls/N/ccr/auto_merge -f merge_method=squash`).
- All other workers of r1 are archived.

## Open with the user
1. F13 (06:33Z): re-plan plan-43-actions-48001825739 passed the planner but failed validation twice: `tasks.4.brief: Too big (<=4000 chars)`; the fix-plan round didn't shorten it. Asked the user: (a) factory fix worker (tell the planner the 4000-char cap up front, fix-plan names the task and length, maybe raise the cap) and (b) the user comments asking for shorter briefs / a split, then `plan: run` (the #43 worker has draft text in its session). r1 recommended both; no answer yet.
2. F11 earlier failures ("planner did not finish" ~5 min in, 3/7 runs) are undiagnosed; with #65 the next one names its cause. Top candidate: context overflow (Think's reactive compaction off; Workers AI 413/3006 not matched).
3. F8 questions-first design note: design/plan-questions-first @ 5998f2d (docs/design/plan-questions-first.md), four open questions with recommendations; user hasn't answered.
4. Queued after #43: GitHub-runner-as-sandbox design note (decisions.md).
5. Unverified for F9: whether the oxc-captain App needs the "Merge queues" permission; the first review-agent merge will show it.
6. Still unanswered from r0: close #50 (user's POC)?
7. User merge authority: per PR only ("merge it when ready" was given for #61, #62/#63 together, #64, #65). Ask for each new PR.

## Gotchas (dated 2026-12-08)
- No Cloudflare access from these sessions (factory runs on another account); logs need the account owner. Diagnose from code, or improve the notice.
- main requires a merge queue: direct merge 405; enqueue via ccr/auto_merge.
- The Workflows `step` is an RPC stub: never .apply/.bind/Proxy its members (F6).
- PR text must not put close/fix/resolve before an issue ref: "doesn't fix #43" in #65 closed #43 (F12).
- Workers' auto-mode check refuses relayed approvals to open PRs sometimes, and refused the #43 worker's pushes of its log; the user's "merge it when ready" relayed with their words worked for opening PRs.
- setup-repo: ERR_PNPM_BROKEN_LOCKFILE; workaround `npx -y pnpm@12.25.1 -C <dir> install --frozen-lockfile` from /tmp, then `vp run -r typegen`.
- Review rounds on plan/answers code kept finding must-fixes in fixes (F4, F7); the user chose option A to stop.

## Branches for the user to delete
coord/factory-m1 (keep while this run lasts), plan-path-check-and-task-feedback, fix-plan-step-rpc-stub, fix/plan-unchosen-recommendation, feat/plan-progress-signal, fix/review-merge-queue, f11-planner-failure-detail, design/plan-questions-first (keep until the design is decided), plus the earlier list in git history of this file (factory-m1/*, wip/factory-m1-*, wip/factory-foundation-* except -t13, coord/factory-foundation).
