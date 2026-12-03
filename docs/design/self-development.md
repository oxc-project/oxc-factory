# Design: self-development

Status: proposal for the maintainers to decide on. Nothing here is built.

Self-development and self-improvement are two loops:

- **Self-development** (this document): people set the direction, meaning a feature or a goal. The factory plans it, builds it, reviews it, and lands it.
- **Self-improvement** ([self-improve.md](self-improve.md), #24): the factory reads what already runs in production and proposes fixes from that feedback.

The two share one build path (§7).

Each statement is marked as one of these:

- **[code]**: checked against `main` at a9013cd, or against the restacked `factory-foundation` branches where that is named: `wip/factory-foundation-restack-t10` (Stack A) and `-t12` (Stack B). Those branches are not merged yet.
- **[run]**: observed in the factory-foundation run, a hand-driven version of this design. In that run a setup session planned 89 tasks on a board branch, worker sessions built and reviewed them, and the user approved design points and pushes.
- **[proposed]**: part of this design.
- **[unverified]**: an assumption that still needs checking.

## 1. Direction input

A direction is a GitHub issue opened from an issue form, `.github/ISSUE_TEMPLATE/direction.yml` **[proposed]**. The form has these fields:

- **Goal**: what should be true afterwards, in a few sentences.
- **Constraints**: what must not change, the budget, and the deadline.
- **Done conditions**: checkable statements, such as "`vp run ready` passes" or "a `/triage` run on a confirmed bug opens a PR".
- **Out of scope**: what the plan must not include.
- **Design doc** (optional): a path under `docs/design/` on the default branch. The planner reads the doc at that commit, the same way review reads its skill from the base commit **[code]**.

Anyone can open the issue. Planning starts only when someone with write access, checked live with `hasWriteAccess` **[code]**, comments `/plan`. Triage checks reruns the same way in `load-issue`, because webhooks report private organization members as contributors **[code]**. The run pins the issue body as it was at that comment, by its `updated_at` and a hash. A later edit of the body needs a new `/plan` **[proposed]**.

The issue text is still untrusted. A writer's `/plan` covers the issue body, not the comments of other people under it. The prompt wraps the body as triage wraps `<issue>` **[proposed]**.

## 2. Planner

A new `DevelopWorkflow` begins with a plan phase **[proposed]**:

1. load-direction
2. prepare: a read-only checkout of the default branch
3. read-skill: `.agents/skills/develop/SKILL.md` from the default branch
4. plan: `step.prompt` with a schema
5. validate-plan
6. publish-plan

The plan has the same shape as this run's board **[run]**. Each task has these fields:

| Field        | Meaning                                                                                                                             |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| `id`         | `t01`, `t02`, …; fix and review tasks are added later by the Workflow, never by the planner                                         |
| `title`      | one line                                                                                                                            |
| `depends_on` | task ids                                                                                                                            |
| `files`      | the file area: path prefixes the task may change                                                                                    |
| `brief`      | the problem, the done conditions, and what to read first                                                                            |
| `done`       | checkable conditions, a subset of or a step toward the direction's own                                                              |
| `gate`       | `vp run ready` by default; extra commands only from the repository's skill                                                          |
| `human`      | `true` when the file area touches the safety floor (§6). The task is built, but a person merges it and answers every question in it |

validate-plan is the Workflow's check, in code, not the planner's promise **[proposed]**:

- the dependencies form a DAG;
- tasks that can run at the same time have disjoint file areas. This run's two stacks "share no files" **[run]**;
- no task's area is under a path the policy forbids to every agent;
- every task whose area touches the floor is `human: true`;
- the plan stays under a cap: tasks per direction, and total sandbox minutes.

publish-plan writes the board to a `factory/plan-<issue>` branch, as `board.json` and `tasks/<id>.json`, through `commitChanges` **[code, t03]**. It then posts a summary on the issue, which goes through `neutralize()` **[code]**. The Workflow is the board's only writer; agents return data to it. In this run, every worker wrote to the board branch and the dispatcher had to reconcile them **[run]**.

Plan approval: a writer comments `/approve <board-sha>` **[proposed]**. An approval names the commit, so a plan that changed after the comment is never what was approved. This follows the user's rule that anything changed after a confirmation needs a new one.

## 3. Implementer

The implementer generalizes triage's fix path **[code]**: reset-workspace → fix (`step.prompt`) → verify → pull-request → hand-off to review. For each ready task it runs **[proposed]**:

1. **prepare** on the task's base commit. On a fresh sandbox (t01), with the repository's environment from the default branch (t09) **[code]**.
2. **read-task**: from the approved board commit, not the branch tip.
3. **build**: `step.prompt` with the brief and the done conditions.
4. **verify**:
   - the gate;
   - `changedFiles(headSha)` against the cloned commit, not the movable HEAD **[code, t03]**;
   - `policyViolations()` with a new rule: the task's `files` is an allowlist. In this run, "Files: only …" was a sentence in a brief **[run]**. Here a change outside the area fails the task.
5. **pull-request** on `factory/dev-<issue>-<id>`, through `commitChanges`, `moveBranch` (compare-and-swap) and `openOrUpdatePullRequest` **[code, t03]**.
6. **request-review**: hand the PR to the review agent directly, as triage does, since review ignores bot senders **[code]**.

**No stacked branches in v1** **[proposed]**. A task starts only when every task it depends on has merged to the default branch, and it bases on that commit. Parallelism comes from independent tasks. The reason is this run's history:

- the auto-mode permission check denied the force-pushes that rebasing fixed layers needed, twice **[run]**;
- the user then chose fast-forward-only fixes and "one restack at the end". The restack needed its own session, its own approval of 8 force-pushes, conflict notes passed along from the fix tasks, and moving `pr.ts` hunks by hand across a file split **[run]**.

Basing on merged work removes the rebase, the force-push and the restack. The cost is wall-clock time: a dependent task waits for a merge. Stacks can come back in a later phase (§8).

## 4. Review and fix loops

Every task PR goes through the existing review agent **[code]**. A `blocking` finding, or a verdict other than `approve`, adds a fix task to the board, `f<id>`, which the Workflow creates **[proposed]**:

- It fixes every blocking finding in the review. Its result reports each one as fixed (with a SHA), refuted (with evidence), or won't-fix (with a reason), as this run's standing rule asks **[run]**.
- It only adds commits to the PR's branch: fast-forward, never a force-push **[run]**.
- The review after a fix round reads only the new commits and checks them against the findings already settled **[run]**.
- At most **2 automatic rounds per task**. After the second, the remaining findings go to a person on the direction issue as a question with options, and the task waits **[run]**.

The cap comes from this run's churn **[run]**:

- 12 implementation layers took 89 board tasks.
- t03's branch took 7 fix tasks.
- t12's took 5, and every round of its text-defusing deny-list found a new bypass.
- What ended the churn each time was a person choosing a structural fix over another patch:
  - "Bar all factory source" instead of a per-file list (rf03b);
  - "defuse everything" instead of skipping code blocks (rf05b).

The design copies that: after two rounds, it asks whether to keep, trim or replace the change, instead of starting round three.

## 5. Human checkpoints

| Checkpoint                                                        | How a person answers                                                                                                                             | Who                  |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------- |
| Start planning                                                    | `/plan` on the direction issue                                                                                                                   | writer, checked live |
| Plan approval, and any change to an approved plan                 | `/approve <board-sha>`                                                                                                                           | writer, checked live |
| Design questions from the planner, an implementer or the cap (§4) | the Workflow posts the question with lettered options; a writer replies `/answer <qid> <letter or text>`, quoted into the board's `decisions.md` | writer, checked live |
| A task marked `human`, or any change to the policy file (§6)      | review as usual; the factory never merges it                                                                                                     | maintainer           |
| Every merge to `main` of this repository                          | a maintainer merges by hand, because a merge deploys with secrets **[code]**                                                                     | maintainer           |

The Workflow waits for an answer through `step.waitForEvent`, and the webhook route delivers the comment to it **[proposed; unverified: the wait limits for a run that waits days]**.

In this run, approvals came from the user's own session, or were relayed between sessions with the user's words quoted. Opening a PR needed the user's approval in the session that opened it **[run]**. In the factory, the approval is the comment itself: a GitHub identity checked live, pinned to a commit. That is the check the relays stood in for.

## 6. Safety model

This holds when the repository is oxc-factory, which is the case that matters: the factory building itself.

**The floor** is what no factory run can change without a person merging it **[proposed, mostly code]**:

- the merge gate: `mergeDecision()`, the eligibility check, `branches.ts` **[code]**;
- the change pipeline's bars: `protected.ts`, `changes.ts`, `manifests.ts` **[code, t03]**;
- the run queue's authority checks **[code, t06]**;
- `.github/`, `.agents/` (skills, `environment.json`, and the policy file t14 is adding), and `.vite-hooks/` **[code]**;
- every build config, and every file that runs at install, test or build time **[code, t03]**.

Today these rules hold it **[code]**:

- An App-authored PR is eligible to merge only as a triage fix from `factory/triage-<n>`, with only the App's commits. A `factory/dev-*` PR is therefore never auto-merged.
- `.github/`, `.agents/` and `.vite-hooks/` never merge automatically, for anyone.

Self-development adds no merge path in v1–v3.

**Why the whole of `apps/factory/src/` is on the floor** **[code, t03]**: "every module bundled into the Worker runs in the same isolate as the merge gate … a list of safety files always misses one". A self-development task may change factory code, but only as a `human: true` task. On other repositories, the floor is that repository's policy file, plus the always-forbidden prefixes.

**How it holds while the factory builds itself:**

- **The judge is the deployed Worker, not the PR.** A PR that loosens `mergeDecision()` is reviewed and gated by the version on `main`. The new gate runs only after a person merges it and the deploy runs **[code]**.
- **Instructions come from the default branch.** The skill, the environment and the policy are read at the default-branch commit, never from the PR or the workspace. A task cannot instruct its own reviewer **[code for skill and environment; proposed in t14 for the policy]**.
- **The plan is data the Workflow checks** (§2), and the task's file area is enforced on the diff (§3). A planner that puts a floor file in a non-human task fails validate-plan. An implementer that strays fails verify.
- **No credentials in the sandbox or the agent's tools; every write is made by a Workflow step** **[code]**.
- **The planner's own skill and this design's gates are floor files.** The factory can propose changes to how it plans, but only a person can merge them.

## 7. How self-improvement feeds in

t13's agent ends in a report, then in skill or code PRs **[proposed in self-improve.md]**. With this design, a finding takes one of two routes **[proposed]**:

- **A small fix** becomes a task proposal on a standing `maintenance` direction, with a file area, done conditions and its evidence links. The self-improver opens nothing that builds on its own: a writer still approves the board commit that adds the task. After that it runs through §3–§4 like any task.
- **A larger change** becomes a draft direction issue. Triage ignores bot-opened issues **[code]**, and planning needs a writer's `/plan`, so nothing starts without a person.

This removes self-improve.md's own v2/v3 build steps: it reports and proposes, and this pipeline builds. Its path bar stays, as the planner's validate-plan rule for tasks it proposes.

## 8. Phases **[proposed]**

Each phase is one PR, and a maintainer enables it. Phase 0 is outside this design: the factory-foundation PRs (t08) land first, since every phase builds on t03's pipeline, t06's run base, t09's environments and t14's policy file.

1. **Plan only.** Direction form, `/plan`, planner, validate-plan, board on `factory/plan-<n>`, `/approve`. No build.
   - Done when two real directions have been planned, and a maintainer approved each board with at most small edits.
2. **Build independent tasks.** Implementer, review hand-off, fix tasks with the 2-round cap, questions on the issue. Tasks wait for their dependencies to merge, and nothing auto-merges.
   - Done when a direction of at least three tasks has landed, a maintainer merged every PR without editing its code, and no task needed a third round.
3. **Progress and resumption.** A board summary on the issue after each step, a scheduled check like this run's dispatcher, and stopping or replanning by command.
   - Done when a run survives a deploy, and a stuck task mid-direction without a person rebuilding its state.
4. **Auto-merge off the floor, on other repositories.** A new eligibility, `planned-task`: an App PR from `factory/dev-*` with only App commits, whose task is in an approved board, whose diff is inside its area, and which touches nothing on the floor. It is a change to `mergeDecision()`, so a maintainer merges it, and it never applies to oxc-factory's own floor.
   - Done when a full direction has landed on one other repository with no hand merges, and no floor path was touched.
5. **Stacks, maybe.** Only if waiting for merges in phase 2 proves too slow. It needs force-push rights for `factory/dev-*` and a restack step in code.

## 9. Open questions

1. **Where the board lives:** a `factory/plan-<n>` branch, which can be read and diffed on GitHub, or Durable Object storage, or D1? The branch gives the approval a commit to pin to.
2. **Who approves:** any writer, or the CODEOWNERS of the plan's file areas, as feature requests are assigned today **[code]**?
3. **Concurrency:** one direction at a time per repository, or several with disjoint areas?
4. **Cost caps:** a limit per direction in tasks, sandbox minutes and model tokens. This run's 89 tasks for 12 layers suggests capping fix tasks separately.
5. **Replanning:** may the planner add tasks after approval, each needing a new `/approve`? Or does a finding outside the plan always become a new direction?
6. **Directions across repositories:** for example a Rolldown bug whose cause is in Oxc. The factory serves one repository today **[code]**.
7. **Docs conflicts:** this run told every layer to expect rebase conflicts in `AGENTS.md` and `README.md`, because each task updates both **[run]**. Should the planner give docs to one final task, or let each task update them?
