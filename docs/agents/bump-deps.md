# bump-deps: the weekly dependency upgrade

Once a week the factory upgrades this repository's dependencies and toolchain pins. It does it as a [plan board](plan.md) task, built by the [build](build.md) agent and merged by [review](review.md). There is no bump-deps agent, Workflow or sandbox (#208): the cron files the week's issue, the plan agent writes and approves its one-task board, and the build agent follows this repository's [bump-deps skill](../../.agents/skills/bump-deps/SKILL.md).

## The week's run

The Monday cron (`0 2 * * 1`) and `POST /run` start the upgrade in each repository the factory serves with `agents["bump-deps"]` on. The Worker entry only creates the list run of the `weekly` Workflow (`WeeklyWorkflow`, `src/filing/weekly-workflow.ts`). Its `list-repositories` step lists the App's installation on the factory's owner and reads each repository's `.agents/environment.json` (`listServedRepositories()`), and a `start:<repo>` step starts one `weekly` run in each repository it keeps. That run does every GitHub call in its steps:

1. `read-config` reads `.agents/environment.json` at the default branch's head again. A repository whose `agents["bump-deps"]` is now `false`, or whose file is now missing or invalid, ends the run there (`bump-deps-off`).
2. `file-issue` files the week's issue, or finds it. It looks first in the filing record, by the week's key, and then among the App's open `factory: self-filed` issues, by the key's marker. Only when neither finds it does it create the label and the issue (`fileWeeklyUpgrade()`). So a retried step adds nothing, and the issue spends nothing of the day's filing budget: it is not a problem report.
3. `start-plan` enqueues a `bump` trigger on the issue's plan agent, with the week and the delivery id.

The run's id names the repository and the delivery (`weekly-<owner>-<repo>-<date>` for the cron, `weekly-<owner>-<repo>-manual-<ms>` for `POST /run`), so a re-delivered cron joins the run it started. The plan run's id is built from the issue and the delivery id, so a retried step finds the run it started.

## The board, and the hand-off's approval

The `bump` trigger is the factory's own hand-off, like a bug's: its event is its authority, so no writer steps in. The plan run needs no sandbox and no planner turn. It loads the issue live, and refuses an issue that is not open or holds another board. Otherwise it writes the board `bumpBoard()` makes on the default branch's head:

- one task, `t01`, titled `Upgrade dependencies: week of <date>`;
- its brief is the week's issue and the bump-deps skill, which is the task's whole method;
- its area is every path, since no planner narrowed it, and its done conditions are the upgrade, the re-pinned actions and `vp run ready`.

It always approves that board as the hand-off's own. It adds `plan: approved`, records the label's event as the approval in `approval.json` naming `BUMP_HAND_OFF` (`the factory's weekly upgrade hand-off`) rather than a person, posts the status comment, and its reconcile starts the build.

When the week's board is already there (a re-delivered cron under another delivery id, or a second `POST /run`), the run joins it: it approves a board a run left behind before its approval, leaves an approved one as it is, and either way the reconcile advances the board. The board shows on the website's board page like any other, with the hand-off as its approver.

A person still holds the stops every board has. `plan: stop` pauses the build, and `plan: approved` resumes it. The issue ends with a `plan:` label, so triage stays off it.

## The build's bump mode

The build agent builds the task like any task of the board, with one difference: its checks are the upgrade's own rules, not a planned task's. The prompt pastes the bump-deps skill beside the build skill, read through the GitHub API at the commit the build clones. The factory ships no default for it, so a repository whose dependencies it upgrades commits one, and a task without it fails. The implement turn gets the largest step budget (three hours, the budget the old upgrade turn had), and the report's `upgraded`, `skipped` and `codeChanges` fields become the pull request's upgrade report.

The factory checks the change itself before it commits anything (`src/build/bump.ts`), and refuses the whole change if a path breaks a rule:

- the floor (`bumpDepsForbidden(policy)`): nothing under `.agents/` or `.vite-hooks/`, no `.npmrc`, no `.pnpmfile.*`, no patch file, no `package.yaml`, `package.yml` or `package.json5` project manifest, and no file that the root manifests' `patchedDependencies` names;
- in `package.json`, `pnpm-workspace.yaml` and `pnpm-lock.yaml`, only registry versions (`checkManifestChange`), never a `link:`, `file:`, `workspace:`, git or URL specifier, a new workspace package, or a change to `scripts` or any other setting;
- under `.github/`, only an existing action re-pinned: the same `uses:`, a new 40-character commit, and the tag in its comment, which must name a tag of that action's repository that points at that commit (`resolveTagCommit()`).

The change goes to one pull request, `factory/build-<issue>-t01`, which the review agent reviews. A fix round works as on any board: a review's blocking findings, a conflict with the default branch, or a writer's `/fix` comment on the pull request. A round keeps the upgrade report current.

## The review's bump section

Review reads the pull request as it reads a planned task's: it reads the task from the board, and the upgrade report is the pull request's body. It also gets the factory's bump section (`BUMP_SECTION` in `src/review/prompt.ts`), which asks it to check that:

- every version the diff moves is named in the report;
- a raised `engines.node` names the dependency that needs it;
- each major upgrade cites a link to its own release notes for the new version;
- the lockfile follows from the upgrades the report names;
- each source fix is the smallest change its upgrade needs, and weakens no check.

What a release contains is not the review's to vet: pnpm's release age and the `allowBuilds` list in `pnpm-workspace.yaml` carry that. A blocking finding starts a fix round, as on any board.

## What merges without a person

The factory merges the pull request when the review approves it, the required checks pass, and every changed file passes the check for its kind (`bumpRefusal()` in `src/review/bump.ts`). There are five kinds, from the path alone:

- a `package.json`: only `dependencies`, `devDependencies`, `optionalDependencies`, `peerDependencies`, `engines`, `packageManager` and the versions in `devEngines` move, each to a registry version, and `pnpm.overrides` does not change;
- a `pnpm-workspace.yaml`: only `catalog` and `catalogs` entries move, each to a registry version;
- a `pnpm-lock.yaml`: the lockfile floor, as for the build's own check: registry integrity, pnpm's form, the same importers and resolutions;
- a workflow file, `.github/workflows/<name>.yml`: only existing actions re-pinned, and nothing else in the file;
- a source fix: any other path, which must be inside `auto_merge["planned-task"]` and outside `auto_merge_except["planned-task"]`.

A path under `.github/`, `.agents/` or `.vite-hooks/` that is not a workflow file refuses whatever the policy lists: the upgrade may not change it at all.

Every changed path must also be inside `auto_merge["bump-deps"]` and outside `auto_merge_except["bump-deps"]`, as for any of the factory's own pull requests, and none may be a symbolic link. A source fix may not add an import of a module that `auto_merge_except["planned-task"]` names: the same check a planned task gets (`importsDenied()`). The factory reads each checked file at the reviewed head and at the base commit, and refuses the merge when it cannot read one.

So a person no longer checks:

- what a new release contains. pnpm's release age keeps out a package published in the last 24 hours, and the `allowBuilds` list in `pnpm-workspace.yaml`, which only a person changes, says which packages may run an install script. So a new release runs no install code that a person did not already allow.
- re-pinned actions in the workflows that hold deploy secrets. The build checks that the tag names the commit before it commits. A tag moved upstream afterwards still passes the pin check, and that is fine: the SHA is what runs.
- source fixes inside the planned-task lists. The review agent reads each fix against the upgrade and its release notes, and the factory refuses one outside those lists.

A person still merges:

- an `overrides` change, in `pnpm-workspace.yaml` or in a `package.json`'s `pnpm.overrides`. An override redirects every install of the packages it names, transitively, so the review refuses the change.
- a path outside the lists: one that `auto_merge["bump-deps"]` does not list, or a source fix outside `auto_merge["planned-task"]` or inside `auto_merge_except["planned-task"]`.
- a pull request with a failed check. The factory waits for the required checks, and a check that stays failed stops the merge.
- a major upgrade with no release-notes link. The review agent asks for a link to the new version's notes for each major upgrade (an npm package, pnpm, Node.js or an action), and a missing or wrong one is a blocking finding.
- a task that needs a person for any other reason: the build's own refusal, a fix round that ran out, or a board a writer stopped.

## Using it on a repository

1. Commit a skill at `.agents/skills/bump-deps/SKILL.md`. It says where the repository keeps versions, what may be upgraded and how far, and how to verify the result. [This repository's skill](../../.agents/skills/bump-deps/SKILL.md) is an example.
2. Set up the [plan](plan.md) and [build](build.md) agents. The weekly upgrade runs in every repository the factory serves (the factory's owner, the App installed, a valid [`.agents/environment.json`](environments.md)), under that repository's own config: its checks, its build cache and its instance are the repository's.
3. Leave the [review](review.md) agent on, and list the paths a bump may change under `auto_merge["bump-deps"]` in its [policy](policy.md), so review reviews and merges the pull request.
4. A repository stops the weekly upgrade with `agents["bump-deps"]: false` in [`.agents/environment.json`](environments.md).

Whatever the skill says, the build agent never weakens checks, changes CI configuration beyond version pins, edits lockfiles by hand, or edits the skill.
