# Review and fix loop: measure it, review a build before its pull request, and re-review a fix round against its findings

Draft of a direction issue, to file with the Direction form (`.github/ISSUE_TEMPLATE/direction.yml`) after phase 4 (#137) and the planner-experience direction (`docs/planner-experience-direction-issue.md` on `wip/planner-experience-direction`). Everything below the line is the issue body.

---

### Goal

A planned task reaches a mergeable pull request in fewer review rounds, each fix round is judged against what it was asked to fix, and the factory can show how the loop is doing.

Today the loop is: the build agent builds and verifies a task, opens its pull request, the review agent reviews it, and on blocking findings the scheduler starts a fix round (at most `MAX_FIX_ROUNDS`), after which the review agent reviews the new head as if it were new. Four gaps:

- **Nothing measures the loop.** The eval set (#121) scores a change's `review-verdict`, but its review call is offered only the report tool (`REVIEW_TOOLS` in `apps/factory/src/eval/harness.ts`, `reviewCallInput()` in `src/eval/change.ts`) while `reviewPrompt()` tells it to read the whole diff with `git diff`: it sees only the file list, so the score says little about the review. No case asks whether a fix round resolves its findings. On a board, `status.json` keeps each task's `fix_rounds`, but nothing adds them up, and `review-posted` logs no finding counts.
- **The first reviewer is the review agent.** The build's own checks are mechanical (area, floor, policy, `vp run ready`); nothing reads the diff for what a reviewer would block on before the pull request exists, so every such finding costs a review run and a fix round.
- **A fix round's head is reviewed from scratch.** The review agent records its verdict and findings by commit (`recordVerdict()`, `RecordedVerdict.fix` in `src/review/agent.ts` and `src/review/planned.ts`), but the review of the round's new head never reads them, so it can neither confirm each finding was fixed nor tell a new finding from one it raised before, and it may raise new blocking findings on code the round did not touch.
- **A fix round sees little.** The prompt's `<review>` (`src/build/prompt.ts`) holds the review's summary and its blocking findings (`fixFindings()`: every finding only when none blocks), each capped. The implementer does not see its own earlier report of what it built and why, nor the suggestions that came with the blocking findings.

What it should do:

- **Measure the loop.** In the eval: the review of a change reads the diff (the clone's read-only `run_command`, or the diff in the prompt), and fix-round cases give a model a change and the findings recorded on it, then score whether a re-review finds each finding resolved, no new blocking finding, and `vp run ready`. On boards: `review-posted` logs the count of findings by severity, and the board page (`apps/website/src/plan-board.ts`) and the plan's logs show, per board, fix rounds per merged task, the share of tasks that ended `needs-person`, and findings per review.
- **Self-review before the pull request.** After verify passes (and after fix-gate and verify-again, when they run), the build runs one review turn on its own diff, following the repository's review skill read through the API at `headSha`, fixes its blocking findings within the task's area and the step budget, and verifies again before the pull-request step. It is one more turn per build, so it has its own step budget and runs only when the phase's time limit leaves room for it and the verify after it. A draft task skips it.
- **Re-review against the previous findings.** When the review agent reviews a build pull request whose earlier head has a recorded verdict, its prompt gets that verdict's findings as data, and its report states for each one `resolved` or `still open`, with a reason. It raises a new blocking finding only on what the round changed, or for a serious problem (security, data loss, a broken rule in `AGENTS.md`) wherever it is. A finding still open is reported again as a finding of its own, so the verdict and `effectiveVerdict()` read it as before. The review comment shows the list.
- **More context for a fix round.** The fix prompt also gets the implementer's report from the attempt or round that produced the reviewed head (the build agent's recorded result, never the pull request's body, which a writer can edit), and the review's suggestions after its blocking findings, marked as optional. From the second round on, it also gets the earlier rounds' findings and how the last review judged them. All of it stays data inside the wrapper tags, capped, never instructions.
- **Calibrate blocking vs suggestion.** `.agents/skills/review/SKILL.md` says, with concrete criteria and an example of each, what blocks (wrong behavior, a missing test for changed behavior, a rule in `AGENTS.md` broken, the task's done conditions not met, a security or data-loss risk) and what is a suggestion (naming, structure, style `vp check` does not catch, a test that would be nice), and how to review a fix round (judge the previous findings first; do not re-litigate approved code).

### Constraints

- `mergeDecision()`, `plannedTaskRefusal()`, `policyRefusal()`, the area and policy checks, and the check and merge-queue gates stay as they are. The self-review and the re-review change what the models see, never what the factory merges: a self-review's approval counts for nothing at merge, and only the review agent's recorded verdict on a head (`scheduleVerdict()`) readies a task.
- Recorded findings, the implementer's report and the previous review are model text written after reading untrusted code: they reach a prompt only as data inside wrapper tags (`escapeWrapperTags()`), capped like `fixFindings()`, and reach GitHub only through `src/markdown.ts`. They cannot widen a task's area or add a done condition.
- The self-review's skill is read through the API at the build's `headSha` (`readSkillAt()`), never from the sandbox. Its fixes go through verify again: area, floor, policy, `checkBuildManifestChange()` and `vp run ready`. A self-review fix that fails verification is not committed.
- The review agent's previous verdict is read from its own Durable Object (one per pull request), never from comment text. A verdict recorded before this change, with no findings, gives the re-review nothing to judge, and it reviews as today.
- `src/eval/` is #121's t07's area while it builds: the eval task depends on #121 being done. A change to the review report's schema (`reviewSchema`) is optional and its callers are in the task's area, including `src/eval/change.ts` (`readReview()`).
- The skill change under `.agents/skills/review/` is built by the factory and merged by a person under the planned-task rule; plan it as its own small task. The eval workflow under `.github/` is not touched.
- Use the Workers-runtime tests (`docs/workers-tests.md`) for the self-review step's wiring and for the re-review reading the previous verdict. Builds may not change pnpm's settings. A person merges every planned task.

### Questions for the plan

- **Self-review's model and conversation.** The build agent's own conversation and models (`BUILD_MODELS`), with the review skill in the prompt, or a fresh conversation on `DEFAULT_MODELS`, as the review agent uses? Recommended: a fresh conversation in the build agent's sandbox, so it reads the diff as a reviewer would, on the build's models, so no second sandbox starts.
- **A self-review fix that fails verify.** Keep the verified change from before the self-review and open the pull request with it, or fail the attempt with a retry? Recommended: keep the verified change, logged, since it passed everything a pull request needs.
- **Which earlier verdict a re-review reads.** The newest recorded verdict on the pull request, or the one on the head the fix round started from (`status.json`'s `head` when it dispatched the round)? Recommended: the round's starting head, so a writer's push in between does not mix two reviews.

### Done when

- The eval's review of a change reads the diff, and at least two fix-round cases score resolved findings, new blocking findings and `vp run ready`; the runner and scoring are tested in `vp run ready` without a real model.
- `review-posted` logs findings by severity, and the board page shows fix rounds per merged task and the `needs-person` share, with tests.
- A build runs a self-review turn after verify and before pull-request, fixes a blocking finding and verifies again, and a Workers-runtime test shows it with the fake model; the build agent's docs name its budget and cost.
- A review of a fix round's head lists each previous finding as resolved or still open, a still-open blocking finding keeps the verdict from approving, and a test shows both.
- The fix prompt shows the implementer's report, the suggestions and the earlier rounds as data, with prompt tests.
- The review skill states the blocking and suggestion criteria and the fix-round rule.
- `docs/agents/build.md`, `docs/agents/review.md`, `docs/agents/eval.md` and `AGENTS.md` describe the changes. `vp run ready` passes.

Measured afterwards, on the next boards: fix rounds per merged task down by half, and fewer than 10 % of tasks ending `needs-person` after their fix rounds.

### Out of scope

- Changing what merges, or who merges it (`mergeDecision()`, `auto_merge`).
- Fix rounds for triage fixes (#137 moves confirmed bugs to the build path).
- Raising `MAX_FIX_ROUNDS` or the step budgets beyond the self-review's own.
- The planner's prompt, skill and checks (the planner-experience direction).
- The eval workflow file and the model choice per agent (#121).

### Design doc

None; the review agent's and build agent's pages in `docs/agents/`.
