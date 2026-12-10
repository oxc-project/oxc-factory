# Improvement plan as agreed with the user (r3, 2026-12-08 16:10Z)
Source note: docs/design/factory-improvement-plan.md @ 2e2e3d7 (design/factory-improvement-plan). This file applies the user's answers (decisions.md).

- Phase 0 (sessions, now): C2 log endpoint behind Access for sessions (Q1 "not now" rules out C1); A2 per-turn metrics; E2 transient retries without spending attempts; D4 relay watch (startup_failure alert); D3 static checks (relay forwards every routed label/command; labels exist). Signal: no pasted logs.
- #89 short status comment (sessions, now, beside phase 0): first item of phase 3.
- .agents/skills + drafted .github diffs rule (session; security-sensitive).
- Phase 1 (factory direction): D1 Workers-runtime tests only. No staging (Q5 no).
- Phase 3 (factory direction): questions first per the questions-first note (Q4 yes: its own recommendations), task size rule.
- Phase 2 (factory direction): A3 compaction + 413 as overflow; A5 eval set as a manual Actions workflow here; #73 per-repository models.
- Phase 4 (factory direction, after phase 2): E1 auto_merge planned-task for docs/tests; E3 skill drafts (now decided); #78; #76.
- Standing: Q2 bug fixes merge after gate+CI+review. Next live test = each factory direction, in production (Q6 adjusted).
- Issues: #89→3 (first), #73→2, #76/#78→4, #80 and #93 close after the live check, #25 umbrella.
- Added 2026-12-09 (r4, user: "add /fix to the plan"): a writer's `/fix <what to change>` comment on a build PR starts a fix round with the writer's text as the findings (live write-access check, task area, MAX_FIX_ROUNDS). Design needs the user's approval. Phase 3 or 4.
- Follow-ups from #109 (t01): a guard so builds can't change pnpm-workspace.yaml settings beyond the catalog (the build added minimumReleaseAgeExclude for two fresh packages); raise testTimeout to 60s in apps/factory/vitest.workers.config.ts; drop the two minimumReleaseAgeExclude entries after 2026-12-09 23:30Z (pnpm-workspace.yaml is sensitive: a session or person). Plan skill: a task that adds dependencies lists pnpm-lock.yaml.
- Added 2026-12-10 (r7, user "yes"): a "review and fix loop" direction after planner-experience (decisions.md 17:14Z).
- Added 2026-12-10 (r5, user: "file them as a separate direction after phase 3"): a planner-experience direction after #123 lands: (1) plan failure notices name the failing schema path (e.g. `questions[0].options[0]: expected string`), schema data only, never model text; (2) every file a task's brief names must lie inside its area (planner rule and/or `validatePlan()` check), the t02 failure on #124. Draft the issue for the user's approval when phase 3's board is done.
- Factory bug list (Q2: a bug fix merges after gate + CI + factory review; r7 started this list 2026-12-10):
  1. [fixed #145] `/fix` on a needs-person task's open PR is ignored silently: `writerFix()` (apps/factory/src/plan/schedule.ts:239) returns `ignore` for every state but in-review/ready, so a writer gets no answer and no round. Either grant a round on a needs-person task whose PR is open and still the App's (under MAX_FIX_ROUNDS; the round moves it back to fixing), or at least refuse with a reply naming why. Seen on #134 (#121 t05), 2026-12-10. User: "add the /fix needs-person gap to the bug list".
  2. [fixed #145] A failed fix round never retries; the task goes to needs-person (r6, 13:10Z). Fix 1 gives a writer a way back; a scheduler retry is the other option.
  3. [diagnostic #147; cause unproven, likely platform stop] Build sandbox container dies mid-run (#124 t05 a1); cause unconfirmed, the 30-min INACTIVITY_TIMEOUT_MS suspected. Needs a run log before a fix.
  4. [fixed #152] A granted `/fix` that finds every MAX_RUNNING_TASKS slot busy is neither run nor answered (pre-existing; #145 review suggestion 4874894455). Answer it or persist the request.
  5. [worker session_018ogydbsJNWs3mPM9zuYzJY] A writer round the scheduler resends because its run is missing goes out without the comment id, so the build refuses it as `unnamed` (pre-existing; found by the bug-4 worker 16:34Z). Fix: keep the comment id on the fixing task.
  6. (minor) A waiting fix_request is invisible to the writer: no acknowledgement and nothing in the status comment; a line in stateCell() (plan/report.ts) would show it (#152 review suggestion 4875923098).
  7. Questions rounds cap ("refused past 2 rounds per direction") isn't enforced across a tasks revision: `questionsRoundOf()` (plan/board.ts:860) reads only the previous board's `questions_round`, so a re-plan after a tasks revision restarts at round 1 (#135 review; code read, not exercised).
  8. [guided implement: run after #121 is done] Eval batch (#129, #150 reviews): triage fix turn's `changePrompt()` drops the triage skill (eval/change.ts:101); `built-in-budget` passes when `change.steps` is null (eval/score.ts:179); `renderReport()` doesn't escape `|`/newlines in reasons (eval/report.ts:179); `compareReports()` doc vs code on a model only one run has (eval/report.ts:118).
  9. Docs batch: plan/prompt.ts:39 doesn't name the `accepted` answer kind (#131); docs/workers-tests.md:122 and AGENTS.md:126 omit fix-command.test.ts (#142); AGENTS.md:116 may still name `validateQuestions()` (#143, unverified).
  - Questions/fix-questions steps' failure notice (#135) is covered by the planner-experience draft's task 1.
