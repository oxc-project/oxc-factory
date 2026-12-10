# Handoff: factory-m1 report session r4 → r5 (2026-12-10 03:05Z)

From session_018ogydaoj2qp37b3XKYZsZb (👑 oxc-factory self-dev M1 (r4)), rotated at ~465k context after phase 1. Read decisions.md (user decisions, quoted, newest at the end), plan.md, and the end of progress.md. Mode: conversation mode, no dispatcher. Session lineage depth is 7 of 8 for r5: r5 cannot rotate by create_session more than once; ask the user to start r6 as a new top-level session when needed.

## State
- main at d2b9387 (#120) or later; deploys green. Plan steps 1–4 done (note #96, phase 0 #97–#106, #89 #95, skills/.github rule #94/#101). Extra: /merge command #104 (verified live on #93), triage plan-label hand-off #108, build no-output fallback #110 and required-tool-call re-ask #111 (fixed DeepSeek/GLM ignoring tool_choice required), pnpm-settings guard #113, plan-skill lockfile rule #114, fake GitHub fix #117, exemption cleanup #120.
- Phase 1 (#107, Workers-runtime tests) DONE: t01 #109, t02 #112, t03 #118, t04 #116, t05 #115, t06 #119 (051a45e). #107 closed as completed at the user's request.
- Outside the repo:
  - Cloudflare Access for the C2 log endpoint: NOT set up (needs the account owner; the user declined to add a token 2026-12-10). Sessions can't read logs; the user pastes them.
  - pull_request_target Actions policy: the user said it's done, but r4's label test on closed #93 (03:01Z, run 48461153158) still ended startup_failure. Tell the user; the `merge: run` label path stays broken; `/merge` works.

## Workers (live)
- session_018ogydboGn33EQyGvDRmWqN: phase 2 direction issue drafted ("Measure models with an eval set and choose the model per agent"); waits for the user's approval to file in its session. Then the user adds `plan: run`.
- session_018ogydZgxiW2GJztWWotarU: phase 3. Step 1: PR landing docs/design/plan-questions-first.md as accepted (claude/plan-questions-first-note @ cc6f3e1), waits for the user's approval in its session. Step 2, after it merges: file two issues (phase 3 "Ask a plan's design questions before its tasks, and size tasks for one build"; /fix "Apply a writer's /fix comment to a build pull request as a fix round"), each approved by the user in its session; then the user adds `plan: run` to each.
- Archive done workers after 30 min idle (the exemption-cleanup worker session_018ogydZLBoULk7FqMmX5y5v is done).

## Next
- Watch the three new boards (phase 2, phase 3, /fix) like #107: review each board before approval (r4 caught a missing pnpm-lock.yaml on #107's first board; feedback by a quote-reply comment, the user approves its exact text), approve on the user's word, bring each approved build PR to the user to merge (`gh api -X PUT .../pulls/N/ccr/auto_merge -f merge_method=squash` enqueues), restart a failed task by removing and re-adding `plan: approved` (each resume = one more attempt; only after a fix lands).
- Phase 4 waits for phase 2.
- Optional: implement: run issue for the 60s Workers-test timeout (still 30s; #119 documented --no-fsModuleCache).

## Gotchas (dated 2026-12-09/10)
- Workers' permission checks refuse relayed approvals for PRs/merges/filing; the user approves in each worker's session. The coordinator can enqueue, label and post when the user asks here.
- Re-adding an existing label creates no event: remove it, then add.
- A board task that can't be built from its area (e.g. t03 needing t02's fakes) fails as not-implemented: fix the dependency in a session, then resume.
- Build failure reasons show in the task's progress comment on the issue; logs need the user to paste (`turn-error`'s `turn` object has finishReason, tokens, models; `tool-call-nudge` lines show the re-ask).
- Commit identity: set GIT_AUTHOR_* and GIT_COMMITTER_* (a merge with only committer vars leaves an agent author).

## Branches for the user to delete
claude/factory-improvement-plan, design/factory-improvement-plan, claude/short-plan-status, claude/planned-skills-builds, claude/drafted-github-diffs, claude/d4-relay-watch, claude/c2-log-endpoint, claude/a2-turn-metrics, claude/e2-transient-retry, claude/d3-labels-exist, fix/triage-plan-handoff, fix/build-no-output-fallback, fix/build-required-tool-call, claude/build-pnpm-settings-guard, claude/plan-skill-lockfile, fix/fake-github-plan-run, chore/drop-release-age-exclude, plus r3's list in this file's history.
