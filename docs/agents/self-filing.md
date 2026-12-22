# Self-filing and the sweep

The factory files issues for itself. Each one is a self-filed issue: it carries the label `factory: self-filed`, and a person decides what to do with it. A self-filed issue starts no run.

The hourly sweep is the run that finds what only a clock finds: a red default branch, a broken environment, a stuck run, an idle pull request, a command nobody answered. It files those, and it keeps the red-main record that holds new builds while the default branch is red.

`agents.self_filing` covers only the kinds that open in the repository itself: `main:red`, `env:broken` and `idle`. It is off by default, and with it off the factory files none of those three. The factory's own failures — `build`, `plan`, `review`, `stuck` and `command` — always file in the factory's own repository, whatever the switch says. See [Turning it on](#turning-it-on).

## Self-filed issues

- **One issue per problem.** A report's key names the problem: the kind and its source, and the issue, task, pull request, revision, run or comment it is about (`reportKey()` in `src/filing/report.ts`). The factory keeps the key → issue map, so a retried step, a re-delivered cron or a second sweep adds nothing.
- **One issue per cause.** Runs that fail the same way share one issue, so one outage files one issue and not one per run it killed. See [One issue per cause](#one-issue-per-cause).
- **The label.** The factory creates `factory: self-filed` itself (`SELF_FILED` in `src/filing/labels.ts`). The body holds a marker of the report's key, and the factory looks for its own open issues by that marker before it creates one. So an issue it made and then lost the record of is found, not filed twice.
- **It starts no run.** The App wrote the issue, so every route ignores the delivery, and triage's [fast path](triage.md#the-bug-fast-path) never builds one: an issue the App wrote, or one carrying a `factory:` label, is never approved by triage (`fastPathAllowed()`). A person decides what happens to it.
- **No chains.** A report about an issue that already carries `factory:` and that the App wrote is a comment on that issue, never a second issue (`chainIssue()`). That holds for a build, a plan, a stuck run and an unanswered command. In the factory's own repository the chain comment stays, whatever the switch says. In another repository with `agents.self_filing` off, a report about an issue the factory opened there — the weekly upgrade's, say — files in the factory's own repository instead of a comment on that issue, even when an earlier failure was commented there: with the switch off a report writes nothing in that repository, so it opens an issue at home or joins its cause's open one. Its text names the other repository's issue `owner/repo#12` in code.
- **A repeat reopens once.** A key whose issue closed as completed within a day is reopened with a short comment. Closed as not planned, or closed longer ago, the issue is gone, and the next report of that key files a new one (or joins its cause's open issue). A comment or a reopen happens at most once a day per issue.
- **Where it files.** A problem with a repository (a red default branch, a broken environment, an idle App pull request) files in that repository, where its writers see it, when the repository sets `agents.self_filing`. A problem with one of the factory's own runs (a build or plan failure, a review that posted nothing, a stuck run, an unanswered command) always files in the factory's own repository, whatever the switch says (`filingRepo()` in `src/filing/report.ts`). A report filed away from the repository it is about names its issues `owner/repo#12` in code, so no bare `#12` links to the wrong issue.
- **What it holds.** Only the factory's own facts: a kind, numbers and ids, and a structured failure. Never text copied from an issue, a pull request, a log or a command's output.

## The kinds it files

| Report                                               | When                                                                                                                           | Files in          |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ----------------- |
| `build:sandbox-lost` `build:error` `build:no-report` | A build the scheduler gave up on: the sandbox was lost, a step errored, or the turn returned no report.                        | The factory's own |
| `plan:planner`                                       | A plan run failed in the planner's own steps.                                                                                  | The factory's own |
| `review:post-incomplete`                             | A review posted no verdict: its sandbox went on every retry, or every report's assessment said nothing. The issue names which. | The factory's own |
| `main:red`                                           | The default branch's own required checks read red. Starts the [hold](#the-hold).                                               | The repository    |
| `env:broken`                                         | Two environment builds in a row failed with the same inputs.                                                                   | The repository    |
| `stuck:stuck`                                        | A build run sits in one stage past that stage's own time limit, so nothing will finish it.                                     | The factory's own |
| `idle:idle`                                          | One of the App's pull requests sat a day with no push, review or comment by a person, and waits on no person.                  | The repository    |
| `command:unanswered`                                 | A command a queue took has had no answer from the factory, past the run's own timeouts.                                        | The factory's own |

`agents.self_filing` decides only the three kinds that file in the repository itself: `main:red`, `env:broken` and `idle`. The kinds that file in the factory's own repository do so whatever the switch says.

## One issue per cause

A run's report (`build`, `plan`, `review`, `stuck` and `command`; `GROUPED_KINDS` in `src/filing/group.ts`) whose key has no issue yet joins the open issue of its cause instead of opening one. `main:red` and `env:broken` already file one issue per repository, and an idle pull request is its own problem, so those three never group.

- **The same cause** is the kind and the failure's own facts that say why (`reportCause()`), in one repository: never the run, the issue, the task or the revision.
  - A build: `sandbox-lost`; `no-report`, and whether it ran out of time; `error`, by the step it failed in (numbered steps such as `implement-turn-2` and `implement-turn-3` are one step, `stepCategory()`), whether it timed out, and what the turn recorded (a model's HTTP error by its status). Two `build:error` failures in different steps are two causes.
  - A plan run: the planner's step, whether it timed out, and its detail (GitHub's status, an exit code, or the turn's cause).
  - A review that posted nothing: why (`sandbox` or `assessment`).
  - A stuck run: its agent and the stage it sits in.
  - An unanswered command: the queue that took it (`review`, `captain` or `rebase`).
- **A join edits the issue, never comments.** The step writes the issue's title and run list again from the filing object's record (`groupBody()` in `src/filing/text.ts`). The once-a-day comment stays for a repeat of one key: each member's key maps to the issue, so a repeat of a member is that key's repeat, as before.
- **The run list.** Every run the issue covers, with its link to the website, from the factory's own facts only: the issue, task, revision or pull request, the run id, and when it joined. The body lists the first 30 runs (`MAX_GROUP_ROWS`) and counts the rest, and stays under 60,000 characters (`MAX_GROUP_BODY_CHARS`; GitHub's limit is 65,536). The title is the first report's own while it is alone, and names the kind once a second run joins (`Factory: several builds failed (error)`).
- **A group ends** when no run joined it for 6 hours (`GROUP_WINDOW_MS`), or when its issue is closed or gone. The next report of that cause opens a new issue, so a new outage is a new issue.
- **Two reports at once.** The filing object is one Durable Object per repository and decides one ask at a time. The first report of a cause starts its group and holds the group's lease while its step creates the issue; a second report of that cause asked meanwhile joins the group and writes nothing. Once the issue is reported back, the waiting members map to it, and the opener edits the run list again to list them. Only the lease holder (five minutes, `GROUP_LEASE_MS`) edits the run list, and it edits again while runs joined after the body it wrote, so the last edit lists every run. A step that dies holding the lease leaves the list behind until the next run of that cause joins.
- **Closing a stuck run's issue.** The sweep closes the issue of stuck runs only once every run it lists has ended (`stuckCloseVerdicts()` in `src/sweep/stuck.ts`).

The weekly dependency upgrade's issue is the factory's own too, and carries `factory: self-filed`. It is not a problem report, so it never goes through the filing decision ([bump-deps](bump-deps.md)).

## Repeats, and no daily cap

- The repository sets `agents.self_filing: true` to ask for the three kinds that open in it: `main:red`, `env:broken` and `idle`. It is off by default, and the factory's own kinds file whatever it says.
- There is no daily cap on new issues. The key bounds them instead: one key opens one issue, and a repeat of that key comments on it or reopens it. A run's report also joins its cause's open issue rather than opening one ([One issue per cause](#one-issue-per-cause)).
- A comment or a reopen happens at most once a day per issue. A later repeat that day writes nothing (`notedToday()` in `src/filing/budget.ts`). The day turns over at midnight UTC.
- An older `.agents/environment.json` that still sets `self_filing_max_per_day`, the day's cap this page once described, stays valid: the key is ignored, and the run's `environment-unread-keys` warning names it.

## The sweep

The Worker's second cron, `0 * * * *`, starts one sweep every hour, all day, in UTC. A Worker cron has no working hours, so the sweep does not keep to them either.

- One run per tick, and one at a time. The run id names the tick (`sweep-<YYYYMMDDTHHMM>`; `sweepRunId()` in `src/sweep/cron.ts`), so a re-delivered tick joins the run it started, and two sweeps never count one green read twice.
- It reads the repositories the factory serves with the plan agent on, listed from the App's installation on the factory's owner (`listServedRepositories()`). It reads each one's own `.agents/environment.json`, so a repository with `agents.self_filing` off files none of the three kinds that open there, while its red-main record, the stuck runs and the commands are kept whatever the switch says. A repository with the plan agent off is not swept, so a stuck run or an unanswered command there is not reported.
- Its steps, for each repository: `sweep-main` reads the default branch's current head and what its required checks say, then records the read, whatever the switch says; `sweep-main-red` files a red read; `sweep-env` files a broken environment; `sweep-stuck` files a stuck run, `sweep-stuck-close` closes its issue once every run the issue lists has ended; `sweep-commands` files a command with no answer, and drops the record of one whose run ended; `sweep-idle` files an idle pull request; `sweep-close-main` closes the `main:red` issue the release no longer needs; `sweep-release` wakes every board in the registry.
- The three steps that file in the repository itself — `sweep-main-red`, `sweep-env` and `sweep-idle` — run only when the repository sets `agents.self_filing`. The read, its record, the release, the stuck runs and the commands are the factory's own, so the sweep keeps them whatever the switch says.
- A filing step that fails is logged and fails nothing. The sweep goes on with its other finds.
- Every GitHub read and write is a step's, through `connectApp()`. The run itself holds no credential.

The sweep also closes the issues it filed once the problem is gone: the `main:red` issue when the hold releases, and a stuck run's issue when every run it lists has ended.

## The hold

A red default branch makes every build fail the same way. So while it is red, the factory holds new builds and fix rounds, and spends neither a retry nor a round on them.

- **What waits.** Nothing new starts on a board: no build and no fix round (`BoardFacts.hold` in `src/plan/schedule.ts`). A run the scheduler started but cannot find is still triggered again, running runs finish, and their sandbox time still counts. A writer's granted `/fix` waits in the task's status for the release.
- **No retry, no round.** A build that failed because the base was red goes back to `waiting` and spends no retry. A fix round that failed the same way gives its round back and goes back to `in-review`.
- **What starts it.** A red read of the default branch's current head, by either reader: the sweep, or a run's advance judging a failed gate by the base's CI (`recordMainRead()` in `src/filing/main.ts`).
- **What ends it.** Two sweeps in a row that read the head green (`RELEASE_GREEN_SWEEPS`). Only the sweep's green reads count: a green read by an advance never releases it. A pending or unknown read of the head starts the count over and leaves the hold as it is. A read of a commit that is not the head, or one that could not read the branch at all, leaves the record as it was, count included.
- **The release.** It sends an advance to every board in the filing object's registry, since no CI or push event reaches the factory for the default branch. A board whose queue is busy keeps to its own next advance. A board approved before the registry existed is registered by its next advance. The release also closes the `main:red` issue.
- **Whatever the switch says.** `agents.self_filing` decides only whether a `main:red` issue opens in the repository. The record, the hold and its release are the factory's own: with the switch off a red main still holds new builds, and two green sweeps in a row still release it and wake the boards. The release still closes a `main:red` issue that was opened while the switch was on.
- **A red read while the hold is off** starts it again.

## The fixed limits

The limits below are the factory's own. A repository cannot change them.

- **An idle pull request: 24 hours.** One of the App's pull requests with no push, review or comment by a person for a day (`IDLE_MS` in `src/sweep/idle.ts`), counted from when the App opened it if no person has touched it. Only a planned task's pull request in review is judged: its review never answered. A task whose pull request is `ready` waits for a person's merge, and a bump-deps pull request that touches a path a person merges waits for a person too, so both are idle by design and never filed.
- **A command with no answer: 2 hours past its run's own timeouts.** A `/fix`, `/review`, `/merge` or `@oxc-captain` request that a queue took, whose run has not ended, is filed once its run's own limits and two hours more have passed (`COMMAND_GRACE_MS` in `src/filing/command.ts`). The margin covers a run whose own limit under-counts its turns. A command whose run ended is the queue's to clear, and the sweep files nothing for it.
- **A stuck run: past its stage's own step timeout.** The stage's real time limit, plus the back-off a prompt turn may wait on a transient model error (`stageLimits()` in `src/sweep/stuck.ts`). A run that waits for a slot has not started a stage, and a run that ended is not stuck.

## Turning it on

1. **Ask for it in the repository.** Set `agents.self_filing: true` in `.agents/environment.json` ([Repository environments](environments.md)). It covers only `main:red`, `env:broken` and `idle`, the kinds that open in the repository itself. The hold needs no switch: the sweep keeps it and releases it whatever the repository says.
2. **Watch it.** The issues are the App's, labelled `factory: self-filed`. Each sweep is a run of the `sweep` Workflow, which the website and `vpx cf workflows instances get <id> --workflow-name sweep` show.
