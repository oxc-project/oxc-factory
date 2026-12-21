# triage

Triage reads a repository's issues. When an issue is opened or reopened:

1. It reads the issue again. It stops if the issue is closed or has the label `triage: skip`, `plan:` or `implement:`. Otherwise it adds the label `triage: in progress`.
2. It clones the repository with its history. It reads the skill, [`.agents/skills/triage/SKILL.md`](../../.agents/skills/triage/SKILL.md). If there is no skill, the run fails.
3. The agent investigates:
   - A **bug**: it tries to reproduce the bug in the sandbox and finds the root cause.
   - A **feature request**: it judges the request against the skill. It recommends to accept it, decline it or discuss it.
   - Anything else: it classifies the issue, or asks the reporter what it needs to know.
4. For a reproduced bug with a confident root cause, triage does not write a fix. It hands the bug to the [plan](plan.md) agent:
   - The issue's plan agent gets a `bug` trigger. The trigger carries the investigation: the summary, the reproduction, the root cause and the files the fix would change. Each part has a size cap.
   - The plan agent writes a one-task board for the fix. The task's area is every path under the build's forbidden-path checks (see [plan](plan.md)).
   - The [build](build.md) agent builds the task. The [review](review.md) agent reviews its pull request, as for any planned task.
   - The board always waits for a writer to add `plan: approved`, whoever filed the bug. The brief is the investigation, and people who cannot push may have steered it (the issue's comments, any page the agent read). For that reason, the hand-off itself does not approve a small bug's board when its author can push. That is deferred.
   - Either way, the issue ends with a `plan:` label, so triage leaves it alone afterwards.
   - The hand-off is the last write of the run, after its comment and labels. If a `plan:` or `implement:` label was added in the meantime, or the hand-off fails, the run rewrites its comment to say the bug was not handed over.
   - Triage writes no code. It never keeps the agent's changes in the sandbox, and it opens no branch or pull request.
5. For a feature request, triage assigns the issue to the code owners of the files the feature would change. It reads the owners from `CODEOWNERS` on the default branch, and assigns only owners who can push. The owners decide. The recommendation is only advice. If the issue already has an assignee, triage leaves it alone.
   - To have the factory build an accepted request, a writer adds a label. `plan: run` plans it. For a scoped request, `implement: run` builds it as it stands (see [plan](plan.md#implement-run)).
   - When triage recommends to accept a request, the comment ends with the label to add and a one-sentence reason. Use `implement: run` for one task's worth of change in one area. Use `plan: run` for several areas, open design questions or more than one pull request.
   - A direction issue filed without a label is triaged like any issue, and its suggestion is `plan: run`.
   - Only a writer can add the label. Triage never adds a `plan:` or `implement:` label, and its comment says so.
   - A request that triage declines or discusses, and any other issue, gets no suggestion.
6. It posts one comment with what it found, and sets one state label.
7. A run that fails sets `triage: failed` and posts one short comment. The comment names the run log, and says that a maintainer can comment `/triage` to try again. It never quotes the error: the run log has it, and an error's text can hold anything the agent read. The comment has a marker of its own, so it never replaces the run's report, and repeated failures keep one comment. An issue that the plan agent has taken meanwhile gets neither the state label nor the comment.

| State label                                            | Meaning                                                               |
| ------------------------------------------------------ | --------------------------------------------------------------------- |
| `triage: in progress`                                  | A run is working on the issue.                                        |
| `triage: confirmed`                                    | The bug is reproduced, and handed to the plan agent if it is certain. |
| `triage: not reproduced`                               | The agent followed the report, and the bug did not happen.            |
| `triage: needs info`                                   | The comment asks the reporter questions. Their reply reruns triage.   |
| `triage: accept`, `triage: decline`, `triage: discuss` | The recommendation for a feature request. Its code owner decides.     |
| `triage: done`                                         | Triaged, with nothing more to do, such as a question or a duplicate.  |
| `triage: failed`                                       | The run failed, and says so in a short comment.                       |
| `triage: skip`                                         | Set by a maintainer to keep the factory off the issue.                |

It also adds the skill's classification labels, such as `bug` or `enhancement`. It adds only labels the repository already has. It never adds a `triage:`, `plan:` or `implement:` label. The last two hand the issue to the [plan](plan.md) agent, and only a writer starts that.

Triage runs again in two cases: a `/triage` comment from someone who can push to the repository, and the author's reply while the issue has the label `triage: needs info`. It ignores other comments, bots (the factory too), pull requests, and issues with a `plan:` or `implement:` label. The [plan](plan.md) agent handles those issues.

A run can find such a label that was added while it worked. The label may be on the issue now, or added since the run loaded the issue. For a run that the opening started, it may have been added since the issue opened (the plan agent removes `plan: run` when it starts). In that case the run stops, writes no comment and no state label, and removes `triage: in progress`. The run checks when it loads the issue, after the investigation, and, for a bug it hands over, again just before the hand-off. A direction issue opened without labels has this race: triage starts before a writer adds `plan: run`.

Each issue's runs queue. One run goes at a time, and the newest request waits its turn. A `/triage` from someone who cannot push is dropped and not queued, so it never takes or replaces a queued run. The factory checks live who can push. If GitHub cannot answer, the delivery fails. It is not dropped. A queued run whose start fails stays queued and is tried again. At most two issues are triaged at once.

## Using it on a repository

1. Commit a skill at `.agents/skills/triage/SKILL.md`. [This repository's skill](../../.agents/skills/triage/SKILL.md) is an example.
2. Commit a [`CODEOWNERS`](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-code-owners) file, in `.github/`, the root or `docs/`, so that feature requests reach their owners. Triage assigns only users, not teams. [This repository's](../../.github/CODEOWNERS) is an example.
3. Set `TRIAGE_REPO` in `apps/factory/cloudflare.config.ts`.
4. Add the [Factory relay workflow](../../.github/workflows/relay.yml), so the repository's issue events reach the factory (step 4 of [Deploy](../../README.md#deploy)).
