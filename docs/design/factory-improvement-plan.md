# Design: improving how the factory develops software

Status: agreed with the maintainer on 2026-12-08, after the first end-to-end live test on #43. Phase 0 is built, and so are phase 1, the Workers-runtime tests in `apps/factory/src/workers-test/` that `vp run ready` runs ([workers-tests.md](../workers-tests.md)); phase 3, the questions-first flow ([plan-questions-first.md](plan-questions-first.md)); and phase 4, the fewer manual steps: the #76 suggestion of `plan: run` or `implement: run` on an accepted feature request, the #78 hand-off of a confirmed bug to the build path, with triage's own fix path removed, and the mid-run label checks that stop a run once a writer hands the issue to the plan agent. Phase 4 landed the auto-merge widening for docs only: `auto_merge["planned-task"]` lists `README.md`, `AGENTS.md` and `docs/**/*.md`, and no test files, because the deploy ran every test in the same job, before the step that holds its secrets. Since 2026-12-11 the deploy runs its tests in a job without secrets, and the list adds the factory's and the website's test files ([policy.md](../agents/policy.md)). Every bug board waits for a writer's `plan: approved`, whoever filed the bug, since the triage hand-off never approves ([plan.md](../agents/plan.md), [triage.md](../agents/triage.md)). Phase 2, the model work, is built except for the eval as a manual Actions workflow — `.github/workflows/eval.yml`, a `.github/` diff a person applies — and the model-per-agent choice that eval would settle: compaction and Workers AI's 413 as an overflow, the eval's cases and runner ([eval.md](../agents/eval.md)), and per-agent models ([models.md](../agents/models.md)) are in. §5 records the maintainer's answers, and §3 and §4 apply them.

## 1. What the #43 test showed

#43 asked for a rebase agent. Between 03:15 and 12:35 UTC the factory planned it into a 9-task board, the maintainer approved it at 09:50, and four tasks (t01–t04, #68, #69, #70, #75) were built, reviewed and merged by hand. t05, the wiring task, failed twice; t06 and t08 wait on it, and t07 and t09 are for a person to build. Meanwhile twelve factory pull requests were merged to keep the test going (#60–#67, #71, #74, #77, #79), each found, fixed, reviewed, merged and deployed while the board waited, and four issues were filed (#73, #76, #78, #80).

The factory's security rules held throughout: nothing merged that the merge gate should have refused, and every write went through the Workflow. What failed was everything around them. Four of the planner's nine runs failed or were refused, and a fifth plan run failed before reaching the planner; a maintainer needed someone else's Cloudflare account to learn why a run failed; most of the nine hours went to fixing the factory, not to building the feature; and every step a person takes (labels, answers, merges, retries) was taken by the maintainer, through a chain of agent sessions that each asked them again.

The findings group into six causes. The F numbers are the live test's (coordination log, `coord/factory-m1`).

| Cause                                        | Findings                                             | Cost on #43                                                                          |
| -------------------------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------ |
| A. The model and the turn limits around it   | F11, F13, F15, F16                                   | 4 failed or refused planner runs; t05 failed twice; each needed a factory fix first  |
| B. The planning flow                         | F1–F3, F7, F8                                        | 2 re-plans of a whole board for one answer and one path; a 33 KB status comment      |
| C. Failures nobody could see                 | F4, F5, F15's reason, F16's log, logs on one account | every failure waited for the maintainer to copy a log from the website               |
| D. Platform behavior unit tests cannot reach | F6, F9, F12, F14, #80, `/review` from sessions       | a day of lost PR events; a deploy that broke every plan run; #43 closed by a PR body |
| E. Manual steps in the loop                  | every label, answer, merge and retry; t07, t09       | the maintainer approved each step, often twice (once to a session, once on GitHub)   |
| F. Developing and testing the factory itself | 12 fix PRs during one test, no staging               | each fix was tested only by running #43 again                                        |

### A. The model and the turn limits around it

All five agents run on one model, `@cf/zai-org/glm-5.3` on Workers AI (`MODEL` in `sandbox-agent.ts`). Four findings are this model, or the limits wrapped around it, failing in ways the factory then misread:

- **F11**: the planner "did not finish" in 3 of 7 runs, about five minutes in. #65 added the classification of a turn's error, but the cause is still unproven: no failure recurred after it deployed. #65's reading of the code names three candidates: a context overflow (Think compacts only with `contextOverflow.reactive`, which the agents do not set, and Workers AI's 413 does not match Think's overflow pattern), the model ending without the output tool, or transient API errors using up Think's 5-minute no-progress budget.
- **F13**: the model ignored the schema's 4,000-character brief cap twice, and the run gave up (#66 removed the cap and bounded the whole comment instead).
- **F15**: the build ran out of its 80 tool steps, and the factory recorded "cannot be built" without a retry (#77 sizes the budget by task and continues a turn that runs out).
- **F16**: the model ended a turn without calling `think_final_answer`, though `tool_choice` was `required`. The fix in progress continues the turn once more.

Each was fixed where it surfaced, one at a time, after a failure on the live board. The common gap is that nothing measures the model: the factory records no tokens per turn, no finish reason, no context size at failure, and has no set of tasks on which to compare one model, prompt or limit with another. Until it does, every model problem will be found the way these were.

### B. The planning flow

The planner writes the whole board, questions and tasks together, before anyone answers anything. On #43 it planned eight tasks on its own recommendation for q1; the maintainer answered d, and every task was thrown away for a second six-minute run (F8). A wrong path (`agents/` for `.agents/`, F1–F3) also meant a whole re-plan. A writer's comment that already answered q1 was not followed, and the unchosen recommendation was carried over (F7, fixed in #62). The status comment, which carries every brief whole, reached 33 KB on the approved board: the boxes a maintainer must tick sit among nine task briefs.

The questions-first note ([`plan-questions-first.md`](plan-questions-first.md)) already designs the fix: a questions round with no tasks, answers recorded without a planner run, a box that accepts the recommendations, patched detail answers, and a short comment with the details on the board page. The maintainer accepted its four recommendations (§5, Q4).

### C. Failures nobody could see

A failed run said, at first, nothing about why (F4, F5), and later a fixed phrase ("the planner did not finish"). The cause was always in the run's log, and the logs live in a Cloudflare account that belongs to another person: the maintainer read them on the website and pasted them into #43 (comments 7516142719 and 7516795701), and the agent sessions working on the factory could read none of them. F15's reason ("the sandbox's tools were removed partway through") and F16's error (`no-output`) both reached the fix workers that way.

#65, #71 and #77 now put a failure's kind, the build's stage and an implementer's refusal on GitHub. What remains is access: whoever maintains the factory, people and their sessions, must be able to read its logs and run state without the account owner.

### D. Platform behavior unit tests cannot reach

The unit tests cover pure modules only and run in Node (`apps/factory/vite.config.ts` leaves the Workers plugin out in test mode). Every finding in this group is behavior they cannot see:

- **F6**: `trackSteps()` called `.apply` on a Workflows `step` member, which is an RPC stub. Every plan run failed at load-direction after #60 deployed. It was proven only in a local workerd.
- **F9**: `main` requires a merge queue, so the review agent's `pulls.merge` got 405.
- **F12**: a PR body saying it "doesn't fix #43's failures" closed #43 on merge.
- **F14**: GitHub's new default policy blocked the relay's `pull_request_target`, so for a day no pull request event reached the factory. The failure showed only as `startup_failure` runs nobody watched.
- **#80**: the rebase route t01 built is reachable from nothing.
- Agent sessions cannot post `/review` or `/triage`: the cloud proxy appends a footer, and the routes need the comment to be exactly the command.

Each was found by the live board stopping. None needed the model to reproduce: a deployment of the same code on a repository with the same settings would have found F6, F9 and F14 before #43 did, and a check that every route has a sender would have found #80.

### E. Manual steps in the loop

M2 chose, on purpose, to keep every human step manual for the first features: a writer adds each label, answers, and merges each task's PR (`auto_merge["planned-task"]` is empty), and re-adds `plan: approved` to retry a task out of retries. On #43 this meant at least 15 human actions on GitHub for four merged tasks, before counting the factory's own PRs. Two of the nine tasks (t07, the skill; t09, the relay) are `build: "person"` because they touch `.agents/` or `.github/`, so the board can never finish without a person writing code. Dependent tasks wait for their dependencies to merge, so a person's merge latency is on the critical path of every chain (t01–t04 → t05 → t06 → t08).

On top of GitHub's steps, the maintainer approves the agent sessions' actions: each PR, label and merge a worker proposes, sometimes twice when a relayed approval was refused and the worker asked again in its own session.

### F. Developing and testing the factory itself

Every fix during the test was verified by `vp run ready` and then by running #43 again in production. There is no second deployment, no test repository, and no way to replay a run. Twelve fixes went to `main` in nine hours, each deploying with secrets, several reviewed in two or more rounds, and #43's board waited for each deploy. The process that builds the factory (a coordinator, workers, reviewers and fix rounds in agent sessions) also costs: the M2 stack took 30 worker sessions and $74, and the security-sensitive fixes took up to 8 review rounds.

## 2. How comparable systems handle this

Few public systems document these problems, and none documents a pipeline as long as this one (plan, build, review, fix, merge). What they do document points the same way as the recommendations below.

**Plan before build, but cheaply.** Devin's interactive planning and Jules' plan review show a plan before any code and let the user refine it in conversation; both proceed on their own after a short timer unless the user stops them ([Devin](https://docs.devin.ai/work-with-devin/interactive-planning), [Jules](https://jules.google/docs/review-plan/)). Factory.ai's specification mode is opt-in and approved or rejected as a whole ([Factory](https://docs.factory.ai/cli/user-guides/specification-mode)). None writes a multi-task board before asking its questions; the factory's human approval gate is stricter than theirs, which is a reason to make the questions round cheap, not to drop it.

**Limits are explicit, and context is managed.** OpenHands summarizes the middle of a long history once it passes a size, keeping the first and the most recent events ([condenser](https://docs.openhands.dev/sdk/guides/context-condenser)); mini-SWE-agent stops on a step or cost limit and, on malformed output, appends the error to the conversation and lets the model try again rather than failing the run ([notes](https://shekhargulati.com/2025/09/01/notes-on-mini-swe-agent)). Copilot's coding agent caps a session at 59 minutes ([docs](https://docs.github.com/en/copilot/concepts/agents/coding-agent/about-coding-agent)). The factory had the limits but neither the compaction nor the repair turn.

**Fix loops are driven by people, and merging stays human.** Copilot iterates when a writer mentions it on its PR, cannot approve or merge its own PR, and its PRs' workflows wait for a writer's approval ([review docs](https://docs.github.com/en/copilot/how-tos/use-copilot-agents/coding-agent/review-copilot-prs)). Codex starts a new task from `@codex fix …` on a PR ([Codex](https://developers.openai.com/codex/integrations/github)); Cursor's Bugbot Autofix proposes or pushes fixes but does not merge ([Cursor](https://cursor.com/blog/bugbot-autofix)). No system found auto-merges agent PRs, so the factory's scheduler-driven fix rounds and its path-by-path `auto_merge` are already ahead of them; the gap is evidence for widening it, not the mechanism.

**Visibility is a session log the user can open.** Copilot links its session log, with every tool call, from the PR, readable by anyone with access to the repository. The factory's equivalent is the run page, readable today only by the account's owner.

**Evaluation before rollout.** Anthropic's guidance is to test agents "extensively in sandboxed environments" and to iterate on measured performance ([Building effective agents](https://www.anthropic.com/engineering/building-effective-agents)); SWE-bench-style harnesses such as mini-SWE-agent score an agent on a fixed set of tasks with saved trajectories. No vendor documents a staging pipeline for a GitHub-integrated agent; §3F describes what the factory does instead.

## 3. Options and recommendations

### A. Model reliability

| Option                                                                                                                      | For                                                       | Against                                                        |
| --------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- | -------------------------------------------------------------- |
| A1. Keep fixing each failure as it appears                                                                                  | No new work                                               | What #43 did; every finding costs a live failure               |
| A2. Instrument every turn: tokens in and out, context size, finish reason, step count, tool-call errors, in `turn-end` logs | Cheap; proves F11's cause; makes the next choice evidence | Fixes nothing alone                                            |
| A3. Enable Think's reactive compaction and match Workers AI's 413 as an overflow                                            | Removes the likeliest F11 cause                           | Compaction can drop what the planner read; needs A2 to verify  |
| A4. Choose the model per agent (#73), and use a stronger model for plan and build                                           | Planner and builder do the hardest work                   | Cost; another provider means AI Gateway and new failure shapes |
| A5. A small eval set of directions and tasks, run against a model, prompt or limit change before it ships                   | The only way to compare models                            | Needs somewhere to run (§3F); costs model time per run         |

**Recommendation:** A2 now, A3 behind it, then A5 and A4 together: #73's per-agent model is worth building only once an eval set says which model is better for which agent. To prove F11's cause, A2 must log the prompt's token count at each step and the error kind; an overflow shows as a failure at a token count near the model's window, a no-output as `no-output` with a small count, an API error as its status.

Two smaller changes follow from F13 and F16. A schema limit the model ignores should be enforced by the factory, not by the schema alone; #66 did that for briefs. And any required output should get one bounded repair turn before the run fails, as `fix-plan` already does for validation; the F16 fix does this for `no-output`.

### B. The planning flow

| Option                                                                         | For                                                      | Against                                   |
| ------------------------------------------------------------------------------ | -------------------------------------------------------- | ----------------------------------------- |
| B1. Questions first, as the questions-first note designs (five PRs, ~3–4 days) | Plans nothing on a guess; answers cost seconds, not runs | The largest change in this plan           |
| B2. Only the note's PR 5: a short status comment, details on the board page    | Cheapest win; independent of the rest                    | Leaves whole re-plans                     |
| B3. Feedback patches a task in place, without re-planning the board            | Fixes F1–F3's kind of finding in seconds                 | A patch can break the board's consistency |

**Recommendation:** B2 first (smallest, unblocks reading the board), then B1's questions round. Fold B3 into B1's patch PR, for option ticks only, as the note proposes. The planner's tasks should also be sized against the build's step budget: t05, an L task named "wiring", is the task that ran out of steps. A planner rule ("a task whose brief lists more than N files or two subsystems is split") with `validatePlan()` checking a measurable proxy (files per task) is cheap.

### C. Seeing what goes on

| Option                                                                                                           | For                                                    | Against                                                  |
| ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ | -------------------------------------------------------- |
| C1. Move the factory to a Cloudflare account the maintainers share, or grant them read access to the current one | Logs, Workflows and containers readable by maintainers | An account decision outside the code                     |
| C2. A read-only log endpoint on the factory, behind Access, that sessions can call with a service token          | Agent sessions can diagnose without a person           | Another endpoint with secrets; logs carry untrusted text |
| C3. More on GitHub: each run's failure kind, step and stage, in fixed phrases                                    | Already mostly done (#65, #71, #77)                    | Never the full cause; fixed phrases only, by design      |

**Decision:** C2. The account stays as it is for now (§5, Q1), which rules out C1: phase 0 adds a read-only log endpoint behind Access, and sessions call it with a service token they get through `request_credential`. C3 stays as it is: GitHub must never show an error's text, and a maintainer needs the full log anyway.

### D. Platform behavior

| Option                                                                                                                                                             | For                                                   | Against                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------- | --------------------------------------------------------------------- |
| D1. Workers-runtime tests: run the Workflows and Durable Object wiring in workerd (the Workers Vitest pool or `cf` dev), with GitHub and the model faked           | Catches F6's class in CI                              | A second test mode to keep working; the vite config excludes it today |
| D2. A staging deployment: a second Worker, App installation and relay on a test repository with the same rulesets (merge queue, required checks, default policies) | Catches F9, F14 and wiring like #80 before production | A second App and account setup; drift between the two repositories    |
| D3. Static checks: every route reachable from the relay's `if`, every label the code names exists, no closing keyword in the factory's own PR text                 | Cheap, in `vp check`                                  | Narrow                                                                |
| D4. Watch the relay: alert when a relay run ends in `startup_failure` or delivers nothing for a day                                                                | Would have caught F14 in an hour                      | Needs a place to alert                                                |

**Decision:** D3, D4 and D1, in that order. D3 and D4 are hours. D2 is dropped: the maintainer does not want a second App, Worker and test repository to keep (§5, Q5), so platform behavior is tested by D1 and then in production, by small directions (§5, Q6).

### E. Manual steps

| Option                                                                                                                        | For                                                                   | Against                                                           |
| ----------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- | ----------------------------------------------------------------- |
| E1. Widen `auto_merge["planned-task"]` path by path, starting with docs and tests                                             | M2's own rollout plan; each path is one policy line                   | A planned task merges code with no person reading it              |
| E2. Retry a transient failure (model API error, no-output, sandbox) without spending the task's retry or needing a label      | Removes the `plan: approved` re-add for infrastructure                | Must not loop on a real failure; needs A2's kinds                 |
| E3. The factory drafts `build: "person"` tasks under `.agents/skills/` as a PR a person must merge                            | t07's kind of task no longer needs a person to write it               | Touches the triage floor; `.agents/` steers the agents themselves |
| E4. Standing delegation for factory development: the coordinator merges a bug fix once its gate, CI and the review agent pass | Removes the session approvals r2's delegation already removed for #43 | The user gives up a look at each fix                              |

**Decision:** E2 now; it is the one with no trust cost. E1 after the eval set exists, for `docs/` and test files first. E4 is standing (§5, Q2): a factory bug fix merges once its gate, CI and review pass; features and design or security changes still go to the maintainer. E3 for `.agents/skills/` only, with `merge: "person"`; for a `.github/` task the factory drafts the diff as text, in the pull request body or a comment, and a person applies it (§5, Q3). Branch workflows run with secrets before review, and pushing them needs the App's Workflows write permission, so the factory never pushes under `.github/`.

### F. Developing and testing the factory

The rule today is "verify with `vp run ready`, then on a real issue". The plan adds two layers between them, without a staging deployment (§5, Q5):

1. **Workers-runtime tests (D1).** The Workflows and Durable Object wiring run in workerd in CI, with GitHub and the model faked. This is where F6 would have been found. F9, F14 and #80's kind of finding, which need GitHub's settings, are left to D3, D4 and the small production directions of §4.
2. **An eval set for the agents.** Ten to twenty directions and tasks with known good outcomes, from the factory's own history (#43's tasks t01–t04, the #72 fix, earlier triage fixes), run against a model, prompt or limit change by a manually started Actions workflow in this repository. Scored on: run finished, board passed `validatePlan()` first time, task built in its budget, review verdict, CI passed. Run per change to a prompt, skill, model or budget, not per commit.

Replaying recorded runs (the model's responses saved and played back against new Workflow code) is worth doing later: it makes Workflow tests deterministic without a model, but the factory does not record responses yet.

## 4. Sequenced plan

Sizes are in PRs and rough agent-days, with reviews. Each phase names the signal that says it worked. The baseline is #43: 4 failed or refused planner runs of 9 (and one plan run broken by a deploy), 2 of 6 build attempts failed, 12 factory fixes during one board, about 6.5 hours from `plan: run` to approval and an unfinished board 3 hours after it, and every failure diagnosed from a pasted log.

| Phase                       | Scope                                                                                                                                        | Built by                                                      | Size             | Unblocks                                     | Signal                                                                                 |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- | ---------------- | -------------------------------------------- | -------------------------------------------------------------------------------------- |
| 0. Finish #43, see failures | F16 fix; per-turn metrics (A2); transient retries (E2); log endpoint for sessions (C2); relay watch (D4); static route and label checks (D3) | Agent sessions, now                                           | 4–5 PRs, ~2 days | Every later phase's measurement              | No pasted logs; every failed run has a cause in its log; #43's board done              |
| 1. Runtime tests            | Workers-runtime tests (D1); no staging, no smoke suite                                                                                       | The factory, as a direction                                   | 1–2 PRs, ~2 days | Testing the wiring without a live board      | No platform bug of F6's kind found in production; no fix PR merged while a board waits |
| 2. Model                    | Compaction and Workers AI's 413 as an overflow (A3); eval set as a manual Actions workflow (A5); per-agent model (#73) chosen by the eval    | The factory, as a direction                                   | 3–4 PRs, ~3 days | Choosing a model on evidence                 | Planner runs finishing first time ≥ 90 %; build attempts failing on the model ≤ 10 %   |
| 3. Planning                 | Short status comment (#89, questions-first PR 5); questions round (PRs 1–3); detail patches (PR 4); task size rule                           | #89 by a session now; the rest by the factory, as a direction | 5 PRs, ~4 days   | Boards that do not plan on a guess           | Planner runs per approved board ≤ 2; status comment under 10 KB; no task thrown away   |
| 4. Fewer manual steps       | `auto_merge["planned-task"]` for docs and tests (E1); confirmed bugs through the build path (#78); triage suggests the label (#76)           | The factory, as a direction                                   | 3 PRs, ~2 days   | Boards that finish without a person per task | Manual actions per merged task ≤ 2; approval to last merge under a working day         |

Beside phase 0, a session also builds the E3 rule (§3E): the factory may build `.agents/skills/` tasks, which a person merges, and drafts `.github/` diffs as text. It changes the factory's security rules (`protected.ts`, `validatePlan()`, the area and policy checks, `AGENTS.md`), so the maintainer approves its pull request.

Phase 0, #89 and the E3 rule are built by agent sessions because they unblock the factory's own loop. Phases 1–4 are then built by the factory itself, each as a direction of three to five tasks. Phase 0 goes first because every other signal needs its metrics. Phase 3 can run beside 1 and 2: it touches the plan agent only, and its changes are what the eval's planning cases measure. Phase 4 waits for 2, since widening auto-merge before the model is measured trusts what we cannot yet see.

The next live test is a direction of three to five tasks in production, after phases 0 and 3 (§5, Q6). Each phase the factory builds is also a live test.

Issues map onto the phases as follows: #89 is phase 3's first item, built now by a session; #73 is in phase 2; #76 and #78 are in phase 4; #80 and #93 close once the merge queue has been checked live; #25 is the umbrella issue.

## 5. Decisions

The maintainer answered these on 2026-12-08.

**Q1. Which Cloudflare account should run the factory?** The logs and Workflows live in another person's account, so only they, through the website, can read a failure. The note recommended moving to an account the maintainers share, or getting read access granted. **Answer: not now.** Phase 0 adds the read-only log endpoint instead (C2).

**Q2. Should factory bug fixes merge without a per-PR approval?** r2's delegation for #43 (the coordinator merges a fix once its gate, CI and review pass) removed most of the session approvals. **Answer: yes.** It is standing for bug fixes to the factory; features and design or security changes are still approved by the maintainer.

**Q3. Should the factory draft `.agents/skills/` tasks?** Today a task under `.agents/` is built by a person (t07). **Answer: yes, for `.agents/skills/` only, merged by a person.** For `.github/`, the factory drafts the diff as text and a person applies it.

**Q4. The questions-first note's four questions.** **Answer: its own recommendations**: start the tasks run when every design question is answered or the plan box is ticked; patch option ticks only; move task details to the board page; 3 design questions per round, 2 rounds.

**Q5. A test repository for staging.** The note recommended a private test repository set up as this one is, with a second App installation and Worker. **Answer: no staging.** Phase 1 keeps only the Workers-runtime tests, with no staging deployment and no smoke suite.

**Q6. Where does the next live test run?** **Answer: a 3–5 task direction in production, after phases 0 and 3.** Each phase the factory builds as a direction is also a live test.
