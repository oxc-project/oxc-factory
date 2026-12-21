# bump-deps

Keeps a repository's dependencies and toolchain up to date.

The Monday cron and `POST /run` no longer start this agent. They start [the weekly dependency upgrade](plan.md#the-weekly-dependency-upgrade) instead: a `weekly` run files the week's issue and hands it to the plan agent as a one-task board that the factory approves itself (#208). That board's build replaced this agent and its Workflow (#208), so the skill it used to read, [`.agents/skills/bump-deps/SKILL.md`](../../.agents/skills/bump-deps/SKILL.md), is now the build's bump task's: the build reads it beside its own core skill, through the GitHub API at the commit it clones, and the factory ships no default for it, so a repository whose dependencies it upgrades commits one. The rest of this page is the agent's history, and the rules its pull request still follows. Each run of it did these steps:

1. Clones the repository into a fresh sandbox and runs `vp install`.
2. Reads the repository's [policy](policy.md), if it has one, and the skill, [`.agents/skills/bump-deps/SKILL.md`](../../.agents/skills/bump-deps/SKILL.md). The run fails without a skill, or with an invalid policy.
3. Runs the agent, which follows the skill. It checks every source of versions that the skill lists, reads release notes before major upgrades, and fixes breaking changes until `vp run ready` passes. It skips what it cannot land, and gives a reason.
4. Runs `vp run ready` again and commits the changes on top of the commit it cloned, with their file modes and symbolic links. So commits that reached `main` in the meantime are merged, never reverted. It points the `factory/bump-deps` branch at that commit, and opens or updates its own pull request with the agent's report: what it upgraded, what it skipped, and why. The run ends and leaves the branch and the other pull request alone in these cases:
   - The branch holds a commit that the factory did not write. A merge of `main` that GitHub made, as "Update branch" does, does not count when it provably holds only what its parents hold.
   - Someone else has a pull request open from the branch.

   In both cases the run links the pull request that is open from the branch, if there is one. If their pull request was opened while the branch moved, the run first tries to move the branch back. If the run created the branch, it tries to delete it, which closes their pull request. That restore is best effort. It leaves a branch that someone pushed to or deleted since. The run's `run-end` log records what happened in its `restore` field.

5. Hands the pull request to the [review agent](review.md), in a step of its own (`request-review`). Review reads the head like any other change, and the factory merges it under its own rules. The hand-over is named after the head this run pushed, so a retried step finds the run it started instead of starting another. It happens only when `REVIEW_REPO` is the repository it bumped; on another repository the pull request waits for a person. Before it moves the branch, it turns off GitHub's auto-merge on its own open pull requests from the branch, which an earlier run may have turned on, so no head merges unreviewed. The run logs the hand-over as `review-requested`, and its `run-end` log names the paths that `auto_merge["bump-deps"]` does not list, if any. If nothing changed, or `main` already has the changes, it opens nothing. It closes its own stale bump-deps pull request instead, unless someone else committed to its branch.

Its pull request merges only through [review](review.md): the review agent approves it, and the factory then merges it when the required checks pass and every changed file passes the check for its kind. So the factory limits what it commits, whatever the agent or the skill says. A change outside these rules fails the run and waits for a human:

- Under `.github/`, the only change is a re-pinned action. That is an existing `uses:` line moved to the commit that its `# <tag>` comment names in the action's own repository. The reason is that those workflows run with deploy secrets once the pull request merges.
- Nothing under `.agents/` (the skills and the policy) or `.vite-hooks/`.
- No `.npmrc`, `.pnpmfile.*`, patch file (`*.patch`, anything in a `patches/` directory, or a file that `patchedDependencies` names) or `package.yaml`, `package.yml` or `package.json5` project manifest, at any depth. They decide what gets installed and what runs.
- Nothing that the repository's [policy](policy.md) forbids. This repository's policy forbids these:
  - the factory's own source, `apps/factory/src/`, because every module there runs in the same Worker as the merge gate;
  - every `vite.config.*`, `vitest.config.*`, `vitest.workspace.*`, `cloudflare.config.*`, `wrangler.*`, `void.config.*`, `void.lock.json`, `postcss.config.*`, `.postcssrc`, `.postcssrc.*` or `tailwind.config.*` file, and every test file (`*.test.*`, `*.spec.*`), because the deploy runs the build configs with its secrets (its tests run in a job without them, but the flag bars both).
- A file written at a parent directory's path, such as `.agents` or `apps/factory`, counts as a change to everything below it.
- In `package.json`, `pnpm-workspace.yaml` and `pnpm-lock.yaml`, only registry versions:
  - Each dependency, catalog or override that it adds or changes must be a version from the registry. It is never a `link:`, `file:`, `workspace:`, git or URL specifier, and never a different package under the same name (an `npm:` alias may only keep its target).
  - The lockfile may gain no entry that resolves outside the registry (a package entry that it adds or changes resolves by its integrity alone).
  - No importer (workspace project) may be added or removed.
  - Each importer entry must still resolve the package that it resolved before.
  - Each dependency of an installed package must resolve the package that it names, unless the lockfile already aliased that name to that package.
  - A changed `pnpm-lock.yaml` or `pnpm-workspace.yaml` must be in the form that pnpm writes, or the factory refuses it before it parses it. That means UTF-8 with no byte order mark, `\n` or `\r\n` line breaks, no lone `\r`, tab, other control character or Unicode line separator, and no YAML directive, merge key (`<<`), anchor, alias or tag. pnpm's YAML parser could read any of these differently from the check.
  - A changed lockfile also may have no top-level key that pnpm does not write.
  - `scripts`, workspace `packages`, `patchedDependencies` and every other setting stay as they are. Only the versions in `engines`, `packageManager` and `devEngines` may change.

It checks these rules before verification and again before it commits. It checks the changes against the commit it cloned, read from GitHub. It does not check them against the sandbox's Git history, which the agent can rewrite.

This repository's skill upgrades npm packages (prerelease tracks included), pnpm, the minimum Node.js version, and SHA-pinned GitHub Actions.

## What merges without a person

The review agent reviews a bump-deps pull request like any other change, and the factory merges it when the review approves, the required checks pass, and every changed file passes the check for its kind (`bumpRefusal()` in `src/review/bump.ts`). There are five kinds, from the path alone:

- a `package.json`: only `dependencies`, `devDependencies`, `optionalDependencies`, `peerDependencies`, `engines`, `packageManager` and the versions in `devEngines` move, each to a registry version, and `pnpm.overrides` does not change;
- a `pnpm-workspace.yaml`: only `catalog` and `catalogs` entries move, each to a registry version;
- a `pnpm-lock.yaml`: the lockfile floor, as for bump-deps' own check: registry integrity, pnpm's form, the same importers and resolutions;
- a workflow file, `.github/workflows/<name>.yml`: only existing actions re-pinned, and nothing else in the file;
- a source fix: any other path, which must be inside `auto_merge["planned-task"]` and outside `auto_merge_except["planned-task"]`.

A path under `.github/`, `.agents/` or `.vite-hooks/` that is not a workflow file refuses whatever the policy lists: bump-deps may not change it at all.

Every changed path must also be inside `auto_merge["bump-deps"]` and outside `auto_merge_except["bump-deps"]`, as for any of the factory's own pull requests, and none may be a symbolic link. A source fix may not add an import of a module that `auto_merge_except["planned-task"]` names: the same check a planned task gets (`importsDenied()`). The factory reads each checked file at the reviewed head and at the base commit, and refuses the merge when it cannot read one.

So a person no longer checks:

- what a new release contains. pnpm's release age keeps out a package published in the last 24 hours, and the `allowBuilds` list in `pnpm-workspace.yaml`, which only a person changes, says which packages may run an install script. So a new release runs no install code that a person did not already allow.
- re-pinned actions in the workflows that hold deploy secrets. bump-deps checks that the tag names the commit before it commits. A tag moved upstream afterwards still passes the pin check, and that is fine: the SHA is what runs.
- source fixes inside the planned-task lists. The review agent reads each fix against the upgrade and its release notes, and the factory refuses one outside those lists.

A person still merges:

- an `overrides` change, in `pnpm-workspace.yaml` or in a `package.json`'s `pnpm.overrides`. An override redirects every install of the packages it names, transitively, so the review refuses the change.
- a path outside the lists: one that `auto_merge["bump-deps"]` does not list, or a source fix outside `auto_merge["planned-task"]` or inside `auto_merge_except["planned-task"]`.
- a pull request with a failed check. The factory waits for the required checks, and a check that stays failed stops the merge.
- a major upgrade with no release-notes link. The review agent asks for a link to the new version's notes for each major upgrade (an npm package, pnpm, Node.js or an action), and a missing or wrong one is a blocking finding.

## Using it on a repository

1. Commit a skill at `.agents/skills/bump-deps/SKILL.md`. It says where the repository keeps versions, what may be upgraded and how far, and how to verify the result. [This repository's skill](../../.agents/skills/bump-deps/SKILL.md) is an example.
2. Set `TARGET_REPO` in `apps/factory/cloudflare.config.ts`. To have review review and merge the pull request, set `REVIEW_REPO` to the same repository, and list the paths a bump may change under `auto_merge["bump-deps"]` in its [policy](policy.md).
3. The weekly upgrade runs in every repository `PLAN_REPO` lists, under that repository's own config: its checks, its build cache and its instance are the repository's. A repository stops it with `agents["bump-deps"]: false` in `.agents/environment.json` ([environments](environments.md)).

Whatever the skill says, the agent never weakens checks, changes CI configuration beyond version pins, edits lockfiles by hand, or edits the skill.
