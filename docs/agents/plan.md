# plan

Turns a direction issue, a larger goal written as an issue, into a plan: a task board a maintainer approves. It is the first step of self-development ([spec](../design/self-development-m1.md)): nothing is built from the plan yet.

When someone who can push adds the `plan: run` label to an open issue:

1. It checks live that the issue still has the label, and that the issue's events name the person who added it, as the webhook reported them, as its last adder, and that they can push (the triage role can add labels without push access); otherwise it removes the label and says why. It removes `plan: run`, so adding it again plans again, and reads the issue and the comments of people who can push. Triage leaves every issue with a `plan:` label alone.
2. It clones the default branch, and reads the repository's [policy](policy.md) and the skill, [`.agents/skills/plan/SKILL.md`](../../.agents/skills/plan/SKILL.md), from the default branch through the GitHub API. An invalid policy, or no skill, ends the run.
3. The agent reads the code and returns a plan: a summary, up to 12 tasks, each with a file area, a brief, done conditions and a size, and up to 5 questions with options.
4. The factory checks the plan: the ids, the dependencies (no cycle), the file patterns, and that two tasks that may run at once have areas that cannot overlap. A plan that fails gets one more try with the errors; a second failure is reported on the issue and publishes nothing. The factory, not the agent, sets who builds each task (a person when its area may touch `.github/`, `.agents/`, `.vite-hooks/` or the policy's `triage_forbidden`) and who merges it (a person, for now).
5. It commits `board.json` to `factory/plan-<number>`, a branch whose history holds only board revisions, updates one status comment on the issue with the plan and the board's commit SHA, removes `plan: approved`, and labels the issue `plan: ready`.

Each question in the status comment has a box per option and one for Other, and starts with the planner's recommendation ticked. To answer, someone who can push ticks another box, or, for an answer of their own, quote-replies the line `Question qN:` and writes it below the quote; one comment can answer several questions. The factory records each answer on the board with who gave it, and plans again. It ignores, with a note, a tick on an outdated comment, a quote of a question that has changed since, and answers after approval; ticks by people who cannot push are undone. `plan: approved` is refused while the comment's boxes differ from the recorded answers or a quote-reply is not recorded yet.

To approve, someone who can push adds the `plan: approved` label. It approves the ticked answers with the tasks. It approves the latest board revision committed before the label was added, checked live from the issue's events: the factory refuses, removes the label and says why when the branch's tip is newer than the label, when a plan run was in progress when the label was added, when the person who added it cannot push, or when a check fails: every commit on the branch is its own, the board still passes its checks against the default branch's policy, and the issue's title and body have not changed since the plan. Then it commits `approval.json` on top, removes `plan: ready`, and says who approved what. To change a plan, comment what should change, then add `plan: run` again; the new revision needs a new approval. To drop it, close the issue.

The plan, approval and answer runs of an issue share one queue, so they never overlap. While a run is active, the queue keeps one more: a newer label replaces the waiting run, and nothing is posted about the one replaced, so remove and add the label again if it still applies.

## Using it on a repository

1. Commit a skill at `.agents/skills/plan/SKILL.md`. [This repository's skill](../../.agents/skills/plan/SKILL.md) is an example.
2. Set `PLAN_REPO` in `apps/factory/cloudflare.config.ts`.
3. Add the [Factory relay workflow](../../.github/workflows/relay.yml), as for triage. Optionally, add an issue form like [this repository's](../../.github/ISSUE_TEMPLATE/direction.yml) for writing directions.
4. Create the `plan: run` label once. The relay forwards `issue_comment.edited` too, for ticks in the status comment. The first plan run creates `plan: ready` and `plan: approved`. An issue form must not apply a `plan:` label: GitHub applies a form's labels for any author, so anyone could opt an issue out of triage.
