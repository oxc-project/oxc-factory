# oxc-factory

An autonomous software factory for open source projects: AI agents that do a project's routine maintenance without a human in the loop. They upgrade dependencies, triage issues and fix bugs, and review pull requests, and the factory merges their work when its rules allow. It runs on Cloudflare.

**This repository's factory:** [oxc-factory.bchen-individual-account.workers.dev](https://oxc-factory.bchen-individual-account.workers.dev) shows every agent's runs, steps and logs. It is behind Cloudflare Access, so sign in to see it. The agents' own Worker, `factory.bchen-individual-account.workers.dev`, has no pages: it answers only the GitHub events and manual runs sent to it, and `Not found` to anything else.

**It dogfoods itself.** The factory maintains this repository. If a job here has no agent, we build one.

## What it does

| Agent                   | Runs when                                            | What it does                                                                                                                                       |
| ----------------------- | ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| [bump-deps](#bump-deps) | Mondays at 02:00 UTC, or on demand                   | Upgrades dependencies and toolchain pins, fixes what breaks, and opens a pull request that merges itself once CI passes.                           |
| [triage](#triage)       | An issue is opened or reopened                       | Reproduces a bug, finds its cause and opens a fix. Evaluates a feature request, assigns it to its code owner, and implements it once they approve. |
| [review](#review)       | A pull request is opened, pushed to, or marked ready | Reviews the change, and merges what it approves when a maintainer or the triage agent wrote it.                                                    |
| [plan](#plan)           | A maintainer labels an issue `plan: run`             | Turns a direction issue into a task board on a branch, and records a maintainer's `plan: approved` of it. It builds nothing yet.                   |

Each agent follows a skill that the repository commits, `.agents/skills/<agent>/SKILL.md`, in the [Agent Skills](https://agentskills.io) format. The skill says what to do on that repository. The factory enforces the rules that hold on every repository:

- **Agents hold no credentials.** An agent works in a Linux sandbox with a clone of the repository and no tokens. Every write to GitHub (commits, comments, labels, assignees, reviews, merges) is a Workflow step outside the agent's reach.
- **Untrusted text stays data.** Anyone can write an issue, a pull request or a comment. The agent is told so, but the protection does not depend on it: mentions in the agent's text never notify anyone, and labels and assignees come from the repository, not from the agent.
- **The factory checks the agent's work.** It runs `vp run ready` itself before it opens a pull request.
- **The factory decides what merges.** Without a human, it merges only approved pull requests from maintainers and the triage agent's own fixes, and never a change to `.github/`, `.agents/` or `.vite-hooks/`.

The model is GLM-5.3 on Workers AI, called through AI Gateway.

## bump-deps

Keeps a repository's dependencies and toolchain up to date. Each run:

1. Clones the repository into a fresh sandbox and runs `vp install`.
2. Reads the repository's [policy](#repository-policy), if it has one, and the skill, [`.agents/skills/bump-deps/SKILL.md`](.agents/skills/bump-deps/SKILL.md). Without a skill, or with an invalid policy, the run fails.
3. Runs the agent, which follows the skill: it checks every source of versions the skill lists, reads release notes before major upgrades, and fixes breaking changes until `vp run ready` passes. It skips what it cannot land, with a reason.
4. Runs `vp run ready` again and commits the changes on top of the commit it cloned, with their file modes and symbolic links, so commits that reached `main` meanwhile are merged, never reverted. It points the `factory/bump-deps` branch at that commit and opens or updates its own pull request with the agent's report: what was upgraded, what was skipped, and why. If the branch holds a commit the factory did not write (a merge of `main` that GitHub made, as "Update branch" does, does not count when it provably holds only what its parents hold), or someone else has a pull request open from it, it leaves the branch and their pull request alone and ends the run, linking the pull request open from the branch if there is one; if theirs was opened while the branch moved, it tries to move the branch back first, or to delete it if the run created it, which closes their pull request. That restore is best effort: it leaves a branch someone pushed to or deleted since, and the run's `run-end` log records what happened in its `restore` field.
5. Turns on auto-merge, so GitHub merges the pull request once the required `ci` check passes, but only when the repository's [policy](#repository-policy) lists every path it commits under `auto_merge["bump-deps"]`, none of them a symbolic link. Otherwise it turns off auto-merge on its pull request before moving the branch, leaves the pull request for a person, and its `run-end` log lists the paths and says why. If nothing changed, or `main` already has the changes, it opens nothing and closes its own stale bump-deps pull request instead, unless someone else committed to its branch.

Its pull request can merge without review, so the factory limits what it commits, whatever the agent or the skill says. A change outside these rules fails the run and waits for a human:

- Under `.github/`, the only change is a re-pinned action: an existing `uses:` line moved to the commit that its `# <tag>` comment names in the action's own repository, because those workflows run with deploy secrets once the pull request merges.
- Nothing under `.agents/` (the skills and the policy) or `.vite-hooks/`.
- No `.npmrc`, `.pnpmfile.*`, patch file (`*.patch`, anything in a `patches/` directory, or a file `patchedDependencies` names) or `package.yaml`, `package.yml` or `package.json5` project manifest, at any depth: they decide what gets installed and what runs.
- Nothing the repository's [policy](#repository-policy) forbids. This repository's forbids the factory's own source, `apps/factory/src/`, since every module there runs in the same Worker as the merge gate, and every `vite.config.*`, `vitest.config.*`, `vitest.workspace.*`, `cloudflare.config.*`, `wrangler.*`, `postcss.config.*`, `.postcssrc`, `.postcssrc.*` or `tailwind.config.*` file and test file (`*.test.*`, `*.spec.*`), since the deploy runs the tests before it builds the Worker.
- A file written at a parent directory's path, such as `.agents` or `apps/factory`, counts as a change to everything below it.
- In `package.json`, `pnpm-workspace.yaml` and `pnpm-lock.yaml`, only registry versions: each dependency, catalog or override it adds or changes must be a version from the registry, never a `link:`, `file:`, `workspace:`, git or URL specifier, and never a different package under the same name (an `npm:` alias may only keep its target); the lockfile may gain no entry resolved outside the registry (a package entry it adds or changes resolves by its integrity alone), no importer (workspace project) may be added or removed, each importer entry must still resolve the package it did before, and each dependency of an installed package must resolve the package it names, unless the lockfile already aliased that name to that package. A changed `pnpm-lock.yaml` or `pnpm-workspace.yaml` must be in the form pnpm writes, or it is refused before it is parsed: UTF-8 with no byte order mark, `\n` or `\r\n` line breaks, no lone `\r`, tab, other control character or Unicode line separator, and no YAML directive, merge key (`<<`), anchor, alias or tag. pnpm's YAML parser could read any of these differently from the check. A changed lockfile also may have no top-level key pnpm does not write. `scripts`, workspace `packages`, `patchedDependencies` and every other setting stay as they are; only the versions in `engines`, `packageManager` and `devEngines` may change.

It checks these before verification and again before committing, and checks the changes against the commit it cloned, read from GitHub, not against the sandbox's Git history, which the agent can rewrite.

This repository's skill upgrades npm packages (prerelease tracks included), pnpm, the minimum Node.js version, and SHA-pinned GitHub Actions.

### Using it on a repository

1. Commit a skill at `.agents/skills/bump-deps/SKILL.md` that says where the repository keeps versions, what may be upgraded and how far, and how to verify the result. [This repository's skill](.agents/skills/bump-deps/SKILL.md) is an example.
2. Set `TARGET_REPO` in `apps/factory/cloudflare.config.ts`.

Whatever the skill says, the agent never weakens checks, changes CI configuration beyond version pins, edits lockfiles by hand, or edits the skill.

## triage

Triages a repository's issues. When an issue is opened or reopened:

1. It re-reads the issue. It stops if the issue is closed or labeled `triage: skip`, and otherwise labels it `triage: in progress`.
2. It clones the repository with its history, and reads the skill, [`.agents/skills/triage/SKILL.md`](.agents/skills/triage/SKILL.md). Without one, the run fails.
3. The agent investigates:
   - a **bug**: it tries to reproduce it in the sandbox and finds the root cause;
   - a **feature request**: it judges the request against the skill, and recommends accepting, declining or discussing it;
   - anything else: it classifies the issue, or asks the reporter what it needs to know.
4. For a reproduced bug with a confident root cause, the agent fixes it, with a regression test, in a clean workspace reset to the commit it cloned. The factory runs `vp run ready` and discards a fix that fails, that touches `.github/`, `.agents/`, `.vite-hooks/` or a path the repository's [policy](#repository-policy) forbids, or that the agent built on another commit. When `main` already has the same change, it also closes an earlier run's pull request for the issue, unless someone else committed to its branch or opened a pull request from it. Otherwise it commits the fix on top of the commit it cloned, as bump-deps does, points `factory/triage-<number>` at it, opens or updates a pull request that says `Fixes #<number>`, and hands it to the [review](#review) agent. If that branch holds a commit the factory did not write, or someone else's open pull request, it leaves the branch alone and says so on the issue.
5. For a feature request, it assigns the issue to the code owners of the files the feature would change, from `CODEOWNERS` on the default branch, if they can push. The owners decide; the recommendation is only advice. It leaves an issue that already has an assignee alone.
6. When an assignee approves a feature request by labeling it `triage: implement`, a new run implements it. The factory checks, live, that the label is still there and that whoever last added it is assigned to the issue and can push. The agent builds the feature in a clean workspace, with tests, following the issue, the earlier triage and what the approver wrote on the issue (its body if they opened it, and their comments), which wins where they disagree. Write the design in a comment before adding the label. The factory runs `vp run ready`, discards a change that fails or touches `.github/`, `.agents/` or `.vite-hooks/` (the agent lists what a maintainer must add there), and opens a pull request from `factory/feature-<number>` that says `Closes #<number>`. It asks the approver to review it and hands it to the [review](#review) agent, which reviews it but never merges it: the code owner does. The run removes `triage: implement` when it ends, so adding it again retries.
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

### Using it on a repository

1. Commit a skill at `.agents/skills/triage/SKILL.md`. [This repository's skill](.agents/skills/triage/SKILL.md) is an example.
2. Commit a [`CODEOWNERS`](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-code-owners) file, in `.github/`, the root or `docs/`, so that feature requests reach their owners. Only users are assigned, not teams. [This repository's](.github/CODEOWNERS) is an example.
3. Set `TRIAGE_REPO` in `apps/factory/cloudflare.config.ts`.
4. Add the [Factory relay workflow](.github/workflows/relay.yml), so the repository's issue events reach the factory (step 4 of [Deploy](#deploy)).

## review

Reviews a repository's pull requests, and merges the ones it approves when it may. When a pull request is opened, reopened, marked ready for review, or pushed to:

1. It re-reads the pull request. It stops if the pull request is closed, a draft, labeled `review: skip`, bump-deps' own, or not into the default branch.
2. It checks out exactly the commit it read, and reads the skill, [`.agents/skills/review/SKILL.md`](.agents/skills/review/SKILL.md), from the base commit through the GitHub API, so a pull request cannot change what its reviewer is told, even from code that runs in the sandbox. Without one, the run fails.
3. The agent reviews the change. It returns a verdict (approve, request changes, or comment), a summary, findings on specific lines, and the checks it ran. An approval with a blocking finding counts as a request for changes.
4. It decides whether to merge, from the files that commit changes against the base commit, then posts a GitHub review on that commit, with the decision in it, with findings as inline comments where the diff shows their lines. On the factory's own pull requests, GitHub allows only a comment.
5. If the factory may merge, it waits up to 30 minutes for the required checks, then squash-merges exactly the reviewed commit. A failing optional check does not stop it. If the base branch requires no status checks, read live from its branch protection and rulesets, it waits instead for every check run and commit status on the reviewed commit to pass, because GitHub would otherwise let it merge with checks pending or failing. A failed check is waited out in case it is re-run, and a commit with no checks yet gets a few minutes for its first one. A push, a close, a retarget to another base branch, a draft or `review: skip` stops it, up to the merge itself, and a push starts a new review. If it said it would merge and could not, it says why on the pull request: a retarget, merge conflicts, a branch that must be brought up to date, a required check or branch rule still unmet after 30 minutes, a check that had not passed when the base branch requires none, checks it cannot read, or GitHub refusing the merge. A retarget before the review is posted makes the review say it will not merge. On a base branch that requires no status checks, auto-merge needs the App's read access to Checks and Commit statuses: without it, the factory never merges and says so.

The factory, not the agent, decides whether to merge. It merges only when all of these hold:

- the review approves;
- the author can push to the repository (checked live), and the branch is in this repository or in the author's own fork; or it is the triage agent's fix, from `factory/triage-<number>`, with only the factory's own commits. A feature the triage agent implemented, from `factory/feature-<number>`, is never merged by the factory;
- GitHub listed every file it changes (the compare API lists at most 300, and a comparison GitHub cannot make counts as unlisted), so the rules below see them all;
- it changes nothing under `.github/`, `.agents/` or `.vite-hooks/`;
- for a triage fix, it changes no file that runs in CI or at deploy time: `package.json`, `pnpm-*`, `.pnpmfile.*`, `.npmrc`, or any `vite.config.*`, `vitest.config.*`, `vitest.workspace.*`, `cloudflare.config.*`, `wrangler.*`, `postcss.config.*`, `.postcssrc`, `.postcssrc.*` or `tailwind.config.*` file, and nothing the repository's [policy](#repository-policy) at the base commit forbids a triage fix; and that policy lists every path it changes under `auto_merge["triage-fix"]`, none of them a symbolic link. An invalid policy merges no triage fix, and neither does a missing or empty list.

Everything else gets the review and waits for a maintainer. The factory reviews outside contributors' pull requests but never merges them.

A `/review` comment from a maintainer reruns it. Runs queue per pull request, as triage's do, and at most two pull requests are reviewed at once.

### Using it on a repository

1. Commit a skill at `.agents/skills/review/SKILL.md`. [This repository's skill](.agents/skills/review/SKILL.md) is an example.
2. Set `REVIEW_REPO` in `apps/factory/cloudflare.config.ts`.
3. Add the [Factory relay workflow](.github/workflows/relay.yml), as for triage. It forwards `pull_request_target` events, which run with the repository's secrets even for pull requests from forks, so it never checks out their code.
4. Make the default branch require the checks that must pass before anything merges. Without required checks, the review agent waits for every check on the reviewed commit instead.

## plan

Turns a direction issue, a larger goal written as an issue, into a plan: a task board a maintainer approves. It is the first step of self-development ([spec](docs/design/self-development-m1.md)): nothing is built from the plan yet.

When someone who can push adds the `plan: run` label to an open issue:

1. It checks live that the issue still has the label, and that the issue's events name the person who added it, as the webhook reported them, as its last adder, and that they can push (the triage role can add labels without push access); otherwise it removes the label and says why. It removes `plan: run`, so adding it again plans again, and reads the issue and the comments of people who can push. Triage leaves every issue with a `plan:` label alone.
2. It clones the default branch, and reads the repository's [policy](#repository-policy) and the skill, [`.agents/skills/plan/SKILL.md`](.agents/skills/plan/SKILL.md), from the default branch through the GitHub API. An invalid policy, or no skill, ends the run.
3. The agent reads the code and returns a plan: a summary, up to 12 tasks, each with a file area, a brief, done conditions and a size, and up to 5 questions with options.
4. The factory checks the plan: the ids, the dependencies (no cycle), the file patterns, and that two tasks that may run at once have areas that cannot overlap. A plan that fails gets one more try with the errors; a second failure is reported on the issue and publishes nothing. The factory, not the agent, sets who builds each task (a person when its area may touch `.github/`, `.agents/`, `.vite-hooks/` or the policy's `triage_forbidden`) and who merges it (a person, for now).
5. It commits `board.json` to `factory/plan-<number>`, a branch whose history holds only board revisions, updates one status comment on the issue with the plan and the board's commit SHA, removes `plan: approved`, and labels the issue `plan: ready`.

Each question in the status comment has a box per option and one for Other, and starts with the planner's recommendation ticked. To answer, someone who can push ticks another box, or, for an answer of their own, quote-replies the line `Question qN:` and writes it below the quote; one comment can answer several questions. The factory records each answer on the board with who gave it, and plans again. It ignores, with a note, a tick on an outdated comment, a quote of a question that has changed since, and answers after approval; ticks by people who cannot push are undone. `plan: approved` is refused while the comment's boxes differ from the recorded answers or a quote-reply is not recorded yet.

To approve, someone who can push adds the `plan: approved` label. It approves the ticked answers with the tasks. It approves the latest board revision committed before the label was added, checked live from the issue's events: the factory refuses, removes the label and says why when the branch's tip is newer than the label, when a plan run was in progress when the label was added, when the person who added it cannot push, or when a check fails: every commit on the branch is its own, the board still passes its checks against the default branch's policy, and the issue's title and body have not changed since the plan. Then it commits `approval.json` on top, removes `plan: ready`, and says who approved what. To change a plan, comment what should change, then add `plan: run` again; the new revision needs a new approval. To drop it, close the issue.

The plan, approval and answer runs of an issue share one queue, so they never overlap. While a run is active, the queue keeps one more: a newer label replaces the waiting run, and nothing is posted about the one replaced, so remove and add the label again if it still applies.

### Using it on a repository

1. Commit a skill at `.agents/skills/plan/SKILL.md`. [This repository's skill](.agents/skills/plan/SKILL.md) is an example.
2. Set `PLAN_REPO` in `apps/factory/cloudflare.config.ts`.
3. Add the [Factory relay workflow](.github/workflows/relay.yml), as for triage. Optionally, add an issue form like [this repository's](.github/ISSUE_TEMPLATE/direction.yml) for writing directions.
4. Create the `plan: run` label once. The relay forwards `issue_comment.edited` too, for ticks in the status comment. The first plan run creates `plan: ready` and `plan: approved`. An issue form must not apply a `plan:` label: GitHub applies a form's labels for any author, so anyone could opt an issue out of triage.

## Repository environments

A repository can define its sandbox environment, so runs skip most of their setup. Commit `.agents/environment.json`:

```json
{
  "setup": "vp install --frozen-lockfile",
  "env": { "NODE_OPTIONS": "--max-old-space-size=4096" },
  "cache_key_files": ["package.json", "pnpm-workspace.yaml"]
}
```

- `setup` is a bash script, run with `set -e` in the workspace.
- `env` holds non-secret variables for the setup and every later command in the sandbox. Names the factory sets (`PATH`, `CI`, `GIT_*`, ...) and names that look like credentials are refused.
- `cache_key_files` lists the files the setup's result depends on, besides the common lockfiles, which always count.

The factory reads the file from the default branch's head through the GitHub API, never from a pull request, so a pull request cannot change the environment it is reviewed in. The first run clones that commit into a fresh sandbox, runs `setup`, and snapshots the sandbox. Later runs of the same agent on the repository restore the snapshot, fetch the default branch's head (and the pull request's, for review), and run `vp install`, which then installs only what changed.

The snapshot is rebuilt when the setup, `env`, a cache key file's contents or the sandbox tools change, and weekly. Building it, the setup included, must finish within 8 minutes. If the build fails or runs out of time, the run goes on with a fresh clone, as without the file (`env` included), and the build is not retried for an hour unless its inputs change, or for a day once it failed twice in a row; a build that succeeds resets the count. An invalid file is ignored and logged as `environment-invalid`, and a file that cannot be read as `environment-read-failed`. Each run logs its prepare phases' durations as `prepare-phases`.

The setup is trusted like the default branch it comes from. It runs as root, so it, or a dependency it installs, can change anything in the snapshot, including git and its TLS stack, `/etc/ld.so.preload`, `/etc/hosts` and PATH. Later runs restore that snapshot and fetch into it with a token that can only read that repository and is revoked when the prepare step ends, so a compromised setup can at most read the same repository during that step. This is the same trust a Claude Code cloud environment gives its setup script. A repository whose default branch is not trusted should not define an environment.

A restored run keeps the files the setup left that git ignores, as a CI cache would: installed dependencies and build caches, but also build outputs from the snapshot's older commit, which stay stale unless the run's own scripts rebuild them. A setup should install, not build. Git config and hooks the setup added (a `core.hooksPath` from a `prepare` script, say) are removed before the snapshot.

The file is under `.agents/`, which neither triage nor bump-deps may change.

## Repository policy

A repository can forbid the agents more paths than the factory always does. Commit `.agents/policy.json`:

```json
{
  "bump_deps_forbidden": ["apps/factory/src/"],
  "triage_forbidden": ["deploy/", "**/*.snap"],
  "auto_merge": {
    "triage-fix": ["README.md", "docs/**/*.md"],
    "bump-deps": []
  },
  "tests_and_build_configs_run_at_deploy": true
}
```

- `bump_deps_forbidden` lists paths bump-deps may not change, and `triage_forbidden` paths a triage fix may not change. bump-deps may not change either list's paths, since its pull request merges without review. An entry is a path prefix (a directory with or without its trailing `/`, or a file), or a glob, where `*` and `?` match within one directory and a `**` segment matches any number of them. Matching ignores case. A file or symbolic link written at a parent directory of an entry's literal part (`crates` for `crates/*/src/`) counts as a change to it, and so does a symbolic link at a parent of anything the entry could match up to its first `**` (`crates/oxc`), since the link can make a new match; a regular file there cannot.
- `auto_merge` lists, for each kind of the factory's own pull request, the paths it may change and still merge without a person: `triage-fix` for the review agent's merge of a triage fix, `bump-deps` for bump-deps' auto-merge. Every changed path must be within an entry: it matches the entry, or is inside a directory the entry names, which only an entry ending in `/` does (so `README.md` allows only that file, and `**/*.md` allows `docs/a.md` but not `x.md/a.test.ts`). Entries match case-sensitively. Unlike the lists above, a parent of a match never counts, and a symbolic link never merges without a person. A missing kind, or a missing `auto_merge`, lists nothing, so by default a person merges every triage fix and bump-deps pull request. It only allows: the bars above and the review agent's other merge rules still apply. This repository lists `README.md` and Markdown under `docs/` for triage fixes, and nothing for bump-deps, whose lockfile changes install code the deploy runs; nothing that runs at deploy (the factory's code, its `tsconfig.json` files, tests, configs, dependencies) merges without a person. The policy's former `triage_human_merge`, a list of paths a person must merge, is refused: a file that still has it is invalid until it moves to `auto_merge`.
- `tests_and_build_configs_run_at_deploy` says that the repository's tests and build configs run where its deploy credentials are, as this repository's do: its deploy runs the tests before it builds, in the same checkout. bump-deps then may not change any test file (`*.test.*`, `*.spec.*`) or `vite.config.*`, `vitest.config.*`, `vitest.workspace.*`, `cloudflare.config.*`, `wrangler.*`, `postcss.config.*`, `.postcssrc`, `.postcssrc.*` or `tailwind.config.*` file, at any depth.

Every field is optional, and other fields are refused. The file is at most 16 KB, with at most 100 entries per list.

The policy only adds to the floor the factory enforces on every repository, which no policy can lift: the `.github/` rules (re-pinned actions only for bump-deps, nothing for triage), `.agents/` and `.vite-hooks/`, bump-deps' package manager rules (registry versions only; no `.npmrc`, `.pnpmfile.*`, patches, `patchedDependencies`, YAML or JSON5 project manifests, or added or removed lockfile importers), and the review agent's merge rules. A repository without the file gets that floor alone.

The factory reads the file through the GitHub API at the default branch's commit the run cloned, never from the sandbox or a pull request, and logs it as `policy-read`. bump-deps reads it before the agent runs, triage before it writes a fix. An invalid file, anything at that path that is not a file (a directory, say), or an `.agents` that is not a directory (a symbolic link or submodule), is logged as `policy-invalid` and never treated as no policy, so a mistake never lowers the protection the repository asked for: bump-deps fails, and triage still posts its investigation but tries no fix, says why, and ends with `policyInvalid` in its `run-end` log; deleting the file is a commit to the default branch, which no agent can make, since the file is under `.agents/`. The review agent reads it at the pull request's base commit when it reviews a triage fix, and again at the default branch's newest commit just before it merges one, and merges none that changes a path `triage_forbidden` names or `auto_merge["triage-fix"]` does not list (symbolic links counted as above, by their modes in the Git trees, and every path counted as a possible symbolic link when a tree is too large to list), or while the file is invalid. Nor does it merge a triage fix when GitHub's file list may be incomplete: when it lists a different number of files than the pull request's `changed_files`, or reaches its 3000-file cap.

## Running and inspecting

- **Watch runs on the website.** [This repository's](https://oxc-factory.bchen-individual-account.workers.dev) lists each agent's runs with their status, steps and errors, and the full log of each run: every sandbox command, the agent's report, and what the factory posted. Active runs refresh live.
- **Start a run now:**
  - bump-deps: run the [Run an agent workflow](.github/workflows/run.yml) from the Actions tab without an issue number, or create the instance yourself:

    ```bash
    vpx cf workflows instances create bump-deps --body '{"instance_id":"bump-manual-<id>","params":{"date":"<YYYY-MM-DD>","__agentName":"<owner/repo>","__agentBinding":"BUMP_AGENT","__workflowName":"BUMP_WORKFLOW"}}'
    ```

  - triage: comment `/triage` on the issue, or run the Run an agent workflow with the issue's number, which calls `POST /triage` with `{"issue": <number>}`. Both go through the issue's run queue.
  - review: comment `/review` on the pull request.
  - plan: add the `plan: run` label to the issue. Approve with the `plan: approved` label.

- **Inspect a run in the terminal**, with your `cf` login (see [Your shell](#your-shell)):

  ```bash
  # Status and per-step errors
  vpx cf workflows instances get <run-id> --workflow-name <bump-deps|triage|review|plan>

  # The run's log; leave out the run id to list recent runs, add -v for full command output
  vpx apps/factory/scripts/logs.ts [run-id] [-v]
  ```

## Deploy

The [Deploy workflow](.github/workflows/deploy.yml) runs on every push to `main` that touches the apps or the dependencies, and on demand from the Actions tab. It runs `vp run ready`, then deploys both Workers with their secrets, so code and secrets always change together. It needs no Docker.

To set up a factory of your own:

1. **GitHub App.** Install a GitHub App on the target repository, with these permissions, and generate a private key for it:
   - **Contents**, **Pull requests**, **Issues** and **Workflows**: read and write;
   - **Checks**, **Commit statuses** and **Metadata**: read.
2. **Cloudflare tokens.** Create the three API tokens listed under [Secrets and variables](#secrets-and-variables), with the permissions given there: the deploy token and the read token on the Workers account, and the gateway token on the AI Gateway account, if there isn't one yet. Containers need the Workers Paid plan.
3. **Secrets and variables.** Add everything listed under [Secrets and variables](#secrets-and-variables) to the repository or the organization. Leave out the Access pair if the Workers account doesn't put Access in front of `workers.dev`.
4. **Issue and pull request events.** The [Factory relay workflow](.github/workflows/relay.yml) forwards them from Actions to `POST /webhook`, signed with `FACTORY_WEBHOOK_SECRET`, so no App webhook is needed. Set the `FACTORY_URL` variable to the factory Worker's URL, `https://factory.<subdomain>.workers.dev`.
   - If the Worker is behind Cloudflare Access, create an Access service token, and a self-hosted Access application for the `/webhook`, `/run` and `/triage` paths whose only policy is **Service Auth** for that token. Add the token's ID and secret as `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`.
   - Without Access, the GitHub App's own webhook works too: the URL `https://factory.<subdomain>.workers.dev/webhook`, the same secret, and the **Issues**, **Issue comment** and **Pull request** events. Use it or the relay, not both, or every event starts two runs.
5. **Repository settings.** Enable **Allow auto-merge**, and require the `ci` status check on `main`.
6. **First deploy.** Run the Deploy workflow from the Actions tab.

## Configuration

Each value has one name, the same for the GitHub Actions secret and the Worker secret. Its prefix says what it belongs to: `AI_GATEWAY_*` the AI Gateway, `CLOUDFLARE_*` the Cloudflare account the Workers run in, `CF_ACCESS_*` Cloudflare Access in front of that account, and `FACTORY_*` the factory itself. The one exception is the GitHub App's ID and key, which come from the `CAPTAIN_ID` and `CAPTAIN_KEY` secrets that other repositories share.

Set the Actions secrets on the repository or the organization; a repository secret overrides an organization secret of the same name. The Deploy workflow uploads the Worker secrets with every version. CI needs no secrets.

### Cloudflare accounts

- **The Workers account** runs both Workers. No setting names it: the deploy goes to the account `CLOUDFLARE_API_TOKEN` reaches, and the website reads from the one account `CLOUDFLARE_READ_TOKEN` reaches. Both tokens must belong to it.
- **The AI Gateway account** serves the model calls and nothing else, through `AI_GATEWAY_ACCOUNT_ID` and `AI_GATEWAY_API_TOKEN`. It can be the Workers account, or a separate one, such as an organization-wide gateway.

### Secrets and variables

The AI Gateway, which serves the model calls:

- `AI_GATEWAY_ACCOUNT_ID` (secret): the AI Gateway account's ID. The factory Worker (`src/sandbox-agent.ts`) makes every model call through that account's `default` gateway.
- `AI_GATEWAY_API_TOKEN` (secret): an API token for the AI Gateway account, with **Workers AI: Read**, for the same calls.

Cloudflare, the account the Workers run in:

- `CLOUDFLARE_API_TOKEN` (secret): an API token with **Workers Scripts: Edit**, **Containers: Edit** and **Account Settings: Read**. The Deploy workflow deploys both Workers with it. It is not a Worker secret.
- `CLOUDFLARE_READ_TOKEN` (secret): an API token for this account and no other, with **Workers Scripts: Read** (which covers the Workflows API) and **Workers Observability: Read**. The website Worker (`src/server/cloudflare.ts`) reads runs and logs with it, and finds its account through it.

Cloudflare Access, only if the Workers account puts Access in front of `workers.dev`:

- `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET` (secrets): an Access service token (step 4 of [Deploy](#deploy)). The relay and Run workflows send them as the `CF-Access-Client-Id` and `CF-Access-Client-Secret` headers. They are not Worker secrets. Service tokens expire, after one year by default.

The GitHub App, which the factory acts as on GitHub:

- `CAPTAIN_ID` (secret): the App's ID. The Deploy workflow uploads it as the Worker secret `FACTORY_APP_ID`.
- `CAPTAIN_KEY` (secret): the App's private key, the `.pem` file as GitHub downloads it. The Deploy workflow converts it to PKCS#8 and uploads it as `FACTORY_APP_PRIVATE_KEY`.

The factory Worker uses the App only inside Workflow steps: to clone, commit, comment, label, assign, open pull requests, review and merge.

The factory:

- `FACTORY_WEBHOOK_SECRET` (secret): a random string. The relay workflow signs each delivery with it, and the factory Worker's `POST /webhook` rejects any delivery without a valid signature.
- `FACTORY_RUN_TOKEN` (secret): a random string. The Run workflow sends it as a bearer token to the factory Worker's `POST /run` and `POST /triage`.
- `FACTORY_URL` (variable): the factory Worker's URL, `https://factory.<subdomain>.workers.dev`, for the relay and Run workflows.

### Worker bindings

Besides the secrets above, `apps/factory/cloudflare.config.ts` sets:

| Name                                                                   | Value                                                                                                                                        |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `TARGET_REPO`                                                          | The repository bump-deps keeps up to date.                                                                                                   |
| `TRIAGE_REPO`                                                          | The repository whose issues triage handles. Deliveries from other repositories are ignored.                                                  |
| `REVIEW_REPO`                                                          | The repository whose pull requests review handles. Deliveries from other repositories are ignored.                                           |
| `PLAN_REPO`                                                            | The repository whose direction issues plan handles. Deliveries from other repositories are ignored.                                          |
| `BUMP_AGENT`, `TRIAGE_AGENT`, `REVIEW_AGENT`, `PLAN_AGENT`             | The agents' Durable Objects. The Agents SDK finds a Workflow's agent by binding name, so each binding is its class name in upper snake case. |
| `SNAPSHOT_REGISTRY`                                                    | The Durable Object that keeps each agent class's sandbox snapshots: tools, and one per repository environment.                               |
| `BUMP_WORKFLOW`, `TRIAGE_WORKFLOW`, `REVIEW_WORKFLOW`, `PLAN_WORKFLOW` | The `bump-deps`, `triage`, `review` and `plan` Workflows.                                                                                    |

The website Worker has only `CLOUDFLARE_READ_TOKEN`.

### Your shell

`vpx cf …` and `vpx apps/factory/scripts/logs.ts` use your `cf` login (`vpx cf auth login`). Set `CLOUDFLARE_ACCOUNT_ID` to the Workers account only if your login reaches more than one account.

## How it runs on Cloudflare

Each app declares everything it uses in its `cloudflare.config.ts`, and `cf` deploys it.

```
cron, POST /run ──────────────┐
Actions relay, POST /triage ──┴─► factory Worker ─┬─► BumpAgent (per repository) ─► BumpDepsWorkflow ─┐
                                                  ├─► TriageAgent (per issue) ────► TriageWorkflow ───┤
                                                  ├─► ReviewAgent (per PR) ───────► ReviewWorkflow ───┤
                                                  └─► PlanAgent (per direction) ──► PlanWorkflow ─────┤
                                                      each agent owns a Container sandbox ◄─ commands ─┤
                                                                                                       ├─► agent turns ─► AI Gateway ─► Workers AI
                                                                                                       └─► GitHub API
website Worker ─► Cloudflare API (read-only) ─► Workflows, Workers Logs
```

- **[Workers](https://developers.cloudflare.com/workers/):** two of them. `factory` runs the agents: a cron trigger (`0 2 * * 1`) for bump-deps, `POST /webhook` for issue and pull request events, and `POST /run` and `POST /triage` for manual runs. `oxc-factory` serves the website.
- **[Durable Objects](https://developers.cloudflare.com/durable-objects/):** SQLite-backed, one per job: a `BumpAgent` per target repository, a `TriageAgent` per issue, a `ReviewAgent` per pull request, and a `PlanAgent` per direction issue (named `<repo>#<number>`). Each owns its sandbox, runs the agent's turns and remembers its current run. The triage, review and plan agents queue their runs: one active, one pending. `SnapshotRegistry` keeps each agent class's sandbox snapshots.
- **[Agents SDK](https://developers.cloudflare.com/agents/) and [Think](https://developers.cloudflare.com/agents/harnesses/think/):** the four agents are Think agents with a shared `SandboxAgent` base. Think runs the model loop, the tool calls (`run_command`, `write_file`, `fetch_url`), and the structured-output turns that return the agents' reports.
- **[Workflows](https://developers.cloudflare.com/workflows/):** each run is a `ThinkWorkflow`. Its steps are durable and retried on their own, so a restarted run resumes where it stopped, and `step.prompt` runs an agent turn as a step and checks its output against a schema. bump-deps and plan run one at a time, triage and review two each, and runs are kept for 30 days. Run ids make repeats harmless: a re-delivered cron joins that day's `bump-<date>` run, and a triage or review id includes the webhook delivery id, so a redelivery is a duplicate.
- **[Containers](https://developers.cloudflare.com/containers/):** the sandboxes (`factory-bump-deps-sandbox`, `factory-triage-sandbox`, `factory-review-sandbox` and `factory-plan-sandbox`, instance type `standard-2`), from the Cloudflare-managed `cloudflare/debian-trixie` image, so there is no Dockerfile. Only a run's prepare step starts one. It stops after 30 idle minutes, and the run destroys it at cleanup.
- **Container snapshots:** every run starts a fresh sandbox, destroying any left running. When it starts from the image, after installing git, libatomic1 and Vite+, the prepare step snapshots the sandbox before cloning, so the snapshot holds tools only. Later runs of the same agent, on any issue or pull request, restore it and skip the installs. It is keyed on the image and the install script, retaken weekly, and rebuilt if a restore fails. A repository with an [environment](#repository-environments) gets a second snapshot per agent, taken right after its setup ran on the default branch, before any pull request or agent code runs; the clone token is never in it.
- **[Workers AI](https://developers.cloudflare.com/workers-ai/) and [AI Gateway](https://developers.cloudflare.com/ai-gateway/):** the model is GLM-5.3 (`@cf/zai-org/glm-5.3`), called over HTTPS through the AI Gateway account's `default` gateway. That account may differ from the one the Workers run in.
- **[Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/):** the factory writes structured events (`log(event, fields)`) tagged with the run id, and the website and `scripts/logs.ts` read them back per run.
- **[Secrets](https://developers.cloudflare.com/workers/configuration/secrets/):** listed under [Configuration](#configuration). GitHub credentials are used only inside Workflow steps, and the AI Gateway token only for model calls. None reaches the sandbox or the agent's tools.

The website has no bindings to the agents. Its server functions call the Cloudflare REST API with `CLOUDFLARE_READ_TOKEN`: the Workflows API for runs and steps, and the Workers Observability telemetry API for logs.

## Development

The repository:

- `apps/factory`: the agents, deployed as the `factory` Worker.
- `apps/website`: the website, a TanStack Start app deployed as the `oxc-factory` Worker. Its pages are generic over the agent list in `apps/website/src/agents.ts`, so a new agent needs only an entry there.
- `.agents/skills/`: the skills the agents follow on this repository.
- [`AGENTS.md`](AGENTS.md): the code map, and the rules for changing the code.

Commands:

- Generate Worker types, then check, test and build everything, as CI does:

  ```bash
  vp run ready
  ```

- Run the website locally. It needs `CLOUDFLARE_READ_TOKEN` in `apps/website/.dev.vars`.

  ```bash
  vp run dev
  ```

Running the agents' sandboxes locally, under `vpx cf dev`, needs a local Docker engine.
