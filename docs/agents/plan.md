# plan

Turns a direction issue, a larger goal written as an issue, into a plan: a task board a maintainer approves. Once approved, it schedules the board's tasks for the [build](build.md) agent until each is merged. This is self-development ([M1 spec](../design/self-development-m1.md) for planning, [M2 spec](../design/self-development-m2.md) for building).

When someone who can push adds the `plan: run` label to an open issue:

1. It checks live that the issue still has the label, and that the issue's events name the person who added it, as the webhook reported them, as its last adder, and that they can push (the triage role can add labels without push access); otherwise it removes the label and says why. It removes `plan: run`, so adding it again plans again, and reads the issue and the comments of people who can push. Triage leaves every issue with a `plan:` label alone.
2. It clones the default branch, and reads the repository's [policy](policy.md) and the skill, [`.agents/skills/plan/SKILL.md`](../../.agents/skills/plan/SKILL.md), from the default branch through the GitHub API. An invalid policy, or no skill, ends the run.
3. The agent reads the code and returns a plan: a summary, up to 12 tasks, each with a file area, a brief, done conditions and a size, and up to 5 questions with options.
4. The factory checks the plan: the ids, the dependencies (no cycle), the file patterns, that no pattern starts with a near miss of a name at the repository's root (such as `agents/` for `.agents/`: the same name but for case or a leading dot, or a directory one character from an existing one; read at the commit the planner read; a brand-new top-level name is allowed), and that two tasks that may run at once have areas that cannot overlap. A plan that fails gets one more try with the errors; a second failure is reported on the issue and publishes nothing. The factory, not the agent, sets who builds each task (a person when its area may touch `.github/`, `.agents/`, `.vite-hooks/` or the policy's `triage_forbidden`) and who merges it (a person, for now).
5. It commits `board.json` to `factory/plan-<number>`, a branch whose history holds only board revisions, updates one status comment on the issue with the plan and the board's commit SHA, removes `plan: approved`, and labels the issue `plan: ready`.

Each question in the status comment has a box per option and one for Other, and starts with the planner's recommendation ticked. To answer, someone who can push ticks another box, or, for an answer of their own, quote-replies the line `Question qN:` and writes it below the quote; one comment can answer several questions. The factory records each answer on the board with who gave it, and plans again. It ignores, with a note, a tick on an outdated comment, a quote of a question that has changed since, and answers after approval; ticks by people who cannot push are undone. `plan: approved` is refused while the comment's boxes differ from the recorded answers or a quote-reply is not recorded yet.

To approve, someone who can push adds the `plan: approved` label. It approves the ticked answers with the tasks. It approves the latest board revision committed before the label was added, checked live from the issue's events: the factory refuses, removes the label and says why when the branch's tip is newer than the label, when a plan run was in progress when the label was added, when the person who added it cannot push, or when a check fails: every commit on the branch is its own, the board still passes its checks against the default branch's policy, and the issue's title and body have not changed since the plan. Then it commits `approval.json` on top, removes `plan: ready`, says who approved what, and starts building (below). To change a plan, comment what should change, then add `plan: run` again; the new revision needs a new approval. To drop it, close the issue.

The plan, approval and answer runs of an issue share one queue, so they never overlap. While a run is active, the queue keeps one more: a newer label replaces the waiting run, and nothing is posted about the one replaced, so remove and add the label again if it still applies.

## Building an approved board

The plan agent schedules the build. Each time something the board waits for may have happened (an approval, a build or review that ended, a build pull request closed, `plan: stop`, a close-out tick), it reads the approved board again, checks it against the default branch's policy, decides what to start, and commits the new build status, `status.json`, to the board branch. A board that no longer passes the checks is put on hold, with a comment saying why.

- A task starts when every task it depends on is merged, at most three at once. The [build](build.md) agent builds it on `factory/build-<number>-<task id>` and the review agent reviews it; review findings and conflicts get up to two fix rounds.
- A task the factory may not build (its area may touch `.github/`, `.agents/`, `.vite-hooks/` or the policy's `triage_forbidden`) is a person's. Once its dependencies are merged, the status comment shows a done box for it; someone who can push ticks it after merging their own pull request.
- The status comment shows each task's state and pull request. The factory labels the issue `plan: building` while it builds, and comments when a task needs a person, a pull request is ready to merge, or the board is done or stopped.
- `plan: stop`, added by someone who can push, starts nothing new; running attempts finish and open pull requests stay open. Adding `plan: approved` again resumes, with one more attempt for failed tasks and one more budget of twelve sandbox-hours if it was spent.
- `plan: run` on a board with work in flight is refused until it is stopped and nothing still runs. A new revision keeps merged tasks whose work did not change, and builds nothing until it is approved.

When every task is merged, the factory comments, removes `plan: building`, and leaves the issue for a person to close.

## implement: run

For a scoped issue that needs no plan, such as a small feature request, someone who can push adds the `implement: run` label instead. The factory checks the labeler live, as for `plan: run`, and replaces the label with `plan: approved`, which stays and keeps triage off the issue. It refuses, with a comment, an issue that already has a board branch (use the `plan:` labels for it), an issue changed after the label was added (its `updated_at` is later than the label's second, or its title or body was edited in that second or later; review it and add the label again), and an invalid policy. Then, with no sandbox and no planner, it commits a one-task board to `factory/plan-<number>`: task `t01`, titled with the issue's title, its brief the issue's body (cut to 4,000 characters, with a link to the rest), and its area every path. It records the label as the board's approval in `approval.json`, with the labeler and the label's event, posts the status comment, and builds the task as above: review, fix rounds, `plan: stop` and the status all work the same.

The area names every path, but the build discards a change to `.github/`, `.agents/`, `.vite-hooks/`, the policy's `triage_forbidden`, or a file that runs in CI or at deploy time (a `package.json`, pnpm file, `.npmrc` or build config), and every symbolic link. A person merges the pull request unless the policy lists every changed path under `auto_merge["planned-task"]`, as for any planned task. Triage leaves every issue with an `implement:` label alone.

## Using it on a repository

1. Commit a skill at `.agents/skills/plan/SKILL.md`. [This repository's skill](../../.agents/skills/plan/SKILL.md) is an example.
2. Set `PLAN_REPO` in `apps/factory/cloudflare.config.ts`.
3. Add the [Factory relay workflow](../../.github/workflows/relay.yml), as for triage. Optionally, add an issue form like [this repository's](../../.github/ISSUE_TEMPLATE/direction.yml) for writing directions.
4. To build approved boards, set up the [build](build.md) agent too.
5. Create the `plan: run`, `plan: stop` and `implement: run` labels once (triage creates `implement: run` too). The relay forwards `issue_comment.edited` too, for ticks in the status comment. The first plan run creates `plan: ready` and `plan: approved`. An issue form must not apply a `plan:` or `implement:` label: GitHub applies a form's labels for any author, so anyone could opt an issue out of triage.
