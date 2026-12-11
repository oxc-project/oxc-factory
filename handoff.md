# Handoff: factory-m1 report session r7 → r8 (2026-12-11 04:50Z)

From session_018ogydbSz9WHVdUfBafyDdb (👑 oxc-factory self-dev M1 (r7)), rotated for context (566k). Read decisions.md (newest at the end, r7's from 2026-12-10 14:55Z on), plan.md (the factory bug list and queued work), and the r7 section at the end of progress.md. Mode: conversation mode, no dispatcher. `bash status.sh` prints every board (#121 #123 #124 #137 #155 #159) and open build PRs.

## State
- main at 61f2848 or later. Boards: #123, #124, #137 done. #121: t01–t07 merged; t08 (eval.yml) applied as #162, in the merge queue at 04:41Z. **When #162 merges, tick t08's close-out box on #121's status comment as the user** (user: "yes", 04:42Z), and confirm #121 reads done.
- #155 (review and fix loop): task board published (6 tasks; q1 = c recorded). Approve (`plan: approved`) once #121 is done: #137 is done and #157 merged, the other two holds.
- #159 (planner experience): task board published 5 tasks (q1 = a recorded). Approve after #155 is building (both touch src/plan/).
- Bug 15 repeats: after every design question is answered, the "tasks" run publishes another questions revision with 0 tasks, and the plan box tick starts nothing; a plain `plan: run` produces the tasks (done on #137 and #159).
- Delegation (decisions.md 16:24Z): the user lets r7/r8 decide next steps; PRs, posts, issue filing, ticking boxes and merges of .agents/, .github/ or feature/safety code still need the user's own message (the permission check enforces it: end with a yes/no question naming the exact action). Under Q2, factory bug-fix PRs from sessions merge after gate + CI + factory review; enqueue factory build PRs that are approved, green and in area (skill changes: ask).
- Bug routing (decisions.md 17:35Z): later bugs go to the factory as guided `implement: run` issues (spec-level brief, user approves filing); cross-cutting scheduler/state bugs and the safety floor go to sessions. Open: plan.md bug list 8 (mostly moot after #157), 10, 11 (session), 12+15 (session, together), 13, 14, 16.
- Usage: seven-day warning on all sessions (reset Tue 2026-12-15 01:00Z): one worker at a time; check-ins cheap; 4-hourly when everything waits on the user.
- Queued after the reset: tear + Hegel property-test trial (plan.md).
- Live workers: session_018ogydaSgFvfkUsd2pAnY5c (#162 t08 apply; done, archive after 05:00Z). The explainer worker session_018ogydaRCDS9QAojqMd7fgK is paused by the user ("design not good yet, keep as now, update later"); leave it.
- Check-in: r7's hourly trigger trig_01DrfFxq1TojJormGbm5hs2c is deleted at rotation; create your own.

## Gotchas (dated 2026-12-10/11)
- A recommended option shows pre-ticked on the status comment but is not an answer; record the user's choice by unticking and re-ticking it (or ticking another).
- A build PR that conflicts after a sibling merges waits for the next advance; a resume (remove + re-add plan: approved) triggers its conflict round. Conflict rounds share MAX_FIX_ROUNDS (bug 11); at the cap a worker merges main into the build branch (#135, #149).
- /merge refuses factory/build-* branches by design.
- The planner overshoots length caps (outline item, summary); `plan: run` again usually passes.
- GitHub returned transient 503s ~17:05–17:20Z on 12-10 for every session.
- Worker setup: `npm i -g pnpm@12.26.0` then `pnpm install`; vp via node_modules/.bin/vp.

## Branches for the user to delete
wip/planner-experience-direction, wip/review-fix-loop-direction, wip/factory-explainer (keep while the explainer is paused), fix/fix-rounds-needs-person, fix/build-sandbox-death, fix/fix-command-no-slot, fix/fix-rounds-followups, policy/planned-task-docs, feat/137-t05-triage-handoff, apply/121-t08-eval-workflow (after #162 merges), plus r6's list in this file's history.
