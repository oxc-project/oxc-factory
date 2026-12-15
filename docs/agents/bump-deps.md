# bump-deps

Keeps a repository's dependencies and toolchain up to date. Each run does these steps:

1. Clones the repository into a fresh sandbox and runs `vp install`.
2. Reads the repository's [policy](policy.md), if it has one, and the skill, [`.agents/skills/bump-deps/SKILL.md`](../../.agents/skills/bump-deps/SKILL.md). The run fails without a skill, or with an invalid policy.
3. Runs the agent, which follows the skill. It checks every source of versions that the skill lists, reads release notes before major upgrades, and fixes breaking changes until `vp run ready` passes. It skips what it cannot land, and gives a reason.
4. Runs `vp run ready` again and commits the changes on top of the commit it cloned, with their file modes and symbolic links. So commits that reached `main` in the meantime are merged, never reverted. It points the `factory/bump-deps` branch at that commit, and opens or updates its own pull request with the agent's report: what it upgraded, what it skipped, and why. The run ends and leaves the branch and the other pull request alone in these cases:
   - The branch holds a commit that the factory did not write. A merge of `main` that GitHub made, as "Update branch" does, does not count when it provably holds only what its parents hold.
   - Someone else has a pull request open from the branch.

   In both cases the run links the pull request that is open from the branch, if there is one. If their pull request was opened while the branch moved, the run first tries to move the branch back. If the run created the branch, it tries to delete it, which closes their pull request. That restore is best effort. It leaves a branch that someone pushed to or deleted since. The run's `run-end` log records what happened in its `restore` field.

5. Turns on auto-merge, so GitHub merges the pull request once the required `ci` check passes. It does this only when the repository's [policy](policy.md) lists every path it commits under `auto_merge["bump-deps"]`, and none of them is a symbolic link. Otherwise it turns off auto-merge on its pull request before it moves the branch, and leaves the pull request for a person. Its `run-end` log then lists the paths and says why. If nothing changed, or `main` already has the changes, it opens nothing. It closes its own stale bump-deps pull request instead, unless someone else committed to its branch.

Its pull request can merge without review. So the factory limits what it commits, whatever the agent or the skill says. A change outside these rules fails the run and waits for a human:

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

## Using it on a repository

1. Commit a skill at `.agents/skills/bump-deps/SKILL.md`. It says where the repository keeps versions, what may be upgraded and how far, and how to verify the result. [This repository's skill](../../.agents/skills/bump-deps/SKILL.md) is an example.
2. Set `TARGET_REPO` in `apps/factory/cloudflare.config.ts`.

Whatever the skill says, the agent never weakens checks, changes CI configuration beyond version pins, edits lockfiles by hand, or edits the skill.
