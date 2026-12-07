# Spec: self-development M2, build an approved board

Status: approved on 2026-12-04 with the recommendations in §11, plus answering questions (§7a). Built as a stack of pull requests, one per row of §8.

M1 (#44, `docs/design/self-development-m1.md`) plans a direction issue onto a board on `factory/plan-<n>` and records a writer's approval in `approval.json`. M2 builds that board: an implementer per task, on its own branch, held to the task's `files` by code, reviewed by the review agent, with capped fix rounds and the status on the board and the issue. A person merges, unless the repository's policy opts a path in.

Code references are to #44's head (48ea700), under `apps/factory/src/` unless another path is given. The plan below extends M2 to multiple opted-in repositories; it does not describe deployed support. The scheduler and builder still depend on the §9 live checks.

## 1. Shape

**The plan agent schedules work; an implementation job runs Claude Code for one approved task.**

- **Scheduler.** `PlanAgent` (one per issue, `plan/agent.ts`) gets a third trigger kind, `advance`. An advance run (no sandbox) reads the board at the approved commit and `status.json` (§3), asks a pure `nextActions(board, status, facts)` what to do, does it in steps, and writes the new status. It is level-triggered: it recomputes from GitHub every time, so a lost or merged trigger only delays work. Every plan, approve and advance run ends with a reconcile step, so an advance that finds a pending run in the queue is dropped, never queued (`decide()` already drops; the pending run reconciles anyway).
- **Implementation job.** `BuildWorkflow` runs one attempt (`build` or `fix`) in a fresh [Cloudflare Claude Code harness](https://developers.cloudflare.com/agents/harnesses/claude-code/) session. Reuse the Agents SDK's Container harness and Durable Object for session ownership; do not implement another model loop or route a fake `triage: implement` event. Pin the SDK and CLI versions because the harness is experimental. Keep plan and review on their existing Think workflows.
- **What starts it.** The approve run's last step enqueues an `advance`. Approval means "build this"; M1's "nothing else happens" ends here.

Alternatives: one long-running Workflow per board that sleeps on events (a single run that outlives deploys and holds the whole board in one instance); a separate `plan: build` label after approval (one more step for the writer, nothing it protects that approval does not).

### One board, one repository

One factory deployment runs the same plan, build and review workflows for all enrolled repositories. A board belongs to the repository containing its direction issue. Its approval authorizes work **only there**: task branches, pull requests, reviews and completion events never target another repository. Installing the App alone does not enroll a repository.

- **Enrollment and routing.** Start with the repository configured by `PLAN_REPO`. For additional repositories, use an operator-managed allowlist of GitHub repository IDs; onboarding changes configuration, not Worker code. Accept events from the GitHub App webhook after verifying its signature, the enrolled repository and its current installation. Keep the existing Actions relay bound to its original repository and its own signing secret; do not share that secret with other repositories or accept it as an App signature. An unknown or unenrolled repository starts no run.
- **Identity through the whole run.** Pass the verified repository identity from the webhook through plan → build → review → advance, including retries. Look up its current owner/name and installation for GitHub operations; never infer the target from task text, a PR URL, `PLAN_REPO` or `REVIEW_REPO`. Key board state by repository ID and issue number; a build attempt also includes the approved revision, task ID, attempt and fix round. Two repositories may both have issue #43, task `t01` and branch `factory/build-43-t01`. Neither may read, resume or complete the other's task. Recheck enrollment and installation before dispatch or publication; removal stops new work and writes.
- **What a project supplies.** Commit its plan, build and review skills on its default branch. Use its existing `.agents/environment.json` for toolchain setup and `.agents/policy.json` for restrictions beyond the factory floor. The build skill supplies its verification command (§2); no fallback to the factory repository's skill, command, environment snapshot or policy. A missing optional policy keeps the floor and permits no automatic merge. Use a fresh sandbox per attempt and share repository environment snapshots only within that repository.
- **Scope of the rollout.** Only plan, its task builds and the reviews of those builds need multi-repository routing. Enrolling a project does not turn on dependency upgrades, general issue triage or review of unrelated PRs. The factory operator's global container cap remains shared; task status, stops and per-board budgets do not.

## 2. Building a task

`BuildWorkflow` for a `build` trigger, modeled on triage's implement path (`triage/workflow.ts`):

1. **load-task:** read the board branch, check it as the approve run does (`checkBoard()`, `boardHistoryProblem()`, `approval.json` on top of the approved SHA), and take the task by id. Refuse if the approval is gone, the task is `build: "person"`, or `status.json` does not say this attempt is the current one (the scheduler writes the attempt number before it enqueues, so a stale trigger ends as `superseded`).
2. **prepare:** start a fresh harness session with a clean checkout pinned to the target repository's default-branch head (`headSha`). Read the policy and build skill through the GitHub API at that SHA. Do not take the skill or harness settings from the workspace after editing begins.
3. **implement:** run Claude Code with the repository's build skill, the approved task (title, brief, done conditions and allowed files), and the board's summary and relevant answers. The board and task are data. Record the session outcome and collect the diff from the same checkout before teardown; if that workspace is lost, fail the attempt rather than publish from a restored snapshot.
4. **verify:** `changedFiles(headSha)` and three checks, in code:
   - **area:** every changed path is `withinPattern()` one of the task's `files`. A symbolic link is refused anywhere (an area does not say where a link may point). Nothing outside the area is ever committed, unlike a warning in the prompt.
   - **floor and policy:** nothing `triageForbidden(policy)` matches, link-aware (`touchesPattern`), as for a triage fix.
   - **gate:** run the command declared in the default branch's build skill (a required `verify` field in its frontmatter) inside the credential-free sandbox. For oxc-factory this is `vp run ready`; another project might use `cargo test --workspace`. A missing command or build skill blocks the task, rather than letting the model choose or declare success. Preparation must not require `vp install` in a non-Vite project: use that project's setup for its toolchain and any install it needs.
     The agent gets one in-turn chance to fix a failing gate; an area or policy violation fails the attempt without retries.
5. **pull-request:** `commitChanges()` on `headSha`, `branchState()` and `openOrUpdatePullRequest()` to `factory/build-<n>-<task id>` (`buildBranch()` in `branches.ts`). The title goes through `neutralizeTitle()`; the body links the board revision and the issue, and lists the done conditions through `neutralize({ comment: true })`. No closing keyword: the issue closes when the board is done (§3).
6. **request-review:** enqueue a `ReviewTrigger` of a new kind `build`, named after the head commit, as `#requestReview()` does for triage (`triage/workflow.ts:787`).
7. **record:** enqueue `advance` on the plan agent with the attempt's outcome (the scheduler re-reads GitHub; the outcome is only a hint), then **cleanup**, then `step.reportComplete`.

A `fix` trigger runs the same steps with `prepare` checking out the pull request's head (the branch must still hold only the App's commits, `branchState()`), and the prompt adds the review's blocking findings in `<review>`. The findings come from the review run's recorded output (`record-review`), never from comment text on GitHub.

## 3. Status, ordering and caps

**Status lives on the board branch, in `status.json`** beside `board.json` and `approval.json`, one commit per change, written only by the scheduler with `writeRevision()` (compare-and-swap). `boardHistoryProblem()` already requires every commit to be the App's; `checkBoard()` learns that `board.json` must be unchanged since the approved commit. Per task: `state` (`waiting`, `building`, `in-review`, `fixing`, `ready`, `merged`, `failed`, `needs-person`, `person-builds`), `attempt`, `failures` (counted against the retry cap; a resume leaves room for one more), `fix_rounds`, `fix_cause` (`review` or `conflict`, while `fixing`, so a resent trigger keeps it), `pr`, `head`, `reason`. Per board: `board_sha` (the approved commit it tracks), `state` (`building`, `stopped`, `done`), `stopped` (`person` or `budget`), `sandbox_ms`, `budget_ms`, and `handled_resume` (the issue event id of the newest `plan: approved` it has handled, so each resume applies once and the approval itself, taken on the first advance, resumes nothing). `parseStatus()` refuses a status that does not fit its board (`plan/status.ts`). Alternative: Durable Object storage only (cheaper writes, but not visible on GitHub and lost with the object).

**Status on the issue:** the M1 status comment gains a state column per task, re-rendered from `status.json` on every change (`plan/report.ts`). A short comment goes out only for events a writer must act on: a task needs a person, a pull request is ready to merge, the board is done or stopped. The factory sets `plan: building` while the board builds and removes it when the board is done or stopped.

**Ordering: a task starts when every task it depends on is merged.** No stacks in M2: the default merge is a person's, so a stack would pile up unmerged pull requests on each other, and a merged base that changes under a stacked branch needs a rebase the factory cannot yet review. A person's merge of a `factory/build-*` pull request reaches the scheduler as a `pull_request.closed` webhook, which `plan/webhook.ts` routes to `advance` by branch name. Alternative: stack a dependent on its dependency's branch (faster for chains; needs rebase-and-re-review on every base change, left for M3).

**Tasks marked `build: "person"`** are `person-builds`: the scheduler comments once naming them, and treats one as merged only when a writer closes it out after merging their own pull request, by ticking its done box in the status comment. The box shows once the task's dependencies are merged; the tick is attributed and checked live like a ticked answer (§7a), and a tick before then is ignored and undone by the re-render. The scheduler honors a tick only against the status the comment showed (the one passed in, not the one this advance computes), and the advance passes only ticks made after that status's comment was rendered, so a chain of person tasks closes out one layer per advance and a tick left on an earlier render never counts. A resume (`plan: approved`) never closes one out, so its dependents never build without the person's work. (M3 may link a person's pull request to a task.)

**Caps** (constants in `plan/schedule.ts`, unit-tested):

| Cap                                                                            | Value     | On reaching it                                         |
| ------------------------------------------------------------------------------ | --------- | ------------------------------------------------------ |
| Tasks building or fixing at once, per board                                    | 3         | others wait                                            |
| `buildSandbox` containers (`max_instances`)                                    | 6         | a start waits, as the queue already does               |
| Automatic retries of a failed build                                            | 1         | `failed`                                               |
| Fix rounds per task                                                            | 2         | `needs-person`: the PR stays open with the last review |
| Implement / fix step                                                           | 2 h / 1 h | the attempt fails                                      |
| Sandbox time per board (sum of build and fix steps, recorded in `status.json`) | 12 h      | no new attempt starts; the board is `stopped: budget`  |

Token caps stay for M3: the Think agent reports no token count to the Workflow today. Alternative: a lower per-board cap (6 h) until the live numbers are known.

**Stop and resume:** a writer adds `plan: stop`; the scheduler starts nothing new and removes the label after recording `stopped`. Adding `plan: approved` again resumes, re-dispatching `failed` tasks once more and treating a stop by budget as lifted for one more budget. Each resume is recorded in `handled_resume` and applies once. When one advance reads both a stop and a resume, the later one, by issue event id, wins: a newer stop consumes the resume, and a newer resume removes the stop label without stopping. A stop whose event the scheduler cannot find wins. A re-plan carries the time spent, and its approval adds one budget when the budget is spent, as a resume does. Open pull requests are never closed by a stop.

**Re-planning:** `plan: run` on a board with a task `building`, `in-review` or `fixing` is refused with a comment ("add `plan: stop` first"); once the board is stopped, only a task still `building` or `fixing` refuses it, since a stop lets a running attempt finish and leaves pull requests in review open (`replanRefusal()`). A new revision keeps the status of tasks that are `merged` and whose `id`, `files`, `brief` and `done` are unchanged; every other task starts over, and the new revision needs a new approval.

**Done:** every task `merged` (a `person-builds` task once closed out). The scheduler comments, removes `plan: building`, and leaves the issue open for a writer to close. The board branch is kept; deleting plan branches when the issue closes is a separate small change (M1 left it for M2, §8 there).

## 4. Merge rule for planned tasks

**Recommendation: a new kind in `AUTO_MERGE_KINDS`, `planned-task`, empty by default, so a person merges every planned task unless the repository lists its paths.**

- `eligibility()` (`review/pr.ts:127`): an App pull request from `factory/build-<n>-<id>` in this repository whose commits are all the App's is `{ eligible: true, as: "planned-task" }`. Feature branches stay ineligible.
- `mergeDecision()` (`review/report.ts:127`) treats `planned-task` like `triage-fix` (`policyRefusal()`, `isSensitivePath`, the file-count checks, symbolic links never), with `auto_merge["planned-task"]` in place of `auto_merge["triage-fix"]`, and adds one check: the board at its approved commit still has this task, still approved, and every changed path is within its `files`. That is read in merge-decision and again in the merge step, with the policy, at the base branch's newest commit.
- `validatePlan()` sets a task's `merge` to `factory` only when every pattern in its `files` is within the list. It is shown on the board; the merge-time check on the actual paths is what counts.
- This repository's policy lists `README.md` and `docs/**/*.md` for triage fixes. M2 adds no `planned-task` entry here, so a person merges every planned task; listing docs paths later is a one-line policy change.

Alternatives: reuse `auto_merge["triage-fix"]` (one list, but a planned task is larger and written from a different source); a per-board opt-in on the issue (a writer could approve auto-merge with the plan, but labels carry no path list).

## 5. Failure and retry

- A failed or timed-out build step fails the attempt. The scheduler retries once, from the default branch's newest head, then marks the task `failed` with the run link. Area and policy violations, and an invalid policy, are not retried.
- A pull request with conflicts (`mergeable: false` on the scheduler's read): the scheduler starts a `build` from the new head on the same branch, counted as a fix round. Someone else's commit on the branch (`branchState()`) makes the task `needs-person`; the factory never force-moves it.
- A closed, unmerged build pull request: the task is `needs-person`; a writer resumes it with `plan: approved` (one new attempt).
- A run the status says is running but the scheduler cannot find has its trigger sent again, so a lost trigger only delays the task; the builder names each trigger by task, attempt and fix round, so a repeat of one that arrived starts nothing new.
- A step that fails to write `status.json` (compare-and-swap lost) is retried by the Workflow; the next advance recomputes. Nothing is decided from a stale read: each advance reads the tip it writes on.
- Every run logs through `log()`: `build-start`, `build-verified`, `build-pr`, `advance`, `task-state`, `board-done`, `run-end`.

## 6. Security

Everything AGENTS.md's rules require of triage's fixes holds for builds:

- **Credentials stay outside the coding session.** Revoke any repository-scoped, read-only clone token before starting Claude Code. Route model requests through AI Gateway's Anthropic endpoint. The harness limits credential injection to that endpoint through container egress: with Unified Billing the gateway token is `apiKey`; with a stored Anthropic provider key the gateway token goes in `cf-aig-authorization`. Do not put real tokens in setup commands, CLI settings, snapshots or session files. The Workflow does every GitHub write. The current Workers AI configuration does not establish that Claude is enabled on the gateway; verify access and billing before enabling builds.
- **Task text is data.** The board is planner output from a writer's direction and writers' comments, approved by a writer, but it is still wrapped as data, and the protection is structural: the area check, the floor and policy, and the merge gate hold whatever the task says.
- **No `.github/`, `.agents/` or `.vite-hooks/`, ever** (`TRIAGE_FORBIDDEN_PREFIXES`): workflows pushed to a branch run with the repository's secrets before review. A task whose area may touch them is `build: "person"` already (`buildBy()`).
- **Instructions come from the default branch:** skill and policy at `headSha` through the API. The review agent keeps reading its skill at the base commit.
- **The approval is re-checked at every dispatch and at merge,** never cached: approved SHA, App-only history, unchanged `board.json`.
- **Agent text reaches GitHub only through `markdown.ts`.** The scheduler writes the status comment from `status.json`, never from agent text beyond what the board already holds.
- **No new GitHub token permissions.** The scheduler and the implementation workflow use the App client inside steps; `plan: stop` and `plan: approved` are attributed from the issue's events, as in M1.

## 7. Website

Add a `build` entry to `apps/website/src/agents.ts`. A read-only board page, `/plans/$owner/$repo/$issue`, resolves the enrolled repository and renders its `board.json` and `status.json`, with links to its pull requests and runs. Show the repository on run lists and filter drill-downs by it. A run ID is not authorization: do not enroll private repositories until board pages, run lists and logs all enforce the viewer's access to that repository. Until then, use public repositories for the rollout.

## 7a. Answering questions

Approved on 2026-12-04, built first (row 0 of §8). M1 asks maintainers to answer in a comment and add `plan: run`; M2 records each answer on the board, so `plan: approved` approves the answers with the tasks.

- **Ticked options.** The status comment renders each question as a line `Question qN: ...` followed by one task-list box per option (`- [ ] **qN a.** ...`) and one for Other. Each question starts with the planner's recommendation ticked and recorded as `recommended`. A writer who ticks another box answers it: GitHub sends `issue_comment.edited` with the writer as sender and the old body in `changes.body.from`; the route compares the two bodies (`tickChanges()`), and the run records the tick as an `option` answer by the sender, after checking live that the sender can push and that the comment is the App's status comment.
- **Custom input.** The Other box says to quote-reply the question line. A writer's comment with a quoted `> Question qN` line answers qN with the comment's own lines below the quote, as an `other` answer; one comment can answer several questions. The run reads every comment newer than the board's `answers_read_through`, so an answer whose trigger the queue dropped is still read by the next answer run.
- **Recorded on the board.** `board.json` gains `answers` (one per question, in order: `kind` `recommended`, `option` or `other`, the letter or `text`, `by`, `at`, the `comment`, and `asked_at`), `replan` and `answers_read_through`. An answer run writes the answers in a revision of its own with `replan: true`, then plans again in the same run, with the answers in the previous board the planner reads. A question the new plan asks in the same words (id, text, options, recommendation) keeps its answer and its `asked_at`; any other starts from the recommendation again. `checkBoard()` requires one well-formed answer per question, and an approval refuses a board with `replan: true`.
- **Approval holds every earlier answer.** The relay delivers each event on its own, so a label can arrive before the tick made just before it, and the approve trigger can displace a pending answer trigger. An approval therefore refuses, saying to wait for the answer run and add the label again, unless the live status comment shows the tip and ticks exactly the boxes the board records (whoever ticked them, so a stray tick blocks it too), and no writer's quote-reply after `answers_read_through` would change an answer (`pendingAnswers()`). Each author is checked once per run; only writers count toward the cap of 20, so quote-replies by people who cannot push cost a check each but do not use it up; only more than 200 distinct authors since the last recorded answers leave one unchecked and refuse the approval. After a failed run, whose status comment shows no plan, the refusal says to add `plan: run`.
- **Ignored, with a note on the issue.** A tick on a comment that showed an older revision (the comment carries the revision in a marker), a tick of Other (it needs text), two boxes ticked in one edit, a quote of a question the board does not ask or asked again since the comment was written (`asked_at`), an empty answer or one over 2000 characters, and any answer after approval. Answers by people who cannot push are left out without a note; their ticks are undone the next time the factory renders the comment from the board (not at once when the queue drops their trigger).
- **Who can tick.** GitHub's docs say only that people "can select or deselect the checkboxes"; the repository roles table lets Moderate, Write, Maintain and Admin "edit anyone's comments on issues", and Read and Triage only their own. So someone with Moderate but no push can tick a box in the App's comment: the run ignores it (the sender fails `hasWriteAccess`) and renders the comment from the board, which undoes it; until a render does, an approval refuses. That only writers' ticks are recorded rests on the live check, not on who GitHub lets tick; the event's sender as the one who ticked is a live check (§9, 6).
- **Untrusted text.** An answer's text reaches the planner only inside the previous board, wrapped and marked as data like the direction's comments. Everything echoed back (Other answers, notes) goes through `neutralize()`, on one line, so it cannot add a box.

## 8. Building it

**Harness smoke test (before wiring the builder):** run one small Markdown task in a disposable checkout with publication disabled. Confirm Claude Code authenticates through container egress, receives the task and skill, and returns edits the workflow can collect and verify independently. Confirm a lost workspace or out-of-scope edit fails without publishing. The smoke test neither pushes a branch nor opens a PR. Only then connect the harness to the scheduler.

One pull request per row, in order, each labeled `review: skip`; a person merges each. Sizes are rough.

| #   | Change                                                                                                                                                                    | Files                                                                                    | Size |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ---- |
| 0   | Answering questions (§7a): ticked options and quote-replies, recorded on the board                                                                                        | `plan/{answers,board,report,webhook,workflow,direction,prompt}.ts` (+tests), `relay.yml` | M    |
| 1   | Status schema and `nextActions()` (ordering, caps, retry, stop, re-plan carry-over)                                                                                       | `plan/status.ts`, `plan/schedule.ts` (+tests)                                            | M    |
| 2   | Board branch: `status.json` writes, `checkBoard()` with status                                                                                                            | `plan/branch.ts`, `plan/board.ts` (+tests)                                               | S    |
| 3   | Scheduler: `advance` trigger and run, reconcile step in every plan run, `plan: stop`, resume, a person task's close-out box, `pull_request.closed` routing, status column | `plan/{agent,webhook,workflow,report}.ts` (+tests), `index.ts`                           | L    |
| 4   | Implementation workflow: Claude Code harness, diff-area check and `buildBranch()`                                                                                         | `build/` (+tests), `branches.ts`, `agents.ts`                                            | L    |
| 5   | Review hand-off and merge rule: `build` review kind, `planned-task` eligibility and `mergeDecision()`, `auto_merge["planned-task"]`, advance on review end and merge      | `review/{pr,report,workflow,webhook}.ts`, `policy.ts`, `protected.ts` (+tests)           | M    |
| 6   | Fix rounds: `fix` trigger from recorded findings, conflict rebuilds, caps                                                                                                 | `build/workflow.ts`, `plan/schedule.ts` (+tests)                                         | M    |
| 7   | Wiring, skill, docs: harness and Workflow bindings in `cloudflare.config.ts`, `.agents/skills/build/SKILL.md`, `docs/agents/`, README, AGENTS.md                          | as listed                                                                                | M    |
| 8   | Website: `build` agent entry and the board page                                                                                                                           | `apps/website/src/`                                                                      | M    |

Carry the repository identity into rows 2–3 (board storage and scheduler dispatch), 4–5 (build, review and their GitHub clients), 7 (enrollment, webhook verification and onboarding docs) and 8 (visibility). Keep the existing single-repository route working while these land. Do not enable a second repository until the whole round trip preserves the target.

**Acceptance:**

1. In oxc-factory, approve a two-task board once. The factory opens the first PR; only its merge starts the dependent task. Merging the second leaves the board `done`. Neither task needs a child issue or a `triage: implement` label. An out-of-area change fails verification without publishing a PR.
2. Enroll a second public repository on the same deployment using only operator configuration and that repository's files. Repeat the two-task flow with a different verification command and confirm the run actually executed it. Its PRs, board updates and reviews stay in that repository.
3. In routing and workflow tests, use the same issue, PR and task numbers in both repositories but different policies. A stop, retry or merge in one changes nothing in the other. An unenrolled delivery, a relay signature claiming the other repository, or an attempt whose installation lost access produces no GitHub write. A duplicate delivery for a current attempt opens no second PR.

## 9. What M1's live test must confirm first

1. The relay forwards `issues.labeled`, and `plan: run` publishes a board; `plan: approved` records `approval.json`.
2. `moveBranch()`'s GraphQL `updateRefs` compare-and-swap works against the live API, and refuses a stale `beforeOid`. M2 writes `status.json` through it many times per board.
3. GitHub refuses a pull request from the orphan `factory/plan-<n>` to `main`.
4. Labeler attribution from issue events, and the queue's events token, work live (M2 adds `plan: stop`).
5. Triage's `request-review` hand-off reaches the review agent, and the review agent's merge gate refuses an App pull request outside the allowlist (#42's default), since M2 reuses both.
6. A tick in the App's comment sends `issue_comment.edited` with the ticking person as `sender` and the previous body in `changes.body.from` (§7a).
7. Issue event ids increase with time, since a resume applies only when its `plan: approved` event id is newer than `handled_resume` (§3), and a stop and a resume read together are ordered by their event ids. If they did not, a resume could be skipped (fail-safe: it starts nothing), never applied twice, but a resume could also override a stop added after it.

## 10. Left for M3

- A coordinator that answers a plan's questions in prose between plans (ticks and quote-replies are in M2, §7a).
- A single direction whose tasks span repositories. Independent boards in multiple repositories are in M2.
- Stacking dependents on unmerged branches; linking a person's pull request to a `person` task.
- Token caps; per-board budgets set by a writer.
- Hand-edited boards; CODEOWNERS of the plan's areas as approvers.

## 11. Open questions

1. Does approval start the build (recommended), or a separate `plan: build` label?
2. Dependents wait for their dependencies to merge (recommended), or stack on unmerged branches?
3. A separate `auto_merge["planned-task"]` list (recommended), or reuse `triage-fix`'s?
4. Caps: 3 tasks at once per board, 1 automatic retry, 2 fix rounds, 12 sandbox-hours per board. Right for a first version?
5. Status in `status.json` on the board branch (recommended), or Durable Object storage only?
6. The board page in M2 (recommended), or the status comment only until M3?
