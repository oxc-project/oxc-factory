# Evaluation: how the factory should develop itself

Status: evaluation for the maintainers. It compares options and recommends one. Nothing here is built.

The question: should the factory develop itself through a coordinator per feature thread that people talk to on GitHub over many turns? This document compares that with the alternatives. [self-development.md](self-development.md) (option A) is left as drafted.

The factory would take the coordination mechanism used in this run, not the session skills' exact rules. The mechanism is:

- a thread;
- a coordinator;
- a board;
- a dispatcher;
- one-shot workers;
- reviews with capped fix rounds;
- recorded decisions;
- approvals.

Its details adapt to what a Worker and a GitHub App can do.

Each claim is marked:

- **[code]**: checked in the code. The sources are:
  - `main` at a9013cd;
  - Stack A's layer `factory-foundation/t14-repo-policy` at cb7af03 ("on t14");
  - the layer above it, `factory-foundation/t17-review-fixes-a` at 35ff130 ("on t17");
  - Stack B's layer `factory-foundation/t12-closing-keywords` at a4610de ("on t12").

  Paths are under `apps/factory/src/` unless another path is given. None of these branches is merged.

- **[docs]**: checked in GitHub or Cloudflare documentation, or in the published `@cloudflare/think` 0.24.0 or `agents` 0.34.1 package.
- **[run]**: from this run's board, `coord/factory-foundation`, as of 2026-12-04 01:35 UTC unless a later time is given. **[approximate]** marks a count read from board timestamps or entries by hand.
- **[proposed]**: part of this evaluation's design, not built.
- **[estimate]**, **[inferred]** or **[unverified]**: not checked.
- A compound tag such as **[code; not tested]** names the source and its limit.

## The options

- **A. Pipeline.** This is t15's design:
  - `/plan` on a direction issue starts a planner;
  - `validate-plan` checks the plan in code;
  - the board lives on `factory/plan-<n>`, and `/approve <board-sha>` approves it;
  - then come implementation, review and capped fix rounds.

  Each run is short and stateless, and questions go out as `/answer` commands.

- **B. Humans coordinate.** People keep running Claude Code coordinator sessions with a board, as in this run. The factory is the build, review and merge engine.
- **M. The mechanism in code.** The mechanism above runs in the Worker. A coordinator per issue thread talks in prose and proposes board changes and questions; code enforces approvals, caps and merges. It comes in two scopes:
  - **M1, directions only:** a new develop workflow next to bump-deps, triage and review.
  - **M2, the core:** bump-deps, triage and review also become task types under it. A bump is a one-task board, and a triage fix is a small board started from an issue.

decisions.md calls M2 "option C".

## Findings

### 1. GitHub

- **Use an issue, not a Discussion, for the thread.**
  - Repository Discussions have undocumented REST read endpoints. `GET /repos/{o}/{r}/discussions`, `/discussions/{n}` and `/discussions/{n}/comments` exist: on this repository, which has Discussions off, they answer 410 "Discussions are disabled", and their `documentation_url` points to `rest/repos/discussions`. An unknown route answers 404 **[run: probed 2026-12-03]**.
  - That docs page redirects to the Discussions product docs, and GitHub closed the docs request for it without saying whether the endpoints are official ([github/docs#44098](https://github.com/github/docs/issues/44098)) **[docs]**.
  - No REST write endpoint is documented or reported. Commenting goes through GraphQL `addDiscussionComment` with the App's Discussions permission **[docs]**. A REST write was not probed **[unverified]**.
  - The `discussion` and `discussion_comment` webhooks and Actions triggers are in public preview **[docs]**.
  - Issues work over REST and already reach the factory through `relay.yml` **[code]**.
  - GraphQL itself is not the blocker. The App's token can call it **[docs]**, and t03's `moveBranch` already uses `updateRefs` for compare-and-swap (`changes.ts:191-193` on t14) **[code]**. That call has not run against the live API, because these sessions block GraphQL **[run]**.
- **Edited comments.**
  - Today a command is read from the webhook payload, never re-fetched, and edits are ignored (`triage/webhook.ts:64-70`, `review/webhook.ts:88-91`) **[code]**.
  - REST returns a comment's `updated_at` but no edit history **[docs]**.
- **A safe approval** is `/approve <sha>` with four conditions:
  1. the comment is re-read by id at execution time and is unedited;
  2. its author passes `hasWriteAccess` live (`github.ts:150-166`, as triage and review already do for reruns) **[code]**;
  3. the SHA equals the board branch's head at that moment;
  4. every later write is pinned to a SHA, as `pulls.merge({ sha })` already is (`review/workflow.ts:356`) **[code]**.

  Any option with code-checked approvals can do this, and none of it needs a conversation. In B, a typed `/approve` is only a record unless code checks it.

### 2. Cloudflare

- **A per-thread coordinator is supported.**
  - Each thread gets one Durable Object. A Think agent keeps its history in that object's SQLite (up to 10 GB) and hibernates between webhooks **[docs]**.
  - Workflows can wait up to a year in `waitForEvent` **[docs]**. The Agents SDK has `waitForApproval` and `approveWorkflow` (`agents/dist/workflows.d.ts:157-172`) **[docs]**.
  - Cloudflare's own examples split the work the same way: one object per conversation and one per agent loop **[docs]**.
- **Context is the cost.**
  - Think truncates old tool output by default. Summarizing compaction (`onCompaction`, `compactAfter`) is opt-in **[docs]**.
  - The factory uses neither, and wipes the conversation at the start of every run (`resetConversation()`, `sandbox-agent.ts:487`) **[code]**.
  - It also passes no session affinity, so it probably misses Workers AI prompt caching (`sandbox-agent.ts:138-145`) **[code; caching effect unverified]**.
  - A long-lived coordinator over about 20 human turns comes to roughly 200 model calls at about 50k input tokens each, or about 10M input tokens **[estimate]**.
  - Rebuilding the context each turn does not by itself keep it small, because the thread grows. Every option with a thread pays this cost. Two things keep it small **[proposed]**:
    - reading only comments by live-checked writers;
    - keeping a decision summary in the board files.
- **The dispatcher maps directly.**
  - The board becomes the Durable Object's state or a branch, each task becomes a Workflow instance, and approvals become events.
  - `QueuedSandboxAgent`'s rule of one active run and one pending run per object (`run-queue.ts:38`, `:97-102` on t14) is the concurrency model to reuse **[code]**.
- **Parallelism needs an object per task.** One object holds one sandbox, so parallel tasks need one object each **[inferred]**.

### 3. Safety

- **The rules that must hold go in code.**
  - That covers who may approve, the DAG and file-area checks, the caps, the opt-in list and merges.
  - A coordinator's prompt or skill shapes how it talks and plans. Under M it holds none of those rules.
  - A skill is read from the default branch (for review, the PR's base commit on it), and `.agents/` never auto-merges **[code]**.
- **On `main`, an agent can steer a merge of the gate itself.**
  - `eligibility()` makes an App pull request eligible only as a triage fix from `factory/triage-<n>` with only the App's commits (`review/pr.ts:127`, `:139-151` on t12) **[code]**.
  - On `main` and on t14, `apps/factory/src/` is barred only for bump-deps (`.agents/policy.json`'s `bump_deps_forbidden`) **[code]**.
  - So there, a triage fix may change factory source, `mergeDecision()` included, and still auto-merge after an approving review.
  - The extra triage-fix bar, `isSensitivePath`, covers only package manifests, `pnpm-*`, `.pnpmfile.*`, `.npmrc` and build configs (`protected.ts:36-37`, `:68`, `:134-137` on t14) **[code; not tested]**.
  - Issue text, through a triage agent and an approving review agent, can therefore change the gate that judges later pull requests.
- **t17 closes it for this repository, as an interim deny-list.**
  - The user chose it on 2026-12-04 ("A", decisions.md) **[run]**.
  - t17 adds a `triage_human_merge` policy key, set to `apps/factory/src/`, `apps/factory/tsconfig.json` and `tsconfig.json` here (`.agents/policy.json` on t17) **[code]**.
  - Review reads the policy from the base commit at merge **[code: `review/report.ts` on t17]**.
  - A triage fix to factory source still opens a PR, but a person must merge it.
- **Opt-in auto-merge is the planned follow-up.**
  - The user chose it after the snapshot, as the direction for the next run (2026-12-04 01:56 UTC, "A", decisions.md) **[run]**.
  - App pull requests would auto-merge only under paths that the repository's `.agents/policy.json` lists for their type, for example `"auto_merge": { "triage-fix": ["docs/"] }`.
  - The list is empty by default.
  - The policy is read from the default branch, and `.agents/` never auto-merges, so only a person can widen it.
  - The allowlist replaces t17's deny-list, and self-development.md's fixed floor, with a per-repository choice **[proposed]**.
- **A long thread is a larger injection surface.**
  - Today untrusted issue text lives for one run and is wiped.
  - A long-lived coordinator keeps other commenters' text in its context. Compaction can also turn injected text into "facts" in a summary **[inferred]**.
  - This is manageable only if:
    - the coordinator's outputs are proposals, meaning board commits and questions;
    - approvals are checked in code;
    - other people's comments are read only as quoted, untrusted data.
- **A merge-time policy gap, closed in t17.**
  - On t14, review checks the fixed `TRIAGE_FORBIDDEN_PREFIXES` at merge, not the per-repository `triage_forbidden` policy (`review/report.ts:85` on t14) **[code]**.
  - t17 checks the base commit's policy at merge (`review/report.ts` on t17) **[code]**.
- **No staging deploy or rollback.**
  - A merge to `main` deploys to production with secrets **[code: `.github/workflows/deploy.yml`]**.
  - decisions.md lists a staging deploy with a smoke test and rollback as not done **[run]**.
  - More automated merges raise the cost of a bad one.

### 4. What this run showed **[run]**

- **Size and time.**
  - 18 main tasks (t01–t18: code layers, docs, the final review and the PR task) took 13 reviews, 41 fix tasks and 41 fix reviews, plus a restack.
  - The board ran from 15:52 on 12-03 to 01:35 on 12-04, about 9.7 hours. About 5 of them were spent waiting for the user, by the gaps between board entries **[approximate]**.
- **Decisions.**
  - The user made 4 decisions at setup and about 27 mid-run **[approximate]**.
  - Most were picks from lettered options, mostly answers to review findings.
  - About 10 were prose, and they include every decision that set direction:
    - "Claude code cloud env style, different repos can have different env"
    - "Fix all bugs they found"
    - "I am really like the shape like or coordinator skills…"
    - "Verify first, I'm not sure if it is a good solution"
    - "I guess it is no longer as a skill, and become the design…"

    These counts are approximate.
- **Churn was the largest cost.**
  - t03's branch took 7 fix tasks and t12's took 5.
  - Several layers hit the two-round cap.
  - What ended the churn each time was a person choosing a structural fix over another patch, such as "Bar all factory source" and "defuse everything".
- **Session limits.**
  - The auto-mode check denied force-pushes twice despite a standing approval. That led to "one restack at the end", with its own session and an approval of 8 pushes.
  - Relayed approvals could not open PRs.
  - These come from Claude Code sessions, not from the mechanism, and they vanish under the App's token in A and M.
  - In B the force-push denial is a permission setting that may be changed **[unverified]**. The PR relay limit held even with an allow rule (tested 2026-12-01, per the coordinating skill).
- **What follows.**
  - Lettered questions fit decisions within a plan.
  - Prose clusters at direction-setting, which is the coordinator's job.
  - The user was the bottleneck for about half the wall-clock time, which is B's main risk.

### 5. M2: what carries over

From the code on t14 and t12 **[code]**:

- **Reused as-is:**
  - t03's change pipeline: `policyViolations` takes any predicate, and `commitChanges`, `moveBranch` and `branchState` take any branch.
  - `SandboxAgent.prepare()` options and `QueuedSandboxAgent<T>`, from t06.
  - t09's environments, keyed per agent class, so each new worker class builds its own snapshot.
- **Renamed:** t14's policy keys and predicates are named after agents: `bump_deps_forbidden`, `triage_forbidden`, `bumpDepsForbidden` and `triageForbidden`.
- **Rewritten:** the merge gate.
  - `Eligibility` is `"maintainer" | "triage-fix"` (declared at `review/report.ts:59` on t14). `eligibility()` in `review/pr.ts` keys it to branch names.
  - A new variant is small in code: a type member, a branch pattern in `branches.ts`, and its rules in `mergeDecision()`.
  - The risk is in the rules, as the next two points show.
- **The risky guarantee.**
  - bump-deps' bar is enforced only inside its own Workflow, before it auto-merges (`bump-deps/workflow.ts:63-65`, `:130`, `:144`, `:311` on t14).
  - Review skips that branch by name (`review/pr.ts:85` on t14, `:59` on t12).
  - A generic worker would bypass the bar unless the bar moves into the gate as a per-task-type eligibility **[inferred]**.
- **The risky widening.**
  - Turning eligibility into "any App PR from a planned task" would drop the `isSensitivePath` bar that only triage fixes get (`review/report.ts:92-93` on t14, `:116` on t12).
  - It must keep a rule: a change derived from untrusted text gets the triage-fix rules **[inferred]**.
- **Size:**
  - The agents' `workflow.ts` files are 340 lines (bump-deps), 629 (triage) and 378 (review) on t14; review's is 582 on t12.
  - Against main, Stack A adds 5,505 lines and Stack B adds 1,675.
- **Staging:** the gate fails closed for unknown App branches, so a new Workflow cannot merge by accident. M1 can run next to the current agents, and M2 can fold them in one at a time.

### 6. What limits every option

- **Who merges depends on the opt-in list (§3).**
  - In B, a writer's own pull request is eligible to auto-merge after an approving review (the `maintainer` eligibility) **[code]**. This run labeled its PRs `review: skip` by choice.
  - Under A or M with the opt-in list, an App task would auto-merge only inside its repository's opt-in paths. On oxc-factory, with `apps/factory/src/` left out, every task that changes factory source is merged by a person. Coordination then speeds up planning and questions, but not landing factory code.
  - Repositories, or parts of them, that opt in get the full gain.
- **Churn is not solved by any option.**
  - All of them cap fix rounds and ask a person after the cap.
  - None reduces how often a fix brings a new finding. In this run, a person choosing a structural fix did that.
  - Under A and M, the cap's question could offer "replace the approach" as a standing option. This is untested.
- **Effort has one data point.**
  - This run produced about 7,200 added lines over about 9.7 hours, about half of it waiting for the user **[run]**.
  - Agent time per line does not carry over to design work or live tests. The effort figures below are guesses **[estimate]**.

### 7. A check while building

Run the next real direction on a GitHub issue, coordinated as in B, with questions and approvals posted there. Count:

- free-text replies against picks from offered options;
- overrides of the offered options;
- directions raised unprompted;
- comments from people other than the writers;
- the time from a PR being ready to its merge;
- the time spent waiting for a person.

One direction is a small sample. Use it to correct M1's design, not to decide whether to build it.

### 8. Large tasks: stacks

self-development.md defers stacks to a later phase because of this run's force-push denials and restack. Those were limits of the sessions, not of stacks (§4). This section proposes stacks for M1 **[proposed]**.

**How a person splits a large task** **[run]**:

1. **Split by file area first.** Work that shares no files becomes separate chains, run in parallel. This run's two stacks shared nothing but `AGENTS.md` and `README.md`.
2. **Order each chain by dependency.**
   - Foundations and refactors that change no behavior go at the bottom.
   - Each layer is one concern, small enough to review at once, and passes the gate on its own.
3. **Give each layer a done condition and an owned file list,** so a finding has an owning layer.
4. **Give docs that every layer touches to one final layer.** In this run they conflicted on every rebase.

**How the factory runs it:**

1. **Plan.**
   - The planner outputs a DAG, and code turns each dependency chain into a stack and independent chains into parallel stacks.
   - Code checks that layers don't share files and caps the stack depth, at four or five layers **[estimate]**.
2. **Queue.**
   - A layer starts when its parent's branch is pushed and passes the gate, not when it merges.
   - Each layer's PR is based on its parent's branch. REST `pulls.create` with that base works.
   - Native GitHub stack linking from an App token is **[unverified]**, so it is optional.
3. **Review.** The review agent reviews each layer's diff against its parent. A person can review the stack as a whole.
4. **Fix.**
   - A finding becomes fix commits on the layer that owns the code.
   - The factory rebases the layers above it in code, with the App's token and compare-and-swap ref updates (`moveBranch`, `changes.ts:199` on t17) **[code]**, and reruns the gate on each.
   - A conflict it cannot resolve becomes a question on the issue.
5. **Re-review only real changes.**
   - After a rebase, code checks that a layer's own changes are unchanged, for example by comparing its commit range before and after.
   - Only layers whose own diff changed go back to the review agent. This run's fix reviews did this check by hand.
6. **Merge bottom-up only.**
   - The bottom layer merges to `main` under the usual gate and opt-in list.
   - GitHub then retargets the next PR to `main` and runs all CI on it (per the `stacked-prs` skill), and the gate checks it again.
   - An upper layer is never merged into its parent's branch, because that would skip the gate on `main`.

**Safety it adds:**

- **Instructions come from the default branch, never from a PR's base.** Review reads its skill from the PR's base commit (`readSkill(SKILL_PATH, baseSha)`, `review/workflow.ts:182` on t17) **[code]**. In a stack, that base is a lower layer an agent wrote. The skill, the policy and the environment must be read from the default branch.
- **Every layer gets the full gate.** Forbidden paths, the opt-in list and the file area apply to each layer's own diff, and again to the full diff when the layer is retargeted to `main`.

**Trade-offs against basing on merged work:**

- **Faster.** Layers run back to back instead of waiting for merges, and a feature can be reviewed as one stack.
- **More rework.** A fix low in a stack touches every layer above it, with rebases, gate reruns and possible conflicts. The base-only check limits re-reviews, and the depth cap limits the rest.
- **Hand merges still set the pace on factory code.** A maintainer merges a ready stack in order, instead of waiting between layers.

### 9. A status comment on each direction

People should see what the factory is doing on a direction without opening the website or its logs. The factory keeps one comment on the direction issue and edits it whenever something happens **[proposed]**.

**What exists:**

- `upsertMarkedComment()` finds the App's own comment that holds a hidden marker and edits it, or creates it if there is none (`github.ts:241-270` on t14) **[code]**.
- Review already uses it, with markers like `<!-- oxc-factory:review run=… -->` (`review/report.ts:179-185` on t14) **[code]**.
- `neutralize()` keeps agent text from opening an HTML comment, so it cannot forge a marker (`markdown.ts:7-11` on t14) **[code]**.

**What the comment shows:**

```markdown
<!-- oxc-factory:direction issue=42 -->

**Plan** `a1b2c3d`, approved by a writer · **State** building · updated 2026-12-05 10:14 UTC

- [x] 1 Add the policy schema — merged #51
- [ ] 2 Read the policy at merge — PR #52, review round 2 of 2
- [ ] 3 Self-improve report — waiting on 2
- [ ] 4 Docs — waiting on 2, 3

**Waiting for a person:** Task 2's review found a bypass after round 2. Keep, trim or replace? Answer with `/answer q3 <letter>`.

<details><summary>History</summary>

- 10:14 task 2 fix round 2 pushed `9f8e7d6`; review requested
- 09:52 task 1 merged by a maintainer as `4c5d6e7`
- …

</details>
```

**Rules:**

- **The board is the record, and the comment is a view of it.**
  - The comment is rendered from the board every time, never parsed.
  - A box ticked by hand, or an edit to the comment by a writer, changes nothing. The next update overwrites it.
- **One writer.** Only the coordinator's Durable Object updates the comment. Task Workflows report to it, as this run's workers wrote result files for the dispatcher. Two writers editing the same comment would lose updates **[inferred]**.
- **Update at state changes only:** a plan published or approved, a task started, a PR opened, a review verdict, a fix round, a merge, a question, a finish or a failure. Not at every step.
- **The status comment holds the whole history.** When the factory needs someone's attention, such as a question or a finished direction, it also posts a short follow-up comment linked from the status comment.
- **Agent text goes through `neutralize()`,** as every agent's does today. Task titles and question text are agent-written.
- **Pinning the comment** to the top of the issue is optional. GitHub sends `issue_comment` events for pinned and unpinned comments **[docs]**, but whether an App can pin through REST is **[unverified]**.

**Considered and not chosen:** one sub-issue per task. GitHub shows progress for sub-issues natively, and the REST API supports them **[docs]**. But each task would become its own issue, with notifications and triage noise, and triage would have to ignore them. The comment keeps the direction in one thread.

## Comparison

|                                                        | A. Pipeline                     | B. Humans coordinate                         | M1. Mechanism, directions                         | M2. Mechanism as core                                                                |
| ------------------------------------------------------ | ------------------------------- | -------------------------------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Direction-setting prose (this run: about 10 decisions) | Poor: commands only             | Good: full conversation                      | Good: prose turns                                 | Good: as M1                                                                          |
| Lettered decisions within a plan (about 14)            | Good: `/answer`, exact quotes   | Good                                         | Good: proposes lettered questions                 | Good: as M1                                                                          |
| Approval tied to exact items                           | A SHA, checked live in code     | An exact plan, approved in a session         | As A                                              | As A                                                                                 |
| Waiting for a person (this run: about half the time)   | Asynchronous, on the issue      | The user's sessions                          | Asynchronous, on the issue                        | Asynchronous, on the issue                                                           |
| Session limits (force-push, PR relay)                  | Gone                            | Remain; force-push is a setting [unverified] | Gone                                              | Gone                                                                                 |
| Injection exposure                                     | One run, then wiped             | The user filters it                          | Bounded by writers-only reads                     | As M1 for threads; as today for bump-deps and triage                                 |
| Guarantees at risk                                     | The opt-in list (§3)            | None new                                     | The opt-in list                                   | The opt-in list, and bump-deps' bar and the triage-fix rules in the gate change (§5) |
| Effort to a useful v1 [estimate]                       | Weeks (t15 phases 1–2)          | None                                         | A plus a coordinator, stacks and a status comment | M1 plus moving bump-deps' bar into the gate and folding in each agent                |
| Main risk                                              | Too rigid for direction-setting | The user is the bottleneck                   | Drift and cost if reads are not bounded           | Weakening a gate during the change                                                   |

## Recommendation

**Build M, staged: M1 first, then M2 one agent at a time. Land the foundation and switch App auto-merge to opt-in before any of it, and keep B until M1 works.**

1. **Before building:**
   - Land the foundation (t08), with t17. t17 closes the merge-time policy gap and makes triage fixes to factory source wait for a person (§3).
   - Switch App auto-merge to opt-in per path, with an empty list by default (§3). It changes `mergeDecision()` and the policy format, so a person merges it.
2. **M1:**
   - A's code core:
     - a merge eligibility for planned tasks, limited to the opt-in paths, without which no M1 PR auto-merges;
     - the direction issue;
     - `validate-plan`;
     - a board branch;
     - `/approve <sha>` with §1's four checks;
     - file-area allowlists;
     - capped fix rounds.
   - A coordinator per issue thread in front of it:
     - It reads only writers' comments, the board and its decision summary.
     - It answers in prose and proposes board commits and lettered questions.
     - It never approves, merges or decides a cap.
   - One status comment per direction, rendered from the board at each state change (§9).
   - Large directions run as stacks (§8): capped depth, rebases in code, a base-only check before re-review, and bottom-up merges.
   - Run it next to the current agents. Use §7's check on the first direction to correct it.
3. **M2:**
   1. Give each task type its own eligibility in `mergeDecision()`.
   2. Move bump-deps' bar into the gate.
   3. Fold in bump-deps (one-task boards), then triage, one at a time, with review kept as the judge.
4. **Before many automated merges:** add a staging deploy with a smoke test and rollback.

**Reasons:**

- Direction-setting came in prose in this run (§4). That is the coordinator's job, and A's commands fit it poorly.
- The user was the bottleneck for about half the run (§4). B keeps that, and M moves the waiting onto the issue, where it is asynchronous.
- The mechanism's rules can all live in code (§3). The coordinator only proposes.
- Staging keeps each gate change small and separate (§5). A single migration would change the three agents, the gate and the policy format at once, on unmerged branches.
- The opt-in list decides who merges and how exposed the gate is (§3, §6), so it comes first.

**When this would be wrong:**

- Directions are rare, a few a quarter. Then B is enough and M1 is wasted effort.
- oxc-factory keeps factory source off its opt-in list, and hand merges turn out to dominate the time a direction takes. Then M speeds up only planning, and A's plain commands may be enough.
- §7's check shows little prose and few mid-run decisions on feature work. Then A without a coordinator is enough.
- `updateRefs` fails against the live API. Then A and M need another compare-and-swap before they can move branches safely.
- Think's compaction proves cheap and reliable on real threads. Then a long-lived coordinator is simpler than writers-only reads with a summary in the board.
