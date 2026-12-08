# Handoff: factory-m1 report session r2 → r3 (2026-12-08 13:05Z)

From session_018ogydZei2aRM2DRhXGkqWt (👑 oxc-factory self-dev M1 (r2)), rotated at 400k context. Read decisions.md (all user decisions, quoted) and the end of progress.md. Mode: conversation mode, no dispatcher.

## State
- main at 13ae7bc, deployed. Merged today after r1: #66 (brief cap → status-comment bound), #67 (four plan bugs), #71 (build progress comments), #74 (run ids per board revision, the factory's own triage fix for #72 plus legacy handling), #77 (build step budget by size + continuations), #79 (relay on `pull_request`, F14), #81 (no-output turn continues, cause phrases, F16).
- PR #82 (claude/opus-model @ 7a5f1b4): all agents on `anthropic/claude-opus-5.5` via AI Gateway, fallback `@cf/zai-org/glm-5.3`, `model-served` log. Open; the user approved opening it. The worker's permission check refused enqueuing; r2 asked the user to say "yes, queue it" in the worker's session or tell r3 to enqueue (`gh api -X PUT repos/oxc-project/oxc-factory/pulls/82/ccr/auto_merge -f merge_method=squash`). #43 is quiet, so merging any time is fine.
- After #82 deploys, the agreed Opus check: the user comments `/triage` on #76, reads the triage run's `model-served` log on the website (company laptop). Opus → tell the #43 worker to have the user re-add `plan: approved` for t05 (its last attempt). GLM with fallback:true → hold t05; the user asks the gateway account owner (bchen) for Unified Billing credits on the `default` gateway or an Anthropic key.

## #43
- Board: t01–t04 merged (#68, #69, #70, #75), t05 failed (no retries left; re-adding `plan: approved` gives one more), t06/t08 wait on t05, t07/t09 are the user's.
- Worker session_018ogydZkEfAsn36dpKV6d7g (started by r1, reports to r2 → tell it r3's id). It asks the user before comments, labels and merges.
- t09 note (#80): under `pull_request`, conflicted PRs and forks get no relay run, so `merge: run` as a label won't reach the factory for conflicted PRs; t09 likely needs a comment command.

## Workers
- session_018ogydaZo8bL7batyZmvt8b: Opus switch, #82 (above). Archive once merged and reported.
- session_018ogydYPuGhSNaJSmy5boGP: F15/F16 worker, done (#77, #81). Archive after 13:08Z.
- session_018ogydch9TeLmNHAuQ2jXPB: improvement-plan note done: docs/design/factory-improvement-plan.md on design/factory-improvement-plan @ 2e2e3d7 (phases 0–4, six open questions Q1–Q6, sent to the user, unanswered). Archive after 13:08Z.
- Standalone (not tracked, reports to the user): session_018ogydYhMFYhGC4bdT9Kwhu, GLM-5.3 tool_choice repro; it is asking the user whether to post its two drafts.

## Delegation
- The user: "can you decide everything for bug fixes we found while workong on #43 until it #43 finish" (decisions.md). Features and design changes still go to the user. Workers' permission checks refuse relayed PR approvals almost every time: give the user the worker's link at the start so they approve there.

## Open with the user
1. Enqueue #82 (above), then the Opus check.
2. Improvement plan Q1–Q6 (in the note); phase 0 can start without them.
3. From r1, still open: F8 questions-first note's four questions (design/plan-questions-first), GitHub-runner-as-sandbox note (after #43), close #50?
4. Issues filed today for later: #73 (model per agent/repo), #76 (triage suggests plan/implement), #78 (bugs through the build path), #80 (rebase merge: run reachability).

## Gotchas (dated 2026-12-08)
- Factory commands (`/review`, `/triage`) can't be posted from these sessions: the proxy appends a footer, and routes need the comment to be exactly the command. The user posts them.
- Triage fix PRs get one review and no fix loop (#78); a push to one is re-reviewed only via `pull_request` synchronize (works again since #79).
- No Cloudflare access to the factory's account from sessions; the user reads logs on the website (company laptop).
- setup-repo: ERR_PNPM_BROKEN_LOCKFILE; workaround `npx -y pnpm@12.25.1 install --frozen-lockfile` from /tmp, then `vp run -r typegen`.
- Deploys change code that running Workflow instances replay: merge build-path changes only while #43 has nothing building/fixing.
- No close/fix/resolve before an issue ref in PR text (F12).

## Branches for the user to delete
fix/plan-brief-cap, fix-plan-review-bugs, build-progress-comments, factory/triage-72, claude/build-step-budget, claude/relay-pull-request, claude/build-no-output, claude/opus-model (after #82 merges); design/factory-improvement-plan and design/plan-questions-first (keep until decided); plus r1's list in this file's history.
