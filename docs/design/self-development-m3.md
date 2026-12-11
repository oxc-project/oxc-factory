# Spec: self-development M3, fewer hands on a board

Status: approved on 2026-12-11 with the recommendations in §10, directions 1 and 2 of §9 filed at once (H). Built as the directions in §9.

M1 (`docs/design/self-development-m1.md`) plans a direction onto a board; M2 (`docs/design/self-development-m2.md`) builds the board, one pull request per task, with a person merging what the policy does not list. M3 finishes #25: it takes the person off the steps that need no judgement, so a board goes from approval to its last merge with a writer's attention only where a merge can change what the factory trusts.

M2's "Left for M3" (§10 there) is the starting list. This spec orders it by what slowed boards in practice (§0), not by that list's order.

Code references are to `main` at c432d15, under `apps/factory/src/` unless another path is given. Evidence from the coordinator's run is from branch `coord/factory-m1` (`progress.md`, `decisions.md`, `plan.md`'s factory bug list), cited as P, D and PL with the time recorded there.

## 0. What slowed boards

From the boards built since M2 shipped (#43, #121, #123, #124, #137, #155, #159):

- **Merge waits on a person.** #43 took "at least 15 human actions on GitHub for four merged tasks", and a person's merge "is on the critical path of every chain" (`docs/design/factory-improvement-plan.md` §3E). Approved pull requests waited about 8–9 hours (#115, #116, #118: approved by 16:56 on 2026-12-09, merged 01:16 the next day) and 2–4 hours (#157, #158, skill changes; P 2026-12-10 22:48: "everything waits on the user"). #151 (docs) and #167 (factory and website tests) widened `auto_merge["planned-task"]`; everything else under `apps/` still waits.
- **Conflict rounds.** A sibling's merge leaves a pull request conflicting; the scheduler notices only on its next advance (P 16:52: #144 went dirty after #143 and waited until a writer re-added `plan: approved`), and a conflict round takes one of the task's `MAX_FIX_ROUNDS` (`plan/schedule.ts:25`), so a task that used its rounds on review findings falls to `needs-person` when `main` moves (PL bug 11; #149, #123 t04). #135 and #149 needed someone to merge `main` in by hand.
- **Not chain length.** No board waited on a dependency that was ready and unmerged for a reason other than the two above. The longest chain (#43's t01–t04 → t05 → t06 → t08) was slow because each link waited on a person's merge (§3E). Estimate: stacking would have saved nothing a faster merge would not.
- **Writers' prose between runs.** Answers came as ticks the coordinator made for the user (#155 q1, #137 q6–q7, #159 q1; D), and re-adds of `plan: run` after a planner failure (#155 twice, #159 once; P 18:50). Comments a writer left on the issue between runs were read only by the next `plan: run`.
- **Close-outs.** A person task's close-out needs a tick after the person's pull request merges; one tick did not save in GitHub's UI and was edited in on the user's word (P 2026-12-10 07:52).
- **Budgets: no data.** No board reached its 12 sandbox-hours, and no board's token use is recorded: `turn-end` logs tokens per turn (`turn-metrics.ts`), but nothing adds them up per board.

Already filed, and not repeated here: #155 (review and fix loop: self-review, re-review against findings, and t05's measure of findings per review, fix rounds per merged task and the `needs-person` share), #159 (planner failure notices and briefs within their area), #169 (review answers earlier findings' threads after a fix round), #173 (close the direction issue when its board is done).

## 1. Fewer hand-merges

**Recommendation: widen `auto_merge["planned-task"]` to the factory's own code, minus a deny-list in the policy, in two steps gated on #155 t05's numbers.**

### Trust argument

Every module bundled into the `factory` Worker runs with the GitHub App's private key in its environment, beside the merge gate (`mergeDecision()`, `review/report.ts`). A merged change to any of them can, in principle, read the key or change the gate; the deny-list cannot make that false. What it can do is keep the code a reviewer must read most closely — the code that decides what merges, what is committed, what reaches GitHub and what holds a token — behind a person, and let the rest merge on the review agent's approval, the required checks (`vp run ready` in the secret-free `ready` job), and the area and policy checks of the build. The residual risk is a change outside the deny-list that reaches the key indirectly (a new import of `github.ts` from a module that merged on its own). Two mitigations, both in §1's code: the deny-list names the token modules, and `mergeDecision()` refuses a planned task whose diff adds an import of a denied module to an allowed one (`importsDenied()`, a text check on the changed files' import lines, failing closed on what it cannot parse).

Alternative: keep a person on all of `apps/factory/src/` (today). It is the safe default, and the cost §0 measures.

### The deny-list

A new policy key that only narrows: `auto_merge_except["planned-task"]`, patterns a path must not match even when `auto_merge["planned-task"]` lists it (`policy.ts` has no `!` syntax, and a subtractive list keeps "the policy only adds bars" true for this key). `policyRefusal()` reads it in merge-decision and the merge step, as it reads the allow list. This repository's list, recommended:

| Area                | Paths                                                                                                      | Why                                                                                     |
| ------------------- | ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| What merges         | `review/report.ts`, `review/merge.ts`, `review/pr.ts`, `review/planned.ts`, `review/workflow.ts`           | the merge gate itself                                                                   |
| What is committed   | `protected.ts`, `policy.ts`, `manifests.ts`, `changes.ts`, `build/area.ts`                                 | the floors and the area check                                                           |
| What reaches GitHub | `markdown.ts`                                                                                              | the only path for agent text                                                            |
| Credentials         | `github.ts`, `steps.ts`, `webhook.ts`, `run-queue.ts`, `rebase/queue.ts`                                   | token creation, prepare, signature checks, live write-access checks                     |
| Sandbox             | `sandbox-agent.ts`, `sandbox-start.ts`, `sandbox-generation.ts`, `environment.ts`                          | what runs with the clone token                                                          |
| Board trust         | `plan/board.ts`, `plan/branch.ts`, `plan/direction.ts`, `plan/answers.ts`                                  | approval, attribution, history checks                                                   |
| Deploy and config   | `cloudflare.config.ts`, every `vite.config.*`, `vitest.*.config.ts`, `package.json`, `pnpm-workspace.yaml` | run with the deploy secrets (`tests_and_build_configs_run_at_deploy` already bars most) |
| Eval                | `apps/factory/src/eval/**`, `apps/factory/scripts/**`                                                      | `eval.yml` runs it with the AI Gateway secrets (kept out in #167)                       |

`.github/`, `.agents/` and `.vite-hooks/` stay behind the floor (`TRIAGE_FORBIDDEN_PREFIXES`) whatever the policy says.

### Gated on data

Step 1 lists `apps/website/src/**` minus `src/server/**` (the website holds a read-only Cloudflare token, and Access is its protection). Step 2 lists `apps/factory/src/**` with the deny-list above. Each step is a policy pull request a person merges, taken only when #155 t05's measure over the planned tasks merged since the last step shows (estimates, to be set by the answer to §10 A):

- at least 20 planned tasks reviewed;
- no merged planned task later reverted or fixed for a defect the review agent approved over (counted by hand from the issue history: a `revert`, or a bug issue whose triage names the task's pull request);
- fewer than 10 % of tasks `needs-person` after their fix rounds, and fewer than 1.5 fix rounds per merged task (#155's own targets).

A revert or a defect the review approved over in an auto-merged area takes that step back, by the same policy change. Alternative: widen both steps now and watch (faster, with no baseline to judge a regression against).

## 2. Conflicts without a person

**Recommendation: conflict rounds get their own cap, and a merge of a board's pull request advances its siblings at once.**

- `MAX_CONFLICT_ROUNDS = 3`, counted in `status.json` as `conflict_rounds` beside `fix_rounds`; `fix_cause: "conflict"` spends only it (`plan/schedule.ts`, `plan/status.ts`, `parseStatus()` accepting the new field with a default of 0 on a status written before it). A conflict is the factory's own doing (a sibling merged), not a sign the task is wrong, so it should not spend the review's rounds. PL bug 11, which the user agreed to fix (P 17:53).
- The advance that records a merged task (`routeBuildClosed()`, and review's `hand-back-merge`) reads `mergeable` on every other open pull request of the board, once GitHub has computed it (a `null` `mergeable` is read again a few times in the step, then left to the next advance). Today it reads them only when some trigger arrives (#144).
- A conflict round already rebuilds on the default branch's head; nothing else changes.

Alternative: a conflict round rebases with the rebase agent (`rebase/`) instead of rebuilding. It keeps the reviewed commits, but the rebase queue serves writers' `merge: run` one entry at a time per repository and refuses build branches (`route()` in `rebase/webhook.ts`); sharing it is a larger change for the same outcome.

## 3. Stacks

**Recommendation: no stacks in M3.** §0 found no wait that a stack would remove once §1 and §2 land, and a stack has a cost M2 §3 named: every merge below a stacked branch needs a rebase and a re-review of the branch above, and every person-merged base (anything in §1's deny-list) holds the stack above it as long as it holds itself. Revisit when #155 t05's data shows a board whose critical path is ready-and-unmerged dependencies, with merges no longer waiting on a person.

If §10 C chooses stacks anyway, the shape: a dependent builds on its dependency's head (`buildBranch()` of the dependency) once that is `ready`, its pull request based on the dependency's branch; on the dependency's merge or new head, the scheduler starts a conflict-cause round that rebuilds it on the new base (§2), and review re-reviews it; `mergeDecision()` merges only a pull request based on the default branch, so a stacked pull request is retargeted after its base merges, never merged into a build branch.

## 4. A prose coordinator on the direction issue

**Recommendation: a `reply` turn of the plan agent, started by a writer's comment on a direction issue that is not a tick, quote-reply or command, which answers on the issue and may propose a board change the writer applies with one tick.**

- **Trigger.** `issue_comment.created` on an issue with a `plan:` label, by a sender the queue checks live (`hasWriteAccess`), not quoting a question or task line (those stay answers and feedback, `routeAnswer()`), and mentioning nothing (`@`) — the coordinator answers writers who talk to the board, not threads between people. A writer's comment is a request; `planAuthority()` treats a `reply` like an answer (never displaces a pending run).
- **Turn.** No sandbox: the plan agent reads the board, `status.json`, the issue and its writers' comments through the API in a step and runs one model turn with a `reply` report tool (`answer`, and an optional `proposal`: a re-plan with feedback per task, or a new answer to a question by id and letter). The comment's text is data in `<comment>`; earlier comments are data as in the planner's prompt (`plan/prompt.ts`). The skill is `.agents/skills/plan/SKILL.md`, read at the default head.
- **Writes.** The Workflow posts the answer through `neutralize({ comment: true })`, with the proposal rendered as one box, `- [ ] **Apply this proposal.**`, in the reply. A writer's tick of it is read like a plan box tick (§7a of M2): the sender checked live, the comment the App's own, its proposal stored by the plan agent keyed by the reply's comment id (never re-read from the comment text). Applying it is an answer run with the stored answers and feedback, so nothing new reaches `board.json`.
- **Never.** It approves nothing, adds no label, starts no build or fix round, and cannot answer for a writer: only the writer's tick records anything. A board under build gets answers only (no proposal), since a re-plan needs `plan: stop` first.
- **Cost.** One model turn per writer comment; capped at `MAX_REPLIES_PER_DAY` per issue (recommended 20), past which comments are left for the next run, with one note.

Alternative: the planner reads writers' comments only on `plan: run` (today, and cheaper). The coordinator saves a writer the round trip of asking "why is t03 like this?" in a session and translating the answer into a quote-reply.

## 5. Budgets set by a writer

**Recommendation: per-board token and sandbox-time budgets in `status.json`, raised by a writer with a `/budget` comment; defaults from the first boards' numbers.**

- **Count.** `turn-end`'s `TurnMetrics` (`turn-metrics.ts`) already sums tokens per turn. The build agent records each run's tokens in and out with its result (`BuildResult`, `build/outcome.ts`), the plan agent its planner turns', and the advance adds them into `status.json`'s new `tokens` (in, out) beside `sandbox_ms`, as it adds sandbox time today. Review turns on a build pull request are counted from the review agent's recorded verdict (`recordVerdict()`), which gains the turn's tokens.
- **Cap.** `budget_tokens` beside `budget_ms`, defaulting to `BOARD_TOKEN_BUDGET` (set after #155 t05 and the first two boards' numbers; estimate: three times the median board's use). Reaching either stops the board as `stopped: budget`, as the time budget does; a resume adds one more of each.
- **A writer sets it.** `/budget <hours>h <tokens>M` on the direction issue, by a writer checked live, read by an advance (the relay forwards comments starting `/budget`). It sets the board's caps up to `MAX_BOARD_BUDGET` (a code constant, estimate 4 × the default), never below what is spent, and the status comment shows spent / cap.

Alternative: tokens logged per board, no cap (cheaper, and enough while no board has come near the time cap, §0).

## 6. A person's pull request closes out a person task

**Recommendation: a person's pull request that names the task in its body closes the task out when it merges, with no tick.**

- **Link.** A line `Builds #<n> t<NN>` in the pull request's body, read on `pull_request.closed` with `merged: true` (`routeBuildClosed()` widened to any merged pull request whose body matches). The advance re-reads the pull request live: merged into the default branch, its body still naming the task, its merger a writer (live `hasWriteAccess`), the task `person-builds` or `drafted` with its dependencies merged. Then the task is `merged`, with the pull request recorded as its `pr`.
- **Why the merger, not the author:** an outsider's pull request is merged only by a writer, so the writer's merge is the close-out, as the tick is today.
- The tick stays, for work with no single pull request.

Alternative: the tick only (today; one more step per person task, and the GitHub UI dropped one tick, §0).

## 7. Security

As M2 §6, plus:

- **§1** changes who merges, never what the gate checks: `auto_merge_except` only narrows, `importsDenied()` fails closed, and the floor stays in code. Each widening step is a person's policy merge.
- **§4**: comment text is untrusted data, the coordinator holds no credentials and writes nothing itself, a proposal is stored by the factory and applied only by a writer's tick, checked live; replies go through `markdown.ts`.
- **§5**: `/budget` counts only from a writer checked live, raises up to a code cap, and is read from the comment by id, never the payload.
- **§6**: the close-out reads the pull request and the merger live; the body's line only names the task, it proves nothing alone.

## 8. Later, and out

- **Later:** bump-deps as a task type on a board (#25 phase 2); directions across repositories; CODEOWNERS of a task's area as its approvers; hand-edited boards (the history check refuses them today, and a writer's change goes through feedback).
- **Out:** a staging deployment (declined 2026-12-08, D); approving a small bug's board by its author's push access (deferred on #137 q2, D 2026-12-10 19:35).

## 9. Order of work

Three directions with file areas that do not overlap. Directions 1 and 2 are filed at the same time and build in parallel (§10 H); direction 3 is filed after #155 lands. Each is a direction issue for `plan: run`.

| #   | Direction                                                                                           | Area                                                                                                                                                                                                | Gate                                                                                              |
| --- | --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| 1   | Conflicts and close-outs: §2 (own cap, advance siblings on merge) and §6 (person pull request link) | `plan/{schedule,status,advance,webhook,workflow,report}.ts` (+tests), `.github/workflows/relay.yml` (a draft), `docs/agents/plan.md`                                                                | filed now, beside 2                                                                               |
| 2   | The merge widening machinery: §1's `auto_merge_except`, `importsDenied()`; step 1's policy change   | `policy.ts`, `review/report.ts`, `review/workflow.ts` (+tests), `docs/agents/policy.md`, `docs/agents/review.md`; `.agents/policy.json` by a person                                                 | filed now, beside 1; a person merges all of it (the gate itself); step 2 waits on #155 t05's data |
| 3   | Budgets and the coordinator: §5, then §4                                                            | `build/outcome.ts`, `review/agent.ts`, `plan/agent.ts`, a new `plan/reply.ts`, `plan/prompt.ts`, `.agents/skills/plan/SKILL.md`, `docs/agents/plan.md` (the budget section only, after direction 1) | after #155 lands (its `review/` and `build/` changes)                                             |

Directions 1 and 2 share no file: 1 stays in `plan/`, the relay and the plan page; 2 in `policy.ts`, the review agent's merge decision and their pages. Directions 1 and 3 both touch `docs/agents/plan.md` and the plan agent, so 3 is filed after 1 merges, as well as after #155. `review/agent.ts` (direction 3) is outside direction 2's area.

Done when: a board's sibling merge starts a conflict round within one advance and spends no review round; a person's pull request with `Builds #<n> tNN` closes the task out on merge; the policy's `auto_merge_except` refuses a listed path that `auto_merge` allows, with a test; a board shows tokens spent and stops at its cap; a writer's comment gets a reply and a tick of its proposal records the answers.

## 10. Open questions

Answered on 2026-12-11: every recommendation, with H's directions 1 and 2 in parallel.

A. Widening thresholds (§1): 20 reviewed planned tasks, no defect the review approved over, `needs-person` under 10 %, under 1.5 fix rounds per merged task, before each step (recommended); or widen to `apps/factory/src/` minus the deny-list now and watch? **Decided:** 20 reviewed tasks and the other thresholds, before each step.

B. The deny-list (§1): the table as written (recommended), or a shorter one (only the merge gate, `protected.ts`, `markdown.ts` and the token modules) with more of the factory merging on review? **Decided:** the table as written.

C. Stacks (§3): no stacks in M3 (recommended), or build §3's stack shape after direction 1? **Decided:** no stacks in M3.

D. Conflict rounds (§2): a separate cap of 3 (recommended), or no cap on conflict rounds while the board's budget lasts? **Decided:** a separate cap of 3.

E. The coordinator (§4): reply with an optional one-tick proposal (recommended), answers only with no proposals, or leave prose to the next `plan: run`? **Decided:** a reply with an optional one-tick proposal.

F. Budgets (§5): token and time caps with a writer's `/budget` (recommended), or tokens logged per board with no cap until a board comes near the time cap? **Decided:** token and time caps with a writer's `/budget`.

G. Person close-out (§6): a merged pull request with `Builds #<n> tNN`, merged by a writer (recommended), or keep the tick only? **Decided:** a merged pull request with `Builds #<n> tNN`, merged by a writer.

H. Order (§9): conflicts and close-outs first, merge widening second, budgets and the coordinator third (recommended); or the merge widening first, since merges are §0's biggest wait? **Decided:** directions 1 and 2 filed together, 3 after #155 lands (amended from the recommended sequence).
