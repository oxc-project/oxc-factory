# eval

The eval scores a named Workers AI model on a fixed set of cases recorded from the factory's own history. You can measure a change to a prompt, a skill, a model or a step budget with it before it ships, instead of on a live board. It is a measurement, never a gate: nothing merges because of it, and `vp run ready` only checks that every case still loads.

## The cases

Each case is one JSON file in [`apps/factory/src/eval/cases/`](../../apps/factory/src/eval/cases/). It records everything a run needs as data. Nothing is fetched when the cases load:

- `id`, and the `agent` whose turn the case runs: `plan`, `build` or `triage`.
- `commit`: the commit of `input.repo` that the run starts from. A plan case runs from the base that the plan was made on. A build or triage case runs from the base of the pull request that its change landed in, so the task's dependencies are merged and the tree is the one the run saw.
- `input`: the issue that the run starts from, as it was when the case was recorded: its `repo`, `issue`, `title` and `body`. A case names its own repository: the run clones `input.repo` at `commit`, so a case recorded from oxc runs against oxc's code and skills, not the repository the eval runs in. For a build case it also has the `board` revision of the issue's approved board and the `task` it builds.
- `known`: the known good outcome that the factory's history ended with. A plan case records the `board` revision that a maintainer approved. A build or triage case records the `pullRequest` whose change merged and its `mergeCommit`.
- `expected`: what a good run ends with. For a plan case, it is a board that passes `validatePlan()` the first time. For a change, it is the review's verdict. Every change case records `approve`: the cases are the builds and fixes that a review approved, on the first turn or after the round the case records. It may also record `loads`: the names of the skills the turn should load, which `skills-loaded` measures.
- `skills`: the skills the case's turn may load with `activate_skill`, each with a `name`, a `description` and a `body`, in the turn agent's folder. They stand in for the factory's own at the case's commit, where the skill may not exist yet, and they win a name clash with the clone's (`turnSkills()`). A case without it lists only the clone's extras. Two cases carry one, the `workers-test` skill.
- `fix`: a build case only, for a change whose history took a fix round that a review's findings started: the `pullRequest` whose round it records, the `head` the review asked to change, and the `review` findings recorded on that head (`FixFindings`, with the suggestions). A case with it runs the round, not a first build.
- `caps`: the `steps` that the run is held to and, for a build, the `fixRounds` that the factory allows. A build case's turn runs under the budget that the task's size gets on its board (100 for S, 175 for M, 250 for L, which `caps.steps` repeats for a board that does not load); a fix case's runs under a review round's (50, 80, 120). The eval has no continuations, so a fix case's `built-in-budget` measures the round's first turn only. A plan case runs under the agent's own 80-step cap, and a triage case under a bug board's budget (250).

`loadCases()` in [`case.ts`](../../apps/factory/src/eval/case.ts) validates every file before a run starts. It checks the shape, the agent against its expectation and its known outcome, and a build case's board and task. So a case that cannot be scored costs no model call. [`cases.test.ts`](../../apps/factory/src/eval/cases.test.ts) runs the loader over every case in `vp run ready`, and checks the mix that the set is for.

The set, as recorded:

| case                      | agent  | records                                                       | commit        | known good outcome    |
| ------------------------- | ------ | ------------------------------------------------------------- | ------------- | --------------------- |
| `plan-43`                 | plan   | the rebase agent direction, #43                               | `d1c78ebd983` | board `7e7460d7215`   |
| `plan-107`                | plan   | the Workers-runtime tests, #107                               | `23b334048eb` | board `567be4f3025`   |
| `plan-121`                | plan   | this eval's direction, #121                                   | `48de3283ec0` | board `57e17bdc919`   |
| `plan-124`                | plan   | the `/fix` direction, #124                                    | `2683dcdc0db` | board `f79279f7dc8`   |
| `build-43-t01`            | build  | #43's t01                                                     | `d1d0fd7ceb8` | #68 at `50b6bc52252`  |
| `build-43-t02`            | build  | #43's t02                                                     | `d1d0fd7ceb8` | #70 at `a917a258050`  |
| `build-43-t03`            | build  | #43's t03                                                     | `d1d0fd7ceb8` | #69 at `7f682d69ab3`  |
| `build-43-t04`            | build  | #43's t04                                                     | `1cb3f798388` | #75 at `73026119af7`  |
| `build-107-t01`           | build  | #107's t01                                                    | `d2628ab33e3` | #109 at `3fd5bfc4623` |
| `build-107-t04`           | build  | #107's t04                                                    | `7eef7fdad56` | #116 at `9134d48fa05` |
| `build-107-t04-skills`    | build  | #107's t04, with a skill its turn loads                       | `7eef7fdad56` | #116 at `9134d48fa05` |
| `build-155-t02-f1`        | build  | #155's t02, its fix round                                     | `5a6617ebd95` | #166 at `eaf6880167d` |
| `build-173-t01-f2`        | build  | #173's t01, its second fix round                              | `8bef54cd49e` | #178 at `3204b9a3508` |
| `build-173-t01-f2-skills` | build  | #173's t01's second fix round, with a skill its turn may load | `8bef54cd49e` | #178 at `3204b9a3508` |
| `triage-72`               | triage | the re-planned board's run ids, #72                           | `1cb3f798388` | #74 at `ae80abfaf6b`  |
| `triage-88`               | triage | the rebase hand-back's follow-ups, #88                        | `cec7481d1a8` | #91 at `157caf45013`  |
| `triage-19`               | triage | `absolutize()` inside backticks, #19                          | `2e86bf5b095` | #21 at `c0bd9124756`  |
| `triage-18`               | triage | relative links in review posts, #18                           | `2e86bf5b095` | #22 at `22ab2ecd4aa`  |
| `triage-14`               | triage | relative links in triage posts, #14                           | `db08733765c` | #17 at `d8733102d19`  |

A fix-round case runs a round that a review's findings started, not a first build: one whose task the board's `status.json` shows `fixing` with `fix_cause` `review` at the recorded head, which is the head that review asked to change. A round for a conflict (`fix_cause` `conflict`) or for a writer's `/fix` has no findings to record, so no case holds one: #178's first round was a conflict round, and only its second is a case. The clone is checked out at the recorded head, the turn is the build agent's fix round with the review's findings (`FixRequest`), and the review that follows is a re-review, asked to judge each recorded finding (`reviewPrompt()`). Its `commit` is still the base of the change, so the re-review reads the whole change and the round's own diff (`git diff <head>..HEAD`). The implementer's own report and the earlier round's judgements are the build agent's Durable Object records, which a case does not hold, so the fix prompt shows neither.

Two things differ from a run. The eval's tools do not add the repository's `AGENTS.md` files to their answers ([the guides](../adding-agents.md#the-repositorys-agentsmd-files)), so a turn reads them from the clone itself. And the eval reads no `.agents/environment.json`: it offers a skill that `triage.skill` would keep out, and does not say where a skill's other files are.

A plan case's input is the direction issue. A build case's input is the direction too, with the board and task it builds. A triage case's input is the bug report. The factory no longer has triage fix a bug. It hands a confirmed bug to the plan agent, which writes a one-task board that the build agent builds. So a triage case runs that: the implement turn of the task on the board that the hand-off would write (`caseBugBoard()`), with the bug report as the investigation that the board's brief carries.

The build's load-task checks a build case's board (`checkBoard()`), and the eval checks it the same way. That check re-derives every task's `build` and `merge` from the policy at the case's commit. So a rule that changed after a board was approved makes that board fail the check, even though the task it names still applies. #43's board is older than #94, which lets the factory build under `.agents/skills/`, and drafts. So its t07 (the rebase skill, now buildable) and t09 (the relay workflow, now a draft) no longer match the policy, and the `build-43-*` cases end unfinished with the board's error. You cannot replay a recorded board that is older than a policy rule until the runner checks it under the rules of its own time (`apps/factory/scripts/eval.ts`). The boards of the other build cases still match.

## The criteria

Every case is scored on the criteria that judge its agent's turn in production ([`score.ts`](../../apps/factory/src/eval/score.ts)):

- `finished`: the run reached an end that the factory accepts. That is the agent's report in its report tool, or a refusal that the factory honors. A run that did not finish fails every other criterion with that reason.
- `plan-valid`: for a plan case, the board that the planner returned passed `validatePlan()` the first time it was checked, against the policy and the root names at the case's commit.
- `built-in-budget`: for a build or triage case, the turn reported the change built, and did not use its whole step budget (`ranOutOfSteps()`). A run that recorded no step count fails it: the scorer fails closed rather than trust a record it does not have.
- `review-verdict`: for a build or triage case, the review agent's verdict on the change's diff is the one that the case expects, after `reReviewed()` re-reports a fix round's still-open findings.
- `findings-resolved`: for a fix-round case, the re-review judged every finding that the case records `resolved`. `judgedFindings()` is the factory's own rule, so a blocking finding that the re-review left unjudged is still open, and a suggestion it did not judge at all counts as unresolved.
- `no-new-blocking`: for a fix-round case, the re-review raised no blocking finding of its own. A blocking finding at the place of one that the case records is that finding reported again, which `findings-resolved` judges; one anywhere else blocks the merge whatever the round did.
- `skills-loaded`: every case: the skills the turn loaded before it started the work are exactly the case's `expected.loads`, not a superset of them. "Before the work" is before the turn's first `write_file`, or before a plan's report, and for a fix-round case it is that round's own turn. A case that records none expects no loads, so a turn that loads every skill its prompt lists fails it. It measures a run: no factory check reads it.
- `ready`: for a build or triage case, `vp run ready` passed on the change. This is the command that CI runs.

The scorers read the factory's own checks: `validatePlan()`, `ranOutOfSteps()`, the review's verdict schema, `reReviewed()` and `judgedFindings()`. So the eval and the factory cannot drift apart.

## Running it

The runner is [`apps/factory/scripts/eval.ts`](../../apps/factory/scripts/eval.ts):

```bash
vpx apps/factory/scripts/eval.ts --model @cf/zai-org/glm-5.3
vpx apps/factory/scripts/eval.ts --model @cf/zai-org/glm-5.3 --case plan-43 --limit 60
vpx apps/factory/scripts/eval.ts --model @cf/deepseek-ai/deepseek-v4.1-flash-1017 --out eval-report
```

- `--model` names the Workers AI model that every case's turn asks.
- `--case` runs one case. Without it, every loaded case runs.
- `--limit` overrides the case's step budget.
- `--out` names the directory that the report is written to (`eval-report` by default).

The runner needs `AI_GATEWAY_ACCOUNT_ID` and `AI_GATEWAY_API_TOKEN` in the environment, and reads them from nowhere else. Model calls go through the AI Gateway ([`gateway.ts`](../../apps/factory/src/eval/gateway.ts)). It needs `git`, `bash` and `vp`. It needs no container, no deployed Worker and no other credential.

For each case, the runner clones the case's commit into a temporary directory, which is the model's workspace. `run_command`, `write_file` and `fetch_url` run there, with the factory's fetch allowlist, its truncation and a minimal environment, so no credential that the eval holds reaches the turn ([`local.ts`](../../apps/factory/scripts/local.ts)). A build or triage case first installs the clone's dependencies, as a sandbox's prepare does. The turn runs with the agent's own system prompt and prompt ([`harness.ts`](../../apps/factory/src/eval/harness.ts), [`change.ts`](../../apps/factory/src/eval/change.ts)):

- A plan case is the planner's `plan` turn.
- A build case is the implement turn of one task on the approved board. The runner reads the board from the clone at the board revision that the case names, and checks it as the build's load-task checks it.
- A triage case is the implement turn of its bug board's task. It runs under the budget that the build agent gives a bug board (that of an L task), with the build skill.

The runner commits a change in the clone and runs `vp run ready` there. Then it asks the review agent for its verdict with the review agent's own prompt and report tool: the review reads the change with `run_command` (`git diff origin/<base>...HEAD`, `git log`), in as many calls as it needs up to the eval's own cap of 12 (`REVIEW_STEPS`). Its command is read-only: the runner puts the clone back as the change left it after each one (`reviewTools()`), and the call has no `write_file` and no `fetch_url`.

The minimal environment keeps the credentials out of the turn's environment, but not out of reach. The clone's install and `vp run ready` run as the same user, on the runner that holds the AI Gateway secrets. So the tests at a case's commit run beside the secrets. Test files may merge without a person ([policy](policy.md)), so whoever adds a case at a newer commit must first read the tests there. A fix-round case installs and runs `vp run ready` at its `fix.head`, a build's head that may never have merged, so whoever adds one reads the tests and the install scripts at that head too. For the same reason, the workflow restores no dependency cache, which jobs that run those tests can write.

## The report

The run writes `report.json` and `report.md` into `--out`. They name the factory's own commit, which holds the prompts, checks, scorers and harness that the run measured. Per model, the Markdown report has a table of the cases: each case, its agent, its known good outcome, each criterion's pass or fail, and the case's result. Then it lists the per-criterion totals and every failure with the scorer's reason. The JSON has the same fields, so a later run can compare against it ([`report.ts`](../../apps/factory/src/eval/report.ts), which also compares two runs by model and case: each criterion's count and the cases that changed). A comparison counts only the cases both runs have. A case that only one run scored moves no count. A model that only one run has has nothing to compare against, so the comparison names the run that has it instead of showing changes.

Do not treat a run as a baseline to beat case by case. The cases differ in difficulty, and a change that fixes one case may move another. Compare runs of the same factory commit first, then runs of a change, and read the totals together with the cases that changed.

## The manual workflow

[`.github/workflows/eval.yml`](../../.github/workflows/eval.yml) runs the eval from the Actions tab, and only when someone starts it. It triggers on `workflow_dispatch` alone, with one `model` input that names the Workers AI model. It runs on no push, pull request or schedule. Its permissions are `contents: read`. It checks out the default branch with `persist-credentials: false`, sets Vite+ up with the pinned action, and runs one step. That step passes the existing `AI_GATEWAY_ACCOUNT_ID` and `AI_GATEWAY_API_TOKEN` secrets to `vpx apps/factory/scripts/eval.ts --model <input>`, writes the report's Markdown to the run's step summary, and uploads the report directory as the run's artifact. It writes nothing else to GitHub or Cloudflare, and deploys nothing.

Start it with the model to measure. Wait for the run (a case takes as long as a build: a clone, an install, a model turn and `vp run ready`), then read the summary or download the artifact. Run the same cases again on the commit with the change, to compare.

## What it cannot measure

The eval runs in Node. It does not run in a sandbox or on the deployed Worker. So it does not exercise the Workflows, the Durable Objects, the sandbox container, the prepare and snapshot path, the queue or anything GitHub does. To see a model's behavior there, such as a turn that the platform cuts off or a sandbox lost mid-turn, use the Workers-runtime tests or a live run. A fix-round case runs the fix turn and its re-review, but not the round's Durable Object records: the implementer's own report and the earlier round's findings are not in the case, so the fix prompt shows neither, and a second round's `earlier` section is untested by the set.
