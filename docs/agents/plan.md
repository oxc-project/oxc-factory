# plan

Turns a direction issue, a larger goal written as an issue, into a plan: a task board a maintainer approves. It is the first step of self-development ([spec](../design/self-development-m1.md)): nothing is built from the plan yet.

When someone who can push comments exactly `/plan` on an open issue:

1. It re-reads the comment, which must be unedited, and checks live that its author can push. It labels the issue `direction` (triage leaves such issues alone), and reads the issue and the comments of people who can push.
2. It clones the default branch, and reads the repository's [policy](policy.md) and the skill, [`.agents/skills/plan/SKILL.md`](../../.agents/skills/plan/SKILL.md), from the default branch through the GitHub API. An invalid policy, or no skill, ends the run.
3. The agent reads the code and returns a plan: a summary, up to 12 tasks, each with a file area, a brief, done conditions and a size, and up to 5 questions with options.
4. The factory checks the plan: the ids, the dependencies (no cycle), the file patterns, and that two tasks that may run at once have areas that cannot overlap. A plan that fails gets one more try with the errors; a second failure is reported on the issue and publishes nothing. The factory, not the agent, sets who builds each task (a person when its area may touch `.github/`, `.agents/`, `.vite-hooks/` or the policy's `triage_forbidden`) and who merges it (a person, for now).
5. It commits `board.json` to `factory/plan-<number>`, a branch whose history holds only board revisions, and updates one status comment on the issue with the plan and the exact line to approve it.

To approve, someone who can push comments `/approve <full commit SHA>` from the status comment. The factory checks that the SHA is the branch's tip, that every commit on the branch is its own, that the board still passes its checks against the default branch's policy, and that the issue's title and body have not changed since the plan. Then it commits `approval.json` on top, and says who approved what. To change a plan, comment what should change, then `/plan` again; the new revision needs a new approval. To drop it, close the issue.

The `/plan` and `/approve` runs of an issue share one queue, so they never overlap. While a run is active, the queue keeps one more: a newer `/plan` or `/approve` replaces the waiting one, and nothing is posted about the one replaced, so comment again if it still applies. `POST /plan` with `{"issue": <number>}` starts a plan run by hand.

## Using it on a repository

1. Commit a skill at `.agents/skills/plan/SKILL.md`. [This repository's skill](../../.agents/skills/plan/SKILL.md) is an example.
2. Set `PLAN_REPO` in `apps/factory/cloudflare.config.ts`.
3. Add the [Factory relay workflow](../../.github/workflows/relay.yml), as for triage. Optionally, add an issue form like [this repository's](../../.github/ISSUE_TEMPLATE/direction.yml) for writing directions.
