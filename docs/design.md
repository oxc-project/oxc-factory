# Design

## Parts

| Part          | What it is                                                                                  |
| ------------- | ------------------------------------------------------------------------------------------- |
| `Repo`        | A Durable Object per repository. Holds all state and runs the loop each minute              |
| `Runner`      | A Durable Object per run: a Think agent with one container. It deletes itself after 30 days |
| `RunWorkflow` | The only Workflow. Runs any agent's stages, and survives restarts                           |
| `Egress`      | The sandbox's only way to the network                                                       |
| Website       | Hono pages in the same Worker                                                               |

## The loop

`Repo.tick()` reads what changed on GitHub, carries out commands, asks `nextStep()` what each item needs, and does it. Nothing depends on receiving an event. If a minute is lost, or a run dies, the next pass sees the same difference and closes it.

An item is an issue, a task of an issue, or a pull request someone else opened. Its state is one of `new`, `waiting`, `planning`, `tracking`, `ready`, `building`, `verifying`, `reviewing`, `merging`, `watching`, `done` and `needs-human`.

Three failed runs in a row, or two repairs that were not enough, hand an item to a person. They take it up again with `/retry`. An item whose change is already merged is exempt from the failed-run limit while the default branch is watched: failures before a merge say nothing about the default branch after it, so the factory still watches the branch and still reverts a bad merge.

## A run

`gate → prepare → think → check → act`. Only `think` is a model.

- **gate** can settle a run without a model, for example a merge without conflicts.
- **check** tests the report by doing. What it finds goes back to the model, twice at most.
- **act** writes to GitHub, at the level that applies at that moment.

In code, `prepare` comes first so that `gate` can look at the checkout.

## The agents

| Agent       | Does                                                       | Code checks                                                        |
| ----------- | ---------------------------------------------------------- | ------------------------------------------------------------------ |
| environment | Builds the snapshot runs start from. Has no model          | Setup succeeds                                                     |
| triage      | Reproduces, finds the cause, classifies                    | The goal it cites is a real line of `goals.md`; labels are allowed |
| plan        | Splits large work into at most 8 tasks                     | Dependencies point backwards                                       |
| verify      | Writes hidden acceptance checks, later judges failing ones | At least one check fails before the change                         |
| build       | Implements or repairs one task                             | The repository's check passes; the test fails without the change   |
| review      | Finds bugs and security problems                           | High risk gets a second, security-only pass                        |
| rebase      | Resolves conflicts with a merge commit                     | No markers, no unrelated change, the check passes                  |
| scout       | Finds work: daily problems, weekly rules                   | At most 5 issues, none while its earlier ones are open             |
| captain     | Answers maintainers and acts for them                      | Actions come from a fixed list without approve and merge           |

Verify and review never use the builder's model. The settings refuse the same model for both.

## Proof before a merge

`mergeDecision()` asks for all of this on the exact commit that merges:

1. CI passed.
2. The review found nothing critical and fewer than three warnings.
3. The hidden acceptance checks passed.
4. For a bug, a test failed without the change and passed with it. The factory ran it both ways.
5. No file is protected, nobody else pushed, and the level and the rule for this kind of change allow it.

A maintainer's `/merge` replaces 3 to 5, never 1 and 2.

After the merge, the item is watched. If the default branch fails and its previous commit did not, the factory opens a revert, merges it once CI passes, and drops to level 2. A cancelled check proves nothing either way. If the commit before has no result, it is unclear who broke it, and a person looks.

Only the default branch is ever merged into. Where its rules require checks, those decide what "CI passed" means, by name.

## Trust

Anyone can write an issue, so issue text is treated as an attack.

- The sandbox holds no credential. Changes leave it as file contents that the Worker reads and commits.
- `Egress` lets it read from GitHub, npm and crates.io. The only POST it passes is the one `git fetch` makes.
- Snapshots are built from the default branch only, so no issue or pull request can poison a later run.
- The builder gets the task triage wrote, never the issue.
- The captain reads what strangers wrote, so it acts only in the thread it was asked in, and cannot approve or merge.
- `/merge` holds for one commit: the one named, or the one the factory had seen before the comment. A later push voids it.
- What is pushed is the exact tree that was checked. A merge commit must match git's own merge outside the conflicts.
- Commands need write access, checked live. `.github/` can never be pushed to by an agent.
- The website checks the Access token itself, and settings also need an admin's email and a same-origin request.

What remains: triage reads hostile text and writes the task, including its kind, which picks the merge rule. The hidden checks, the review by another model, protected paths and the revert are what stand behind it.

## Brakes

A daily budget, a pause button, and a drop to level 2 after a revert or five failed runs in a row.
