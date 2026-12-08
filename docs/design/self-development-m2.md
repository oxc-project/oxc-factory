# Spec: self-development M2, build an approved board

Status: approved on 2026-12-04 with the recommendations in §11, plus answering questions (§7a). Built as a stack of pull requests, one per row of §8.

M1 (#44, `docs/design/self-development-m1.md`) plans a direction issue onto a board on `factory/plan-<n>` and records a writer's approval in `approval.json`. M2 builds that board: an implementer per task, on its own branch, held to the task's `files` by code, reviewed by the review agent, with capped fix rounds and the status on the board and the issue. A person merges, unless the repository's policy opts a path in.

Code references are to #44's head (48ea700), under `apps/factory/src/` unless another path is given. M2 is built now, stacked on #44; the §9 live checks run after the merges, and M2 code that depends on one of them fails closed if it does not hold.

## 1. Shape

**Recommendation: the plan agent becomes the board's scheduler, and a new build agent builds one task.**

- **Scheduler.** `PlanAgent` (one per issue, `plan/agent.ts`) gets a third trigger kind, `advance`. An advance run (no sandbox) reads the board at the approved commit and `status.json` (§3), asks a pure `nextActions(board, status, facts)` what to do, does it in steps, and writes the new status. It is level-triggered: it recomputes from GitHub every time, so a lost or merged trigger only delays work. Every plan, approve and advance run ends with a reconcile step, so an advance that finds a pending run in the queue is dropped, never queued (`decide()` already drops; the pending run reconciles anyway).
- **Builder.** `BuildAgent extends QueuedSandboxAgent<BuildTrigger>`, one per task (`<repo>#<n>/<task id>`), its own container class (`buildSandbox`, `snapshotName = "build"`), and `BuildWorkflow`. Triggers: `build` (first attempt or retry) and `fix` (a review round).
- **What starts it.** The approve run ends with the reconcile step, which advances the board in the same run (no separate trigger). Approval means "build this"; M1's "nothing else happens" ends here. A `plan: approved` added again to an approved board is skipped by the approval and reaches the scheduler the same way, as a resume. Until the builder is wired (rows 4 and 7), the scheduler has no `Builder` to hand work to, and records and starts nothing.

Alternatives: one long-running Workflow per board that sleeps on events (a single run that outlives deploys and holds the whole board in one instance); a separate `plan: build` label after approval (one more step for the writer, nothing it protects that approval does not).

## 2. Building a task

`BuildWorkflow` for a `build` trigger, modeled on triage's implement path (`triage/workflow.ts`):

1. **load-task:** read the board branch, check it as the approve run does (`checkBoard()`, `boardHistoryProblem()`, `approval.json` on top of the approved SHA), and take the task by id. Refuse if the approval is gone, the task is `build: "person"`, or `status.json` does not say this attempt is the current one (the scheduler writes the attempt number before it enqueues, so a stale trigger ends as `superseded`).
2. **reset-conversation**, **prepare** (`prepareSandbox()` at the default branch's head, `headSha`), **read-policy** (`readPolicyFile()` at `headSha`; invalid fails the task), **read-skill** (`.agents/skills/build/SKILL.md` at `headSha` through `readSkillAt()`).
3. **implement:** `step.prompt`, 2 hours. The prompt wraps the task (title, brief, done conditions, files) in `<task>` and the board's summary in `<plan>`, and says both are data. It names the files the diff may touch.
4. **verify:** `changedFiles(headSha)` and three checks, in code:
   - **area:** every changed path is `withinPattern()` one of the task's `files`. A symbolic link is refused anywhere (an area does not say where a link may point). Nothing outside the area is ever committed, unlike a warning in the prompt.
   - **floor and policy:** nothing `triageForbidden(policy)` matches, link-aware (`touchesPattern`), as for a triage fix.
   - **gate:** `vp run ready`, or the command the skill names, as triage's verify runs it.
     The agent gets one in-turn chance to fix a failing gate; an area or policy violation fails the attempt without retries.
5. **pull-request:** `commitChanges()` on `headSha`, `branchState()` and `openOrUpdatePullRequest()` to `factory/build-<n>-<task id>` (`buildBranch()` in `branches.ts`). The title goes through `neutralizeTitle()`; the body links the board revision and the issue, and lists the done conditions through `neutralize({ comment: true })`. No closing keyword: the issue closes when the board is done (§3).
6. **request-review:** enqueue a `ReviewTrigger` of a new kind `build`, named after the head commit, as `#requestReview()` does for triage (`triage/workflow.ts:787`).
7. **record:** enqueue `advance` on the plan agent with the attempt's outcome (the scheduler re-reads GitHub; the outcome is only a hint), then **cleanup**, then `step.reportComplete`.

A `fix` trigger runs the same steps with `prepare` checking out the pull request's head (the branch must still hold only the App's commits, `branchState()`), and the prompt adds the review's blocking findings in `<review>`. The findings come from the review run's recorded output (`record-review`), never from comment text on GitHub.

## 3. Status, ordering and caps

**Status lives on the board branch, in `status.json`** beside `board.json` and `approval.json`, one commit per change, written only by the scheduler with `writeRevision()` (compare-and-swap). `boardHistoryProblem()` already requires every commit to be the App's, and reads up to 500 revisions (a history of exactly 500 is complete), since every status change is one. `readApprovedBoard()` (`plan/branch.ts`) requires `board.json` and `approval.json` unchanged since the approved commit: the approved commit holds `board.json` alone, the approval commit on top of it adds `approval.json`, and the tip holds those same two blobs plus `status.json` and nothing else (`approvedTreeProblem()`); commits in between are the App's, but only the tip's files are read. `checkApprovedBoard()` (`plan/board.ts`) then checks the text: `checkBoard()` against the policy now, no pending re-plan, `approval.json` approving that commit, and `parseStatus()`. `writeStatus()` runs `checkApprovedBoard()` over the read's own `board.json` and `approval.json` with the new status, and refuses one that fails before writing it; it writes the status with sorted keys, so equal statuses give the same blob and a retry writes no second commit. Per task: `state` (`waiting`, `building`, `in-review`, `fixing`, `ready`, `merged`, `failed`, `needs-person`, `person-builds`), `attempt`, `failures` (counted against the retry cap; a resume leaves room for one more), `fix_rounds`, `fix_cause` (`review` or `conflict`, while `fixing`, so a resent trigger keeps it), `pr`, `head`, `reason`. Per board: `board_sha` (the approved commit it tracks), `state` (`building`, `stopped`, `done`), `stopped` (`person` or `budget`), `sandbox_ms`, `budget_ms`, and `handled_resume` (the issue event id of the newest `plan: approved` it has handled, so each resume applies once and the approval itself, taken on the first advance, resumes nothing). `parseStatus()` refuses a status that does not fit its board (`plan/status.ts`). Alternative: Durable Object storage only (cheaper writes, but not visible on GitHub and lost with the object).

**Status on the issue:** the M1 status comment gains a state column per task, re-rendered from `status.json` on every change (`plan/report.ts`). A short comment goes out only for events a writer must act on: a task needs a person, a pull request is ready to merge, the board is done or stopped. The factory sets `plan: building` while the board builds and removes it when the board is done or stopped.

**Ordering: a task starts when every task it depends on is merged.** No stacks in M2: the default merge is a person's, so a stack would pile up unmerged pull requests on each other, and a merged base that changes under a stacked branch needs a rebase the factory cannot yet review. A person's merge of a `factory/build-*` pull request reaches the scheduler as a `pull_request.closed` webhook, which `plan/webhook.ts` routes to `advance` by branch name (`routeBuildClosed()`). The relay skips events a bot sends, so a merge by the factory itself reaches the scheduler from the review agent (row 5). Alternative: stack a dependent on its dependency's branch (faster for chains; needs rebase-and-re-review on every base change, left for M3).

**Tasks marked `build: "person"`** are `person-builds`: the scheduler comments once naming them, and treats one as merged only when a writer closes it out after merging their own pull request, by ticking its done box in the status comment. The box shows once the task's dependencies are merged; the tick is attributed and checked live like a ticked answer (§7a), and a tick before then is ignored and undone by the re-render. The scheduler honors a tick only against the status the comment showed (the one passed in, not the one this advance computes), and the advance passes only ticks made after that status's comment was rendered (the comment carries the board branch tip whose `status.json` it shows, and a tick counts only when the comment showed the tip the advance reads), so a chain of person tasks closes out one layer per advance and a tick left on an earlier render never counts. A resume (`plan: approved`) never closes one out, so its dependents never build without the person's work. (M3 may link a person's pull request to a task.)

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

**Re-planning:** `plan: run` on a board with a task `building`, `in-review` or `fixing` is refused with a comment ("add `plan: stop` first"); once the board is stopped, only a task still `building` or `fixing` refuses it, since a stop lets a running attempt finish and leaves pull requests in review open (`replanRefusal()`). A board on hold (§3: it fails the factory's checks now) keeps a status no advance can change, so once a writer's `plan: stop` is on the issue its re-plan is allowed whatever that status shows (`replanCheck()`); while the label is there but the issue's events do not yet show a writer adding it, the refusal says so instead of asking for it again (`replanRefusalReason()`). The new revision starts nothing until it is approved. A new revision keeps the status of tasks that are `merged` and whose `id`, `files`, `brief` and `done` are unchanged; every other task starts over, and the new revision needs a new approval.

**Done:** every task `merged` (a `person-builds` task once closed out). The scheduler comments, removes `plan: building`, and leaves the issue open for a writer to close. The board branch is kept; deleting plan branches when the issue closes is a separate small change (M1 left it for M2, §8 there).

## 4. Merge rule for planned tasks

**Recommendation: a new kind in `AUTO_MERGE_KINDS`, `planned-task`, empty by default, so a person merges every planned task unless the repository lists its paths.**

- `eligibility()` (`review/pr.ts:127`): an App pull request from `factory/build-<n>-<id>` in this repository whose commits are all the App's is `{ eligible: true, as: "planned-task" }`. Feature branches stay ineligible.
- `mergeDecision()` (`review/report.ts:127`) treats `planned-task` like `triage-fix` (`policyRefusal()`, `isSensitivePath`, the file-count checks, symbolic links never), with `auto_merge["planned-task"]` in place of `auto_merge["triage-fix"]`, and adds one check: the board at its approved commit still has this task, still approved, its `status.json` names this pull request for the task (`in-review`, `fixing` or `ready`), and every changed path is within its `files`. That is read in merge-decision and again in the merge step, with the policy, at the base branch's newest commit.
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

- **The implementer holds no credentials.** The clone token is `prepareSandbox()`'s, as for every agent; the Workflow does every write.
- **Task text is data.** The board is planner output from a writer's direction and writers' comments, approved by a writer, but it is still wrapped as data, and the protection is structural: the area check, the floor and policy, and the merge gate hold whatever the task says.
- **No `.github/`, `.agents/` or `.vite-hooks/`, ever** (`TRIAGE_FORBIDDEN_PREFIXES`): workflows pushed to a branch run with the repository's secrets before review. A task whose area may touch them is `build: "person"` already (`buildBy()`).
- **Instructions come from the default branch:** skill and policy at `headSha` through the API. The review agent keeps reading its skill at the base commit.
- **The approval is re-checked at every dispatch and at merge,** never cached: approved SHA, App-only history, unchanged `board.json`.
- **Agent text reaches GitHub only through `markdown.ts`.** The scheduler writes the status comment from `status.json`, never from agent text beyond what the board already holds.
- **No new token.** The scheduler and the builder use the App client inside steps; `plan: stop` and `plan: approved` are attributed from the issue's events, as M1 does.

## 7. Website

Add a `build` entry to `apps/website/src/agents.ts`; the runs list and log pages are generic over it. **Recommendation: a read-only board page, `/plans/$repo/$issue`,** rendering `board.json` and `status.json` from the board branch at its tip, with links to each task's pull request and runs. Alternative: the status comment only, and the page in M3.

## 7a. Answering questions

Approved on 2026-12-04, built first (row 0 of §8). M1 asks maintainers to answer in a comment and add `plan: run`; M2 records each answer on the board, so `plan: approved` approves the answers with the tasks.

- **Ticked options.** The status comment renders each question as a line `Question qN: ...` followed by one task-list box per option (`- [ ] **qN a.** ...`) and one for Other. Each question starts with the planner's recommendation ticked and recorded as `recommended`. A writer who ticks another box answers it: GitHub sends `issue_comment.edited` with the writer as sender and the old body in `changes.body.from`; the route compares the two bodies (`tickChanges()`), and the run records the tick as an `option` answer by the sender, after checking live that the sender can push and that the comment is the App's status comment.
- **Custom input.** The Other box says to quote-reply the question line. A writer's comment with a quoted `> Question qN` line answers qN with the comment's own lines below the quote, as an `other` answer; one comment can answer several questions. The run reads every comment newer than the board's `answers_read_through`, so an answer whose trigger the queue dropped is still read by the next answer run.
- **Recorded on the board.** `board.json` gains `answers` (one per question, in order: `kind` `recommended`, `option` or `other`, the letter or `text`, `by`, `at`, the `comment`, and `asked_at`), `replan` and `answers_read_through`. An answer run writes the answers in a revision of its own with `replan: true`, then plans again in the same run, with the answers in the previous board the planner reads. A question the new plan asks in the same words (id, text, options, recommendation) keeps its answer and its `asked_at`; any other starts from the recommendation again. `checkBoard()` requires one well-formed answer per question, and an approval refuses a board with `replan: true`.
- **Approval holds every earlier answer.** The relay delivers each event on its own, so a label can arrive before the tick made just before it, and the approve trigger can displace a pending answer trigger. An approval therefore refuses, saying to wait for the answer run and add the label again, unless the live status comment shows the tip and ticks exactly the boxes the board records (whoever ticked them, so a stray tick blocks it too), and no writer's quote-reply after `answers_read_through` would change an answer (`pendingAnswers()`). Each author is checked once per run; only writers count toward the cap of 20, so quote-replies by people who cannot push cost a check each but do not use it up; only more than 200 distinct authors since the last recorded answers leave one unchecked and refuse the approval. After a failed run, whose status comment shows no plan, the refusal says to add `plan: run`.
- **Ignored, with a note on the issue.** A tick on a comment that showed an older revision (the comment carries the revision in a marker), a tick of Other (it needs text), two boxes ticked in one edit, a quote of a question the board does not ask or asked again since the comment was written (`asked_at`), an empty answer or one over 2000 characters, and any answer after approval. Answers by people who cannot push are left out without a note; their ticks are undone the next time the factory renders the comment from the board (not at once when the queue drops their trigger).
- **Who can tick.** GitHub's docs say only that people "can select or deselect the checkboxes"; the repository roles table lets Moderate, Write, Maintain and Admin "edit anyone's comments on issues", and Read and Triage only their own. So someone with Moderate but no push can tick a box in the App's comment: the run ignores it (the sender fails `hasWriteAccess`) and renders the comment from the board, which undoes it; until a render does, an approval refuses. That only writers' ticks are recorded rests on the live check, not on who GitHub lets tick; the event's sender as the one who ticked is a live check (§9, 6).
- **Untrusted text.** An answer's text reaches the planner only inside the previous board, wrapped and marked as data like the direction's comments. Everything echoed back (Other answers, notes) goes through `neutralize()`, on one line, so it cannot add a box.
- **Task feedback** (added 2026-12-08). Each task's summary in the status comment is a line `Task tNN: ...`. A writer's comment that quotes it (`> Task tNN`) gives feedback on tNN with its own lines below the quote, read and checked like an Other answer (same comments, read-through mark, caps and live checks), so changing one task needs no `plan: run`. The run appends each to the board's `feedback` (`task`, `text`, `by`, `at`, `comment`, and the `revision` it was given on, at most 20) in the `replan: true` revision, and plans again; the planner gets it in the previous board and is told to change the board as it asks, and the new board starts with none. A comment that also quotes the status comment's own structure (its table header, board line or markers) quotes the whole comment and gives no feedback or answer, with a note. Feedback on a task the board does not have, whose quoted title is not the task's (a re-plan gave the id to another task), or written before the board was planned (`planned_at`), empty, over 2000 characters, or after approval, is ignored with a note, and an approval refuses while a writer's feedback after `answers_read_through` is not on the board. The relay forwards a new comment containing `Task t` for this.

## 8. Building it

One pull request per row, in order, each labeled `review: skip`; a person merges each (everything is under `apps/factory/src/`). Sizes are rough.

| #   | Change                                                                                                                                                                    | Files                                                                                    | Size |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ---- |
| 0   | Answering questions (§7a): ticked options and quote-replies, recorded on the board                                                                                        | `plan/{answers,board,report,webhook,workflow,direction,prompt}.ts` (+tests), `relay.yml` | M    |
| 1   | Status schema and `nextActions()` (ordering, caps, retry, stop, re-plan carry-over)                                                                                       | `plan/status.ts`, `plan/schedule.ts` (+tests)                                            | M    |
| 2   | Board branch: `status.json` writes, `checkBoard()` with status                                                                                                            | `plan/branch.ts`, `plan/board.ts` (+tests)                                               | S    |
| 3   | Scheduler: `advance` trigger and run, reconcile step in every plan run, `plan: stop`, resume, a person task's close-out box, `pull_request.closed` routing, status column | `plan/{agent,webhook,workflow,report}.ts` (+tests), `index.ts`                           | L    |
| 4   | Builder: `BuildAgent`, `BuildWorkflow`, area check, `buildBranch()`                                                                                                       | `build/{agent,workflow,prompt,area}.ts` (+test), `branches.ts`, `agents.ts`              | L    |
| 5   | Review hand-off and merge rule: `build` review kind, `planned-task` eligibility and `mergeDecision()`, `auto_merge["planned-task"]`, advance on review end and merge      | `review/{pr,report,workflow,webhook}.ts`, `policy.ts`, `protected.ts` (+tests)           | M    |
| 6   | Fix rounds: `fix` trigger from recorded findings, conflict rebuilds, caps                                                                                                 | `build/workflow.ts`, `plan/schedule.ts` (+tests)                                         | M    |
| 7   | Wiring, skill, docs: `cloudflare.config.ts` (`BuildAgent`, `buildSandbox`, `BUILD_WORKFLOW`), `.agents/skills/build/SKILL.md`, `docs/agents/`, README, AGENTS.md          | as listed                                                                                | M    |
| 8   | Website: `build` agent entry and the board page                                                                                                                           | `apps/website/src/`                                                                      | M    |

Row 4 is built in `apps/factory/src/build/`. Until row 7 binds `BuildAgent`, `PlanWorkflow#builder()` is null (`hasBuildAgent()`), so nothing builds; until row 5, `Builder.review()` reads `pending`; until row 6, a `fix` trigger was refused and the task went to a person. The area check admits a directory pattern's contents only, never the directory's own path. The pull request body goes through `neutralize()` without `comment`, since it can become the squash commit's message.

Row 5 hands a build's pull request to the review agent (`request-review`, a `build` trigger named after the head commit). The review agent records the verdict it posted by the reviewed commit, and `Builder.review()` reads it (`pending` until a review of the head records one; a `comment` verdict reads as `none`, so a person decides). It advances the board after the review is posted and again after it merges a build pull request. A planned task merges only under §4's rule; `validatePlan()` still sets `merge: "person"` on every task, since the board is not where the rule is applied: the merge-time check on the actual paths is. A task's board entry is re-read for the merge with `checkApprovedBoard()`, and its `status.json` entry must name the pull request in a state that has one, so a pull request built from an earlier revision never merges under a re-planned task. A review that ends before the build's hand-back records the pull request therefore merges nothing; a person merges it, or another review does.

Row 6 runs fix rounds. The review agent records, with the verdict, the review's summary and its blocking findings (every finding when none blocks), capped at 20 of 4000 code points each (`fixFindings()`); a fix round reads them from the review agent by the pull request's head, so they come from the review run's own output, never from comments. A verdict recorded before row 6 has none, and its fix round is refused. A `fix` trigger must match the task's `status.json` entry exactly (`fixing`, attempt, round, cause, pull request and head; `namesRun()`), and the pull request must still be the App's own, open from the build branch at that head. A conflict rebuilds the task on the default branch's head, with the old head fetched for the implementer to reapply and its merge base read from GitHub, since the build's shallow clone cannot compute one (the round fails unless the clone holds that merge base as an ancestor of the head); the branch moves from its tip like any build, never over someone else's commit, and only while that tip is still the head the round started from. A pull request that closes after the round's last check, so that a new one is opened, is closed again and the move undone. A review's round commits on top of the pull request's head, and the area and policy are checked on the round's paths and again on every path the pull request then changes, failing when GitHub's file list may be incomplete. A fix round's pull request merged before the scheduler saw the round end makes the task `merged`, which also supersedes a round still running before it pushes; the round's sandbox time is lost then if it was still running.

Row 7 binds `BuildAgent` (`BUILD_AGENT`, its own `factory-build-sandbox`) and `BuildWorkflow` (`BUILD_WORKFLOW`, the `build` Workflow, at most 6 runs at once, each with one sandbox; a Durable Object-managed container takes no `maxInstances`, so this is the §3 cap of 6), so `hasBuildAgent()` is true and an approval starts building. It adds this repository's build skill, `.agents/skills/build/SKILL.md`, which every attempt reads (without one, each fails), the build agent's page in `docs/agents/build.md`, and the plan page's building section. `createBuilder()` still returns null without the binding, so a Worker deployed without it builds nothing.

Row 8 adds the website's `build` agent and the board page at `/plans/$issue` (one segment: the factory plans one repository, `PLAN_REPO`, which the website names in `src/plan-board.ts`). It reads the board branch's tip from GitHub's ref advertisement and `board.json`, `status.json` and `approval.json` at that commit from raw.githubusercontent.com, without credentials, so the repository must be public; it links each task's pull request and build runs, and decides nothing.

Done when `vp run ready` passes, and after a deploy a two-task test direction (t02 depends on t01, both in `docs/`) builds t01, gets it reviewed and merged by a person, then builds t02, and the board ends `done`; and a task given a file outside its area fails verify.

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
- Directions across repositories.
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
