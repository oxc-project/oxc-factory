# build

Builds one task of an approved plan board ([plan](plan.md), [spec](../design/self-development-m2.md)). Nothing outside the factory starts it: the plan agent's scheduler starts a build when a task's dependencies are merged, and a fix round when its pull request needs one.

For each attempt:

1. It reads the board from its branch and checks it again: still approved at the same commit, passing its checks against the default branch's [policy](policy.md), the task built by the factory and not a person, and the board's build status (`status.json`) naming this attempt as the task's current one. Otherwise it stops; the scheduler decides what happens next.
2. It clones the default branch's head, and reads the policy and the skill, [`.agents/skills/build/SKILL.md`](../../.agents/skills/build/SKILL.md), from the default branch through the GitHub API. An invalid policy, or no skill, fails the attempt.
3. The agent builds the task: its brief, done conditions and file area, with the plan's summary for context. It has two hours and a budget of tool steps by the task's size (100 for S, 175 for M, 250 for L and for an `implement: run` task; 80 for the turn that fixes `vp run ready`), which the prompt states. Out of steps, it can only return its report: when it then says it did not build the task, or when the model ends a turn with text alone and no report, the factory, going by its own records and never the model's text, has the agent continue in the same conversation and sandbox with a fresh budget, at most twice, within the phase's time limit (two hours for a build, one for a fix round). The models on Workers AI can answer with text alone even when the turn requires a tool call; the factory then asks the model again in the same turn, up to twice, with a note that a tool call is required, so the turn goes on. A model that still ends a turn with text alone has not failed a call, so its fallback never answers; once a turn of the phase ended that way, its continuations, and the turn that fixes `vp run ready`, run on the fallback model first (GLM-5.3, then DeepSeek), rather than asking the same model again in the same conversation. When the last continuation runs out of steps too, the attempt fails without a retry, since a retry would start over: the task is likely too big for one build, and a writer splits it with task feedback or builds it. When the turns fell short otherwise (one ended without a report), the attempt fails and is retried. A report that says the task cannot be built as approved, within its budget, fails the attempt without a retry, but only when it is credible: by the factory's own count, the implement phase's turns made at least two model calls in all before their reports (the turn that fixes `vp run ready` counts its own), and its reason has at least 20 characters. A refusal after almost no work, or with an empty or placeholder reason, counts as a turn that ended without a report, so it continues and, if the turns keep falling short, is retried. The same holds for the turn that fixes `vp run ready`: a refusal there that is not credible leaves the change to be checked as it stands. A turn the model API cuts off with a transient error (a rate limit, a timeout or a server error, a stalled stream, an interrupted turn) is resumed in the same conversation and sandbox after a wait of a minute, then five, at most twice, with the steps its budget has left and only while the phase's time limit leaves at least ten minutes, so it spends neither a continuation nor the attempt; any other model error, or a third, fails the attempt as before. On a board an `implement: run` wrote ([plan](plan.md#implement-run)), the task is the issue's own title and body, and its area is every path.
4. The factory checks the change: every changed path is within the task's area (a pattern ending in `/` admits what is inside that directory), there is no symbolic link, and nothing is under `.github/`, `.vite-hooks/`, `.agents/` other than the skills in `.agents/skills/`, or the policy's `triage_forbidden`; on an `implement: run` board, nothing under `.agents/` at all, and no `package.json`, pnpm file, `.npmrc`, `.pnpmfile.*` or build config changes either. A change that fails these is discarded, and the attempt is not retried. Then it runs `vp run ready`; if only that fails, the agent gets one more turn to fix it.
5. It commits the change on the cloned commit, to `factory/build-<issue>-<task id>`, and opens or updates a pull request from it, after checking the approval again. Someone else's commit or pull request on the branch fails the attempt; the factory never moves the branch over it. The pull request links the board and lists the done conditions; it has no closing keyword, since the issue stays open until the board is done.
6. It asks the [review](review.md) agent to review the pull request, records how the attempt ended, and has the scheduler advance the board.

A draft task's attempt goes differently after step 3; see [Drafts](#drafts).

A failed attempt is retried once, from the default branch's newest head; a second failure marks the task failed. A writer's `plan: approved` on the issue resumes it with one more attempt.

## Progress on the issue

Each task has one progress comment on the direction issue, which every run of the task edits as it goes, with a line per attempt and fix round: when it started, the step it is in (preparing the sandbox, implementing, verifying, fixing what `vp run ready` reported, opening the pull request) since when, and the time so far. When a run ends, its line shows the pull request it opened or pushed to, or why it failed: the agent's own reason when it said the task cannot be built (on one line, cut to 300 characters, as inline code so nothing in it renders), that it kept running out of steps, the model kept ending its turns without a report, or refusing the task without enough work or a real reason, the check that refused the change (the area check with the paths outside the area, a path the factory never commits, `vp run ready` failing with its exit code or running out of time), or the step it failed or timed out in, with the cause for a model turn (such as the model API's status, or the model ending its turn without a report). Beside that reason, it holds only the factory's own phrases, times, numbers, the task's title and paths it checked, never an error's text or a command's output; the full log is on the [website](../../README.md#running-and-inspecting), which each line links when the Worker's `WEBSITE_URL` is set. The status comment's state cell links each task's progress comment.

The writes are best effort: a failed write is logged (`progress-write-failed`) and never fails or retries the build. A run that stops before it starts preparing (superseded or refused when it reads the board) adds no line. A re-planned board's task starts its lines afresh in the same comment. When a run creates the comment (or finds one its agent did not know), it asks the scheduler to show the status comment again, so the link appears while the run is going.

## Drafts

A task whose area lies within `.github/` is a draft (`build: "draft"` on the board, see [plan](plan.md)). The factory never commits or pushes under `.github/`: a workflow on a pushed branch runs with the repository's secrets before anyone reviews it. So the agent builds the task in its sandbox as usual, and then:

1. The factory stages the change as one tree, and checks that tree: every path within the task's area and inside `.github/` as written, no symbolic link, no file git shows as binary (deleted ones included), nothing the policy's `triage_forbidden` names, and no text that starts like one of the factory's comment markers, since the diff is shown exactly as it is. `vp run ready` does not run, since it runs no workflow; the prompt asks the agent to check the files' syntax itself.
2. It checks the approval again, and posts that tree's diff (`git diff` against the cloned commit, verbatim in a code block, so it applies as shown) in the task's draft comment on the issue, with the agent's summary, the run and the approved revision; a later attempt edits the same comment. A diff too long for a comment fails the attempt without a retry.
3. The task's state becomes `drafted`, and the status comment links the diff and shows the task's done box. Someone who can push reviews the diff, applies it (`git apply`) in a pull request of their own, and ticks the box once that is merged. GitHub shows who edited a comment: apply only a revision the factory wrote.

A draft has no pull request, so it gets no review and no fix round.

## Fix rounds

When the review requests changes, or the pull request conflicts with the default branch, the scheduler starts a fix round, at most two per attempt:

- **After a review,** the agent gets the review's summary and its blocking findings, from what the review agent recorded on that commit, never from comments, and commits on top of the pull request's head.
- **After a conflict,** the agent rebuilds the task on the default branch's head, with the old head fetched to read its change from.

A round checks its change like a build, and the area and policy again on every path the pull request then changes. The branch moves only from the head the round started from. When a round fails, or the cap is reached, the task needs a person, and the pull request stays open with its last review.

## Merging

A person merges a planned task's pull request unless the repository's policy lists every path it changes under `auto_merge["planned-task"]`; then the review agent may merge it, under the same rules as a triage fix, while the task is still on the approved board and every path is within its area (see [review](review.md)). This repository lists none. When a pull request merges, the scheduler starts the tasks that waited for it; when every task is merged, it comments on the issue and the board is done.

## Limits

At most three tasks of a board build or fix at once, and six build sandboxes run across boards. A board's builds and fix rounds share twelve sandbox-hours; when they are spent, the board stops until a writer adds `plan: approved` again.

## Using it on a repository

1. Set up the [plan](plan.md) agent; the build agent builds in `PLAN_REPO`.
2. Commit a skill at `.agents/skills/build/SKILL.md`. [This repository's skill](../../.agents/skills/build/SKILL.md) is an example. Without one, every attempt fails.
3. To let the factory merge some planned tasks, list their paths under `auto_merge["planned-task"]` in the [policy](policy.md).
