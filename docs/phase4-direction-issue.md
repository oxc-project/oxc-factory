### Goal

A board finishes without a person per task. Planned tasks that change only docs or tests merge once the review agent approves them, a confirmed bug is built as a one-task board with the build path's fix rounds and retries, and triage's comment on an accepted feature names the label that builds it.

This is phase 4 of `docs/design/factory-improvement-plan.md` (§1E, §3E, §4). On #43 a writer took at least 15 actions on GitHub for four merged tasks: every label, every answer, every merge (`auto_merge["planned-task"]` is empty), and a `plan: approved` re-add for each retry. A triage fix gets one review and no fix loop: on #74 the review found a blocking bug and a person's session fixed it. The design's E3 (the factory builds `.agents/skills/` tasks, a person merges them, and drafts `.github/` diffs as text) is done (#94 and the draft path), so it is not part of this direction.

What it should do:

- **Docs and tests merge without a person (E1).** `auto_merge["planned-task"]` in this repository's `.agents/policy.json` lists docs and test files, so the review agent merges a planned task whose every changed path is one of them, under the rest of `mergeDecision()` and `plannedTaskRefusal()` as they are. A task that also changes code still waits for a person.
- **Triage suggests the next label (#76).** For a feature request it accepts, triage's comment ends with `implement: run` (one area, one task's worth) or `plan: run` (several areas, open design questions, more than one pull request), with a one-sentence reason, and says only a writer can add it. Triage still adds no `plan:` or `implement:` label. `triage: decline` and `triage: discuss` get no suggestion.
- **Confirmed bugs go through the build path (#78).** Triage stops writing fixes. Once it confirms and reproduces a bug, it hands the bug to the plan agent as a one-task board, as `implement: run` does for a feature: the bug's title, the investigation's summary and reproduction as the brief, the files it names as the area. The build agent builds it and the review agent reviews it; fix rounds, retries, progress comments and the build-closed advance apply unchanged. The issue gets a `plan:` label, so triage stays off it afterwards.
- **Triage leaves planned issues alone.** On #107, triage started on `issues.opened` 24 seconds before a writer added `plan: run`, kept going, and labeled the issue `triage: failed` 22 minutes later, while the plan agent planned and built it. `route()` skips `plan:` and `implement:` issues only when a delivery arrives. Before it writes anything (a comment, a label, a fix), the triage run reads the issue's labels live and, if one of them is now on it, ends without writing and removes its own `triage: in progress`. #78 does not cover this: triage still investigates every new issue. A direction filed without a label is triaged like any issue, and the #76 suggestion then points to `plan: run`.
- **Retry a fix round that lost its run (droppable).** Today `nextActions()` in `apps/factory/src/plan/schedule.ts` hands any failed `fixing` run to a person (`toPerson()`), even one that failed in a way a retry can change, such as a lost sandbox, where a build attempt would get a retry. A fix round that fails with `retry` runs again on the same head, within a cap, before the task goes to a person. Drop this item if the board is too big.

### Constraints

- `.agents/policy.json` is policy: builds never commit it (`plannedForbidden()`), so E1's policy line is a person's task (a maintainer or their session), and the maintainer merges it. Per the design it lands only after phase 2's eval (#121) has measured the model. The factory can build the rest of E1: `docs/agents/policy.md`, which says "nothing for planned tasks yet", and tests for the merge rule.
- Tests run at deploy in this repository: the deploy runs them in the same checkout before it builds, with the deploy secrets (`tests_and_build_configs_run_at_deploy`). A test file that merges without a person runs code no person read where those secrets are. Docs do not.
- Do not loosen the review rules in `AGENTS.md`: `TRIAGE_FORBIDDEN_PREFIXES`, `isSensitivePath`, the file-count and symbolic-link checks, and the board checks still refuse whatever the policy lists.
- Today nothing builds without a writer's label. A bug board that would start building on triage's word alone changes that, so it needs the maintainer's answer, not the planner's.
- Issue and agent text stays data and reaches GitHub only through `src/markdown.ts`. The Workflow does every write.
- The #76, #78 and triage-label items all touch `apps/factory/src/triage/`: put them in one task or make them depend on each other.
- Use the Workers-runtime tests (`docs/workers-tests.md`) for the triage hand-off to the plan agent and the scheduler's retry. Builds may not change pnpm's settings. A person merges every planned task until E1's line lands.

### Questions for the plan

- **E1 paths.** Docs only (`README.md`, `docs/**/*.md`) first, or docs and tests (`**/*.test.ts`) together, given that tests run with the deploy secrets? Is `AGENTS.md` a doc here, since it steers the agents?
- **Bug approval (#78).** Does a bug board wait for a writer's `plan: approved`, or does a confirmed bug with a reproduction start building on its own?
- **Bug area (#78).** The files triage names, or the directories it investigated? Too narrow fails the area check; too wide makes it pointless.
- **Bug merge rule (#78).** Merge bug boards under `auto_merge["planned-task"]` and retire `triage-fix`, or keep `triage-fix` for them?
- **Triage's fix path (#78).** Remove reset-workspace, fix, verify, pull-request, close-stale-pr and `factory/triage-<n>`, or keep them for a Worker without a `BUILD_AGENT` binding (`hasBuildAgent()`)?
- **Fix-round retries.** Their own cap, or shared with the attempt's `MAX_RETRIES`?

### Done when

- `docs/agents/policy.md` describes the planned-task list, and review tests show a docs-only (or tests-only) planned task merging and one that also changes code waiting for a person. The policy line is merged by the maintainer.
- Triage's report has a suggestion (`implement`, `plan` or none) and a one-line reason, rendered only for `triage: accept`, with rendering tests.
- A confirmed bug becomes a one-task board, built and reviewed through the build path with fix rounds, and the issue carries a `plan:` label.
- A triage run on an issue that gained a `plan:` or `implement:` label after it started writes no comment or label, and a test shows it.
- If kept: a fix round that fails with `retry` runs again before the task goes to a person, with a scheduler test.
- `docs/agents/triage.md`, `docs/agents/plan.md`, `docs/agents/build.md` and `AGENTS.md` describe the new flows. `vp run ready` passes.

Measured afterwards: at most 2 manual actions per merged task, and less than a working day from approval to the last merge.

### Out of scope

- Merging code, configs or dependencies without a person.
- `auto_merge` for bump-deps.
- Factory builds of `.agents/` outside `.agents/skills/`, or pushes under `.github/` (E3 is done as decided).
- The `/fix` command (#124) and the questions-first planning flow (#123).

### Design doc

docs/design/factory-improvement-plan.md
