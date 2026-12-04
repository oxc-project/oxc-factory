# Evaluation: how the factory should develop itself

Status: evaluation for the maintainers. It compares options and recommends one. Nothing here is built.

The question: is a coordinator agent per feature-discussion thread a good way for the factory to develop itself? Its behavior would live in a skill, and humans would talk to it on GitHub over many turns. This document compares it with the alternatives. [self-development.md](self-development.md) (option A) is left as drafted.

Each claim is marked:

- **[code]**: checked in the code. The sources are `main` at a9013cd, Stack A's top `factory-foundation/t14-repo-policy` (3c120ba), or Stack B's top `factory-foundation/t12-closing-keywords` (a4610de). Paths are under `apps/factory/src/`.
- **[docs]**: checked in GitHub or Cloudflare documentation, or in the published `@cloudflare/think` 0.24.0 or `agents` 0.34.1 package.
- **[run]**: from this run's board, `coord/factory-foundation`.
- **[estimate]** or **[unverified]**: not checked.

## The options

- **A. Pipeline.** This is t15's design: `/plan` on a direction issue, a planner, `validate-plan` in code, a board on `factory/plan-<n>`, `/approve <board-sha>`, then implement, review and capped fix rounds. Each run is short and stateless. Questions go out as `/answer` commands.
- **B. Humans coordinate.** People keep running Claude Code coordinator sessions with a board, as in this run. The factory is the build, review and merge engine.
- **T. Thread coordinator.** One long-lived coordinator agent per feature thread, with its policy in a skill. People talk to it in prose over many turns. It drafts and updates the board, asks questions and starts tasks.
- **C. Coordination as the core.** The coordination model of thread, coordinator, board, dispatcher, one-shot workers, capped fix rounds, quoted decisions and approvals becomes the factory's architecture. bump-deps, triage and review become task types under it: a bump is a one-task board, and a triage fix is a small board started from an issue.

## Findings

### 1. GitHub

- **Use an issue, not a Discussion, for the thread.**
  - Repository Discussions have undocumented REST read endpoints. `GET /repos/{o}/{r}/discussions`, `/discussions/{n}` and `/discussions/{n}/comments` exist: on this repository, which has Discussions off, they answer 410 "Discussions are disabled", and their `documentation_url` points to `rest/repos/discussions`. An unknown route answers 404 **[code: probed 2026-12-03]**.
  - That docs page redirects to the Discussions product docs, and GitHub closed the docs request for it without saying whether the endpoints are official ([github/docs#44098](https://github.com/github/docs/issues/44098)) **[docs]**.
  - No REST write endpoint is documented or reported. Commenting goes through GraphQL `addDiscussionComment` with the App's Discussions permission **[docs]**. A REST write was not probed **[unverified]**.
  - The `discussion` and `discussion_comment` webhooks and Actions triggers are in public preview **[docs]**.
  - Issues work over REST and already reach the factory through `relay.yml` **[code]**.
  - GraphQL itself is not the blocker. The App's token can call it **[docs]**, and t03's `moveBranch` already uses `updateRefs` for compare-and-swap (`changes.ts:188-192` on t14) **[code]**. That call has not run against the live API, because these sessions block GraphQL **[run]**.
- **Edited comments.**
  - Today a command is read from the webhook payload, never re-fetched, and edits are ignored (`triage/webhook.ts:64-70`, `review/webhook.ts:88-91`) **[code]**.
  - REST returns a comment's `updated_at` but no edit history **[docs]**.
  - A many-turn thread therefore needs a rule: an approval counts only if, when it is acted on, re-reading the comment by id shows it unedited.
- **A safe approval** is `/approve <sha>` with four conditions:
  1. the comment is re-read by id at execution time and is unedited;
  2. its author passes `hasWriteAccess` live (`github.ts:150-166`, as triage and review already do for reruns) **[code]**;
  3. the SHA equals the board branch's head at that moment;
  4. every later write is pinned to a SHA, as `pulls.merge({ sha })` already is (`review/workflow.ts:353-357`) **[code]**.

  Every option except B can do this. Nothing in it needs a conversation.

### 2. Cloudflare

- **A per-thread coordinator is supported.**
  - Each thread gets one Durable Object. A Think agent keeps its history in that object's SQLite (up to 10 GB) and hibernates between webhooks **[docs]**.
  - Workflows can wait up to a year in `waitForEvent` **[docs]**. The Agents SDK has `waitForApproval` and `approveWorkflow` (`agents/dist/workflows.d.ts:157-172`) **[docs]**.
  - Cloudflare's own examples split the work the same way: one object per conversation and one per agent loop **[docs]**.
- **Context is the cost.**
  - Think truncates old tool output by default. Summarizing compaction (`onCompaction`, `compactAfter`) is opt-in **[docs]**.
  - The factory uses neither, and wipes the conversation at the start of every run (`resetConversation()`, `sandbox-agent.ts:487`) **[code]**.
  - It also passes no session affinity, so it probably misses Workers AI prompt caching (`sandbox-agent.ts:138-145`) **[docs; effect unverified]**.
  - A thread of about 20 human turns comes to roughly 200 model calls at about 50k input tokens each, or about 10M input tokens **[estimate]**.
  - Rebuilding the context each turn does not by itself keep it small. The coordinator still has to read the thread, and the thread grows. What keeps it small is reading only comments by live-checked writers, plus a decision summary kept in the board files **[proposed]**. Any option with a thread pays this: A, T and C alike.
- **The dispatcher maps directly.** The board becomes the Durable Object's state or a branch, each task becomes a Workflow instance, and approvals become events. `QueuedSandboxAgent`'s rule of one active run and one pending run per object is the concurrency model to reuse (`run-queue.ts:43-55` on t14) **[code]**.
- **Parallelism needs an object per task.** One object holds one sandbox, so parallel tasks need one object each **[inferred]**.

### 3. Safety

- **The code gates hold whatever a skill says.**
  - `mergeDecision()` refuses any App pull request except a triage fix from `factory/triage-<n>` with only the App's commits (`review/pr.ts:139-151` on t12) **[code]**.
  - A skill is read from the default branch, and `.agents/` never auto-merges **[code]**.
  - So a skill cannot steer a merge. Putting the coordinator's policy in a skill weakens nothing the code holds today.
- **A skill is the wrong place for anything that must hold.** That covers who may approve, the DAG and file-area checks, the caps, and the floor. A skill only asks the model. In option T these must stay in code, as A's `validate-plan` puts them.
- **A long thread is a larger injection surface.**
  - Today untrusted issue text lives for one run and is wiped.
  - A many-turn coordinator keeps other commenters' text in its context. Compaction can also turn injected text into "facts" in a summary **[inferred]**.
  - This is manageable only if:
    - the coordinator's outputs are proposals, meaning board commits and questions;
    - approvals are checked in code;
    - the coordinator reads other people's comments only as quoted, untrusted data, never as turns of the conversation.
- **Factory source is not on the floor for triage today.**
  - `apps/factory/src/` is barred only for bump-deps (`.agents/policy.json`'s `bump_deps_forbidden` on t14) **[code]**.
  - A triage fix may change it, the merge gate included, and still auto-merge after an approving review. The extra triage-fix bar, `isSensitivePath`, covers only `package.json`, `pnpm-*`, `cloudflare.config.ts` and `vite.config.ts` (`protected.ts:26-27` on t12) **[code; not tested]**.
  - self-development.md's floor, under which a person merges every change to factory source, is a proposal. Every option that builds on it depends on that proposal landing.
- **One gap the foundation leaves.** At merge, review checks the fixed `TRIAGE_FORBIDDEN_PREFIXES`, not t14's per-repository `triage_forbidden` policy (`review/report.ts:85` on t14) **[code]**. This matters to every option that adds App pull requests.

### 4. What this run showed **[run]**

- **Decisions.**
  - The user made 4 at setup and about 23 mid-run. Most mid-run decisions answered review findings, and many came from churn in the review-and-fix loop.
  - The run hardened safety-critical code, so this mix may not be typical of feature work.
- **Churn.**
  - 16 tNN tasks (11 code, 3 docs, 2 not started) took 11 reviews, 31 fix tasks and 31 fix reviews, plus a restack.
  - t03 took 7 fix tasks and t12 took 5. Five layers hit the two-round cap.
  - The run took about 5 hours, about 3 of them waiting on the user.
- **Session limits.**
  - The auto-mode check denied force-pushes twice, despite a standing approval. The user then chose "one restack at the end", which needed a separate session and a separate approval of 8 pushes.
  - Relayed approvals cannot open PRs.
  - These limits belong to Claude Code sessions. They would vanish under the App's token in A, T and C.
  - In B they are settings, not fixed: the force-push denials came from the auto-mode permission check, which a permission rule can change **[unverified for this case]**. The PR relay limit held even with an allow rule (tested 2026-12-01, per the coordinating skill).
- **What follows.**
  - Mid-run decisions were frequent, but most were picks from lettered options, which A's `/answer <qid> <letter>` captures with an exact quote.
  - So this run does not show that prose turns are needed. It shows only that questions arrive mid-run, which every option handles.
  - Whether feature work needs prose is untested. §7's experiment measures it.

### 5. Option C: what carries over

The answer comes from the code on t14 and t12 **[code]**.

- **Reused as-is:**
  - t03's change pipeline: `policyViolations` takes any predicate, and `commitChanges`, `moveBranch` and `branchState` take any branch;
  - `SandboxAgent.prepare()` options and `QueuedSandboxAgent<T>` from t06;
  - t09's environments, keyed per agent class, so each new worker class builds its own snapshot.
- **Renamed:** t14's policy keys and predicates are named after agents: `bump_deps_forbidden`, `triage_forbidden`, `bumpDepsForbidden` and `triageForbidden`.
- **Rewritten:** the merge gate.
  - `Eligibility` is `"maintainer" | "triage-fix"`, keyed to branch names.
  - In code, a new variant is small: a type member, a branch pattern in `branches.ts`, and its rules in `mergeDecision()`.
  - The risk is in the rules, not the size. The two bullets below name it.
- **The risky guarantee.** bump-deps' bar is enforced only inside its own Workflow, before it auto-merges (`bump-deps/workflow.ts:63-65,130,144,311`), and review skips that branch by name (`review/pr.ts:59`). A generic worker would bypass the bar unless the bar moves into the gate as a per-task-type eligibility **[inferred]**.
- **The risky widening.** Turning eligibility into "any App PR from a planned task" would drop the `isSensitivePath` bar that only triage fixes get (`review/report.ts:115-121`). It must keep "derived from untrusted text ⇒ triage-fix rules" **[inferred]**.
- **Size.**
  - The agents' `workflow.ts` files are 340 lines (bump-deps, Stack A), 606 (triage, Stack A) and 582 (review, Stack B).
  - The shared modules on Stack A total about 3,600 lines.
- **A one-step migration.** It would rewrite the three agents, the gate and the policy format together, on top of 11 unmerged foundation branches. Staging is easy instead, because the gate fails closed for unknown App branches: a new Workflow cannot merge by accident.

### 6. What limits every option

- **On oxc-factory itself, hand merges cap the gain.**
  - Under self-development.md's floor (§3), every task that changes factory source is `human: true`, so a maintainer reviews and merges it.
  - A, T and C change where questions are asked and who starts tasks. None of them removes those merges.
  - For the factory building itself, the bottleneck is human review and merge, not coordination. A, T and C pay off mainly on other repositories, once off-floor tasks can auto-merge (self-development.md phase 4).
- **Effort has one data point.**
  - This run built about 6,800 added lines across both stacks (+5,108 on A, +1,659 on B) in about 5 hours of wall-clock time, about 3 of them waiting on the user **[run]**.
  - Agent time per line does not carry over to design work or live tests. The estimates below are guesses **[estimate]**.

### 7. A cheap test before building

Run the next real direction in B, but put its questions and approvals on a GitHub issue instead of in sessions, in the form A would use: lettered questions, with `/answer` and `/approve <sha>` typed by hand. Measure:

- how many questions need prose rather than a letter;
- how many comments come from people other than the writers;
- the time from a PR being ready to its hand merge;
- how many decisions arrive mid-run.

It costs one direction's normal work plus the issue posts, and it decides between A, T and C on evidence rather than on this run.

## Comparison

|                                                         | A. Pipeline                        | B. Humans coordinate                                        | T. Thread coordinator                                         | C. Coordination as core                                                         |
| ------------------------------------------------------- | ---------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Mid-run questions (this run: about 23, mostly lettered) | Lettered `/answer`, exact quotes   | Full conversation                                           | Prose turns                                                   | As T                                                                            |
| Approval tied to exact items                            | A SHA, checked live in code        | An exact plan, approved in a session; relays can't open PRs | As A, if kept in code                                         | As A                                                                            |
| Force-push limits                                       | Gone (App token)                   | A permission setting [unverified]                           | Gone                                                          | Gone                                                                            |
| Injection exposure                                      | One run, then wiped                | The user filters it                                         | Grows with the thread, unless only writers' comments are read | As T for threads; as today for bump-deps and triage                             |
| Cost per turn                                           | Board plus new comments            | The user's sessions                                         | As A with writers-only reads; grows without them [estimate]   | As T                                                                            |
| Guarantees at risk                                      | Depends on the floor proposal (§3) | None                                                        | As A, if policy stays in code                                 | bump-deps' bar and the triage-fix rules, when the gate gets new variants (§5)   |
| Hand merges on oxc-factory                              | Every factory-source task          | Every PR                                                    | Every factory-source task                                     | Every factory-source task                                                       |
| Effort to a useful v1 [estimate]                        | Weeks (t15 phases 1–2)             | About none                                                  | A plus a coordinator                                          | A plus moving bump-deps' bar into the gate, and folding agents in one at a time |
| Main risk                                               | Too rigid if questions need prose  | The user is the bottleneck                                  | Long-context drift and cost                                   | Weakening a gate during the change                                              |

## Recommendation

**Keep B for now, run one direction as a test (§7), and decide between A, T and C from its numbers.**

1. **Now:**
   - Keep B and land the foundation (t08), since every other option builds on it.
   - Fix the merge-time policy gap (§3) as its own task, whatever option is chosen.
   - Decide the floor proposal on its own (§3). Today a triage fix can auto-merge changes to factory source, the merge gate included.
2. **Next:** run the next real direction as §7's test.
3. **For oxc-factory itself:** build no coordinator yet. Hand merges cap the gain (§6).
4. **Then choose by the test:**
   - **A's code core** if most questions fit lettered options: the direction issue, `validate-plan`, a board branch, `/approve <sha>` with the four checks in §1, file-area allowlists and capped fix rounds.
   - **The same core with a thin coordinator in front** if many questions need prose. The coordinator reads only writers' comments and the board, answers in prose, and proposes board commits and lettered questions. It never approves, merges or decides a cap. Its skill holds how it talks and plans; code holds what must be true.
   - **C, staged,** once a second repository or more task types make the duplicated pipelines cost more than the gate change:
     1. give each task type its own eligibility;
     2. move bump-deps' bar into the gate;
     3. fold bump-deps (one-task boards) and triage in one at a time, next to the current agents, with review kept as the judge.

**Reasons:**

- This run shows frequent mid-run questions, not a need for prose (§4).
- On oxc-factory, every factory-source change still needs a hand merge in A, T and C (§6). So building those mainly pays off on other repositories.
- Every guarantee that matters can stay in code (§3), so the choice can wait for evidence without risk.
- The test costs one direction's normal work (§7). Building first costs weeks on a guess.

**When this would be wrong:**

- Directions are already queued and the user's time is the bottleneck now. Then build A's core straight away; it is needed under every outcome but B.
- Directions are rare, a few a quarter. Then stop after the test: B is enough.
- The factory soon serves many repositories or agent types. Then C's staged steps should start before the test ends.
- `updateRefs` fails against the live API. Then A, T and C need another compare-and-swap before they can move branches safely.
- Think's compaction proves cheap and reliable on real threads. Then a long-lived coordinator is simpler than writers-only reads with a summary in the board.
