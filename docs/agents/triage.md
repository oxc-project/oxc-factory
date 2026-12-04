# triage

Triages a repository's issues. When an issue is opened or reopened:

1. It re-reads the issue. It stops if the issue is closed or labeled `triage: skip`, and otherwise labels it `triage: in progress`.
2. It clones the repository with its history, and reads the skill, [`.agents/skills/triage/SKILL.md`](../../.agents/skills/triage/SKILL.md). Without one, the run fails.
3. The agent investigates:
   - a **bug**: it tries to reproduce it in the sandbox and finds the root cause;
   - a **feature request**: it judges the request against the skill, and recommends accepting, declining or discussing it;
   - anything else: it classifies the issue, or asks the reporter what it needs to know.
4. For a reproduced bug with a confident root cause, the agent fixes it, with a regression test, in a clean workspace reset to the commit it cloned. The factory runs `vp run ready` and discards a fix that fails, that touches `.github/`, `.agents/`, `.vite-hooks/` or a path the repository's [policy](policy.md) forbids, or that the agent built on another commit. When `main` already has the same change, it also closes an earlier run's pull request for the issue, unless someone else committed to its branch or opened a pull request from it. Otherwise it commits the fix on top of the commit it cloned, as bump-deps does, points `factory/triage-<number>` at it, opens or updates a pull request that says `Fixes #<number>`, and hands it to the [review](review.md) agent. If that branch holds a commit the factory did not write, or someone else's open pull request, it leaves the branch alone and says so on the issue.
5. For a feature request, it assigns the issue to the code owners of the files the feature would change, from `CODEOWNERS` on the default branch, if they can push. The owners decide; the recommendation is only advice. It leaves an issue that already has an assignee alone.
6. When an assignee approves a feature request by labeling it `triage: implement`, a new run implements it. The factory checks, live, that the label is still there and that whoever last added it is assigned to the issue and can push. The agent builds the feature in a clean workspace, with tests, following the issue, the earlier triage and what the approver wrote on the issue (its body if they opened it, and their comments), which wins where they disagree. Write the design in a comment before adding the label. The factory runs `vp run ready`, discards a change that fails or touches `.github/`, `.agents/` or `.vite-hooks/` (the agent lists what a maintainer must add there), and opens a pull request from `factory/feature-<number>` that says `Closes #<number>`. It asks the approver to review it and hands it to the [review](review.md) agent, which reviews it but never merges it: the code owner does. The run removes `triage: implement` when it ends, so adding it again retries.
7. It posts one comment with what it found, and sets one state label.

| State label                                            | Meaning                                                                                                         |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| `triage: in progress`                                  | A run is working on the issue.                                                                                  |
| `triage: fix proposed`                                 | The bug is reproduced, and a fix pull request is open.                                                          |
| `triage: feature proposed`                             | The feature was approved, and a pull request implementing it is open.                                           |
| `triage: confirmed`                                    | The bug is reproduced, without a fix.                                                                           |
| `triage: not reproduced`                               | The agent followed the report, and the bug did not happen.                                                      |
| `triage: needs info`                                   | The comment asks the reporter questions. Their reply reruns triage.                                             |
| `triage: accept`, `triage: decline`, `triage: discuss` | The recommendation for a feature request. Its code owner decides.                                               |
| `triage: done`                                         | Triaged, with nothing more to do, such as a question or a duplicate.                                            |
| `triage: failed`                                       | The run failed.                                                                                                 |
| `triage: implement`                                    | Set by an assignee who can push, to approve a feature request. The factory implements it and removes the label. |
| `triage: skip`                                         | Set by a maintainer to keep the factory off the issue.                                                          |

It also adds the skill's classification labels, such as `bug` or `enhancement`, but only labels the repository already has.

Triage runs again on a `/triage` comment from someone who can push to the repository, on an assignee's `triage: implement`, and on the author's reply while the issue is labeled `triage: needs info`. It ignores other comments, bots (the factory included) and pull requests. Each issue's runs queue, so one runs at a time and the newest request waits its turn, though a `/triage` from someone who cannot push is dropped rather than queued, so it never takes or displaces a queued run. Who can push is checked live, and if GitHub cannot answer, the delivery fails instead of being dropped. A queued run whose start fails stays queued and is tried again. At most two issues are triaged at once.

## Using it on a repository

1. Commit a skill at `.agents/skills/triage/SKILL.md`. [This repository's skill](../../.agents/skills/triage/SKILL.md) is an example.
2. Commit a [`CODEOWNERS`](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-code-owners) file, in `.github/`, the root or `docs/`, so that feature requests reach their owners. Only users are assigned, not teams. [This repository's](../../.github/CODEOWNERS) is an example.
3. Set `TRIAGE_REPO` in `apps/factory/cloudflare.config.ts`.
4. Add the [Factory relay workflow](../../.github/workflows/relay.yml), so the repository's issue events reach the factory (step 4 of [Deploy](../../README.md#deploy)).
