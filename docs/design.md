# Design

How the factory works and why. [README.md](../README.md) says how to use it.

## Parts

| Part          | What it is                                                                                  | Code                               |
| ------------- | ------------------------------------------------------------------------------------------- | ---------------------------------- |
| `Repo`        | A Durable Object per repository. Holds all state and runs the loop each minute              | `src/core/repo.ts`                 |
| `Runner`      | A Durable Object per run: a Think agent with one container. It deletes itself after 30 days | `src/core/runner.ts`               |
| `RunWorkflow` | The only Workflow. Runs any agent's stages, and survives restarts                           | `src/core/workflow.ts`             |
| `Egress`      | The sandbox's only way to the network                                                       | `src/core/egress.ts`, `network.ts` |
| Website       | Hono pages in the same Worker                                                               | `src/web/`                         |

`Repo` keeps log entries and the list of runs for 90 days. A run's conversation goes with its `Runner`, after 30.

## The loop

`Repo.tick()` runs every minute, and again a second after a run ends. It reads what changed on GitHub, carries out commands, asks `nextStep()` what each item needs, and does it. Nothing depends on receiving an event. If a minute is lost, or a run dies, the next pass sees the same difference and closes it.

An item is an issue, a task of an issue, or a pull request the factory did not open.

| State         | The item                                                                                         |
| ------------- | ------------------------------------------------------------------------------------------------ |
| `new`         | Needs triage                                                                                     |
| `waiting`     | Needs an answer or `/approve`                                                                    |
| `planning`    | Is being split into tasks                                                                        |
| `tracking`    | Has tasks under way. The factory closes the issue once all are done                              |
| `ready`       | Is a task that waits for its dependencies, then for its acceptance checks                        |
| `building`    | Is being built or repaired                                                                       |
| `verifying`   | Waits for CI, then runs the acceptance checks                                                    |
| `reviewing`   | Needs a review of its latest commit                                                              |
| `merging`     | Passed everything the factory can check. It merges, or waits for a person if the rules say so    |
| `watching`    | Is merged. The default branch has 3 hours to pass or fail                                        |
| `done`        | Is finished, answered, a duplicate or closed                                                     |
| `needs-human` | Stopped. `/retry` takes it up again, and the factory notices if a person merges its pull request |

Triage does not close an issue it finds to be a question, a duplicate or invalid. It says so in its comment.

An item goes to a person when:

- 3 runs in a row failed. This does not apply while `watching`, since failures before a merge say nothing about the default branch after it.
- 2 repairs were not enough. CI, the acceptance checks and the review share these two.
- CI did not start within an hour.
- it is a task, and its pull request was closed without merging. A pull request the factory did not open is simply done.
- the builder says the task cannot be done as written.

An answer from the reporter or a maintainer on a `waiting` issue sends it through triage or planning again, 3 times at most.

## A run

`prepare → gate → think → check → act`. Only `think` is a model. Each stage is a Workflow step, and may happen twice.

- **prepare** starts the container from the snapshot and checks out the commit.
- **gate** can settle a run without a model, for example a merge without conflicts.
- **think** is one model turn that ends in a report with a fixed schema. A report that breaks the schema is asked for again, twice at most, in the same conversation.
- **check** tests the report by doing. What it finds goes back to the model, twice at most.
- **act** writes to GitHub, at the level that applies at that moment.

## The agents

| Agent       | Does                                                                                          | Code checks                                                                                                                   |
| ----------- | --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| environment | Builds the snapshot runs start from. Has no model                                             | Setup succeeds                                                                                                                |
| triage      | Reproduces, finds the cause, classifies                                                       | The goal it cites is a real line of `goals.md`; labels are allowed                                                            |
| plan        | Splits large work into at most 8 tasks, or asks                                               | Dependencies point backwards                                                                                                  |
| verify      | Writes hidden acceptance checks, later judges failing ones                                    | At least one fails before the change, except for a chore, which gets at most 2. A corrected one still tells old code from new |
| build       | Implements or repairs one task                                                                | The repository's check passes; for a bug, the test fails without the change                                                   |
| review      | Finds bugs and security problems                                                              | High risk gets a second, security-only pass                                                                                   |
| rebase      | Resolves conflicts with a merge commit                                                        | No markers, no unrelated change, the check passes                                                                             |
| scout       | Finds work. Daily: CI, dependencies, drift. Weekly: a rule for findings that keep coming back | At most 5 issues, and no run while an issue the factory opened is unfinished                                                  |
| captain     | Answers maintainers and acts for them                                                         | Actions come from a fixed list without approve and merge                                                                      |

The snapshot is rebuilt when the setup or a file in `cacheKeyFiles` changes, and after 7 days.

A change is **high risk** if it touches a manifest, a lockfile, a build script, a config file or a path in `sensitive`, or if it is over 20 files or 500 lines. In a review, a protected path is high risk too.

## Models

The models run on Workers AI, in the account that `AI_GATEWAY_ACCOUNT_ID` names, which need not be the Worker's. `src/core/model.ts` lists them with their prices, from which the factory computes what a run cost.

One model builds and resolves conflicts, and another does everything else. The settings refuse the same model for both, so that the reviewer does not share the builder's blind spots. There is one exception: when a call fails before any output, the other model answers it.

## Proof before a merge

`mergeDecision()` asks for all of this on the exact commit that merges:

1. CI passed.
2. The review found nothing critical and fewer than three warnings.
3. The acceptance checks passed.
4. For a bug, a test failed without the change and passed with it. The factory ran it both ways.
5. No file is protected, nobody else pushed, and the level and the rule for this kind of change allow it.

The rule "inside the low-risk paths" also refuses a high-risk change, wherever its files are.

A maintainer's `/merge` replaces 3 to 5, never 1 and 2. It needs level 2.

A merge goes through the merge queue if the branch has one. Only the default branch is ever merged into. Where its rules require checks, those decide what "CI passed" means, by name. Elsewhere every check counts.

### After the merge

The item is watched. If the default branch fails and its previous commit did not, the factory opens a revert, merges it once CI passes, and drops to level 2. A cancelled check proves nothing either way. If the commit before has no result, it is unclear who broke it, and a person looks.

## Trust

Anyone can write an issue, so issue text is treated as an attack.

- The sandbox holds no credential. Changes leave it as file contents that the Worker reads and commits.
- `Egress` lets it read from the hosts listed in `src/core/network.ts`: GitHub, npm, crates.io, and where tools are installed from. The only POST it passes is the one `git fetch` makes.
- Snapshots are built from the default branch only, so no issue or pull request can poison a later run.
- The builder gets the task and the cause that triage or plan wrote, never the issue.
- The captain reads what strangers wrote, so it acts only in the thread it was asked in, and cannot approve or merge. An issue it opens is triaged like any other.
- `/merge` holds for one commit: the one named, or the one the factory had seen before the comment. A later push by someone else voids it.
- What is pushed is the exact tree that was checked. A merge commit must match git's own merge outside the conflicts.
- Commands need write access, checked live.
- No agent can push a change to `.github/`. A pushed workflow runs before anyone reviews it, and could read secrets.
- Everything a model writes is cleaned before it is posted: it cannot mention people, close issues or forge the factory's markers.
- The website checks the Access token itself, and saving settings also needs an admin's email and a same-origin request.

What remains: triage reads hostile text and writes the task, including its kind, which picks the merge rule. The acceptance checks, the review, protected paths and the revert are what stand behind it.

## Brakes

- **Daily budget.** No run starts once it is spent, except the snapshot, which uses no model. Runs that are under way finish, so a day can cost a little more.
- **Pause.** Nothing starts or is written, and what waits in the merge queue is taken out.
- **Drop to level 2**, when a factory merge broke the default branch or five runs in a row failed.
