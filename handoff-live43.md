# Handoff: #43 live test (plan → build → review → merge)
(from #43 worker session_018ogydZkEfAsn36dpKV6d7g, 14:48Z; relayed to r3)

## State at 14:45Z
- Board `factory/plan-43`, approved revision 7e7460d (9 tasks; q1 d by Dunqing, q2–q4 a). Labels: `plan: approved`, `plan: building`.
- Merged: t01 #68, t02 #70, t03 #69, t04 #75, t05 #83 (attempt 3), t06 #86 (attempt 2).
- Left:
  - t07 (`.agents/skills/rebase/SKILL.md`): person's. Worker session_018ogydco4ub9E2qyQudhUrE started 14:47Z by r3 at the user's request. Once merged, a writer ticks t07's box in status comment 7504712062.
  - t08 (docs/website): factory; starts when t07 is ticked. Fold in #83's cosmetic items (AGENTS.md `--workflow-name` list, index.ts bullet; logs.ts WORKFLOWS is outside t08's area).
  - t09 (`relay.yml`): person's; needs t07. Blocked on the user's #80 decision (F17): on `pull_request`, a label on a conflicted PR never reaches the factory (GitHub docs confirm; r3 checked 14:46Z). Options given to the user: comment command, pull_request_target for that event with an Actions policy change, or cron pickup.
- Open questions to the user: t09's shape (above); a follow-up issue for #86's three suggestions (no hand-back when `#merge` fails; wrong "/review" retry line for queue runs; stopped→superseded mislabel).

## Rules carried
- Ask the user before every label change, comment, PR and merge. Merge with `gh api -X PUT repos/oxc-project/oxc-factory/pulls/N/ccr/auto_merge -f merge_method=squash` (merge queue; a direct merge is 405).
- Since #79 a merged build PR advances the board by itself; re-adding `plan: approved` is only for retrying a failed task (one more attempt).
- Never write fix/close/resolve before "#43" in PR text (F12: #65 closed #43).
- Commit as Dunqing via GIT_AUTHOR_*/GIT_COMMITTER_*; no attribution lines.
- Models: build on DeepSeek V4.1 Flash (GLM fallback), plan/review on GLM-5.3 (#85). `model-served` is only in the run log (website behind Access).

## §9 checks
- (a) compare-and-swap moves: passed. (b) labeler attribution: passed (approval.json by Dunqing, event 38601999014).
- (c) PR from the orphan board branch refused: untested. (d) triage's review hand-off: not exercised; build→review worked for all six PRs.
- fm6 (conflict-round merge base, fix-round tip check): untested; no fix round happened.

## Findings
F1 no in-progress signal (#63) · F2 dropped `.agents` dot (#60) · F3 committer-based detection · F4 failure notice hid the board (#60) · F5/F11 planner failures (#65; really F13) · F6 trackSteps `.apply` (#61) · F7 carried recommendation (#62) · F8 plan UX list · F9 review vs merge queue (#64) · F10 proxy footer in feedback text · F12 #65 closed #43 · F13 4000-char brief cap (#66) · F14 relay pull_request_target startup_failure (#79) · F15 80-step cap (#77) · F16 #77 no-output (#81) · F17 label vs conflicted PRs (#80, open) · F18 "Placeholder" refusal (#84).

## Next steps
1. Get the user's answers to the open questions.
2. When t07 merges and is ticked, watch t08's build/review; ask before merging.
3. t09 per #80; once it merges and is ticked, the board should reach `done`. Report with the checklist.
