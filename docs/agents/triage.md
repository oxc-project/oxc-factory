# triage

Triages a repository's issues. When an issue is opened or reopened:

1. It re-reads the issue. It stops if the issue is closed or labeled `triage: skip`, `plan:` or `implement:`, and otherwise labels it `triage: in progress`.
2. It clones the repository with its history, and reads the skill, [`.agents/skills/triage/SKILL.md`](../../.agents/skills/triage/SKILL.md). Without one, the run fails.
3. The agent investigates:
   - a **bug**: it tries to reproduce it in the sandbox and finds the root cause;
   - a **feature request**: it judges the request against the skill, and recommends accepting, declining or discussing it;
   - anything else: it classifies the issue, or asks the reporter what it needs to know.
4. For a reproduced bug with a confident root cause, it hands the bug to the [plan](plan.md) agent instead of fixing it: the issue's plan agent gets a `bug` trigger with the investigation (summary, reproduction, root cause and the files the fix would change, each capped) and writes a one-task board for the fix, whose area is every path under the build's forbidden-path checks (see [plan](plan.md)). The [build](build.md) agent builds it and the [review](review.md) agent reviews its pull request, as for any planned task. Whether the build starts on its own is triage's call, made from live data: a small bug (the agent says its fix is one task's worth in one area, names its files, and they lie in one area) whose author can push, and whose every comment the investigation read is the factory's own or by someone who can push, is approved by the hand-off itself, and its build starts at once; every other bug's board waits for a writer to add `plan: approved`, since the board's brief is the investigation and someone who cannot push may have steered it. Either way the issue ends with a `plan:` label, so triage leaves it alone afterwards. The hand-off is the run's last write, after its comment and labels. If a writer added a `plan:` or `implement:` label meanwhile, or the hand-off fails, the run rewrites its comment to say the bug was not handed over. Triage writes no code: the agent's changes in the sandbox are never kept, and it opens no branch or pull request.
5. For a feature request, it assigns the issue to the code owners of the files the feature would change, from `CODEOWNERS` on the default branch, if they can push. The owners decide; the recommendation is only advice. It leaves an issue that already has an assignee alone. To have the factory build an accepted request, a writer adds `plan: run` to plan it, or, for a scoped one, `implement: run` to build it as it stands (see [plan](plan.md#implement-run)). When it recommends accepting a request, the comment ends with which of the two labels to add and a one-sentence reason: `implement: run` for one task's worth of change in one area, `plan: run` for several areas, open design questions or more than one pull request. A direction issue filed without a label is triaged like any issue, and its suggestion is `plan: run`. Only a writer can add the label: triage never adds a `plan:` or `implement:` label, and its comment says so. A request it declines or discusses, and any other issue, gets no suggestion.
6. It posts one comment with what it found, and sets one state label.

| State label                                            | Meaning                                                               |
| ------------------------------------------------------ | --------------------------------------------------------------------- |
| `triage: in progress`                                  | A run is working on the issue.                                        |
| `triage: confirmed`                                    | The bug is reproduced, and handed to the plan agent if it is certain. |
| `triage: not reproduced`                               | The agent followed the report, and the bug did not happen.            |
| `triage: needs info`                                   | The comment asks the reporter questions. Their reply reruns triage.   |
| `triage: accept`, `triage: decline`, `triage: discuss` | The recommendation for a feature request. Its code owner decides.     |
| `triage: done`                                         | Triaged, with nothing more to do, such as a question or a duplicate.  |
| `triage: failed`                                       | The run failed.                                                       |
| `triage: skip`                                         | Set by a maintainer to keep the factory off the issue.                |

It also adds the skill's classification labels, such as `bug` or `enhancement`, but only labels the repository already has, and never a `triage:`, `plan:` or `implement:` label: the last two hand the issue to the [plan](plan.md) agent, which only a writer starts.

Triage runs again on a `/triage` comment from someone who can push to the repository, and on the author's reply while the issue is labeled `triage: needs info`. It ignores other comments, bots (the factory included), pull requests, and issues with a `plan:` or `implement:` label, which the [plan](plan.md) agent handles. A run that finds such a label added while it worked (on the issue now, or added since the run loaded it, or since the issue opened for a run the opening started, as the plan agent removes `plan: run` when it starts) stops without a comment or a state label, and removes `triage: in progress`. It checks when it loads the issue, after the investigation, and, for a bug it hands over, again just before the hand-off. A direction issue opened without labels races this way: triage starts before a writer adds `plan: run`. Each issue's runs queue, so one runs at a time and the newest request waits its turn, though a `/triage` from someone who cannot push is dropped rather than queued, so it never takes or displaces a queued run. Who can push is checked live, and if GitHub cannot answer, the delivery fails instead of being dropped. A queued run whose start fails stays queued and is tried again. At most two issues are triaged at once.

## Using it on a repository

1. Commit a skill at `.agents/skills/triage/SKILL.md`. [This repository's skill](../../.agents/skills/triage/SKILL.md) is an example.
2. Commit a [`CODEOWNERS`](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-code-owners) file, in `.github/`, the root or `docs/`, so that feature requests reach their owners. Only users are assigned, not teams. [This repository's](../../.github/CODEOWNERS) is an example.
3. Set `TRIAGE_REPO` in `apps/factory/cloudflare.config.ts`.
4. Add the [Factory relay workflow](../../.github/workflows/relay.yml), so the repository's issue events reach the factory (step 4 of [Deploy](../../README.md#deploy)).
