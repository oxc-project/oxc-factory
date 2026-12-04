# bump-deps

Keeps a repository's dependencies and toolchain up to date. Each run:

1. Clones the repository into a fresh sandbox and runs `vp install`.
2. Reads the repository's [policy](policy.md), if it has one, and the skill, [`.agents/skills/bump-deps/SKILL.md`](../../.agents/skills/bump-deps/SKILL.md). Without a skill, or with an invalid policy, the run fails.
3. Runs the agent, which follows the skill: it checks every source of versions the skill lists, reads release notes before major upgrades, and fixes breaking changes until `vp run ready` passes. It skips what it cannot land, with a reason.
4. Runs `vp run ready` again and commits the changes on top of the commit it cloned, with their file modes and symbolic links, so commits that reached `main` meanwhile are merged, never reverted. It points the `factory/bump-deps` branch at that commit and opens or updates its own pull request with the agent's report: what was upgraded, what was skipped, and why. If the branch holds a commit the factory did not write (a merge of `main` that GitHub made, as "Update branch" does, does not count when it provably holds only what its parents hold), or someone else has a pull request open from it, it leaves the branch and their pull request alone and ends the run, linking the pull request open from the branch if there is one; if theirs was opened while the branch moved, it tries to move the branch back first, or to delete it if the run created it, which closes their pull request. That restore is best effort: it leaves a branch someone pushed to or deleted since, and the run's `run-end` log records what happened in its `restore` field.
5. Turns on auto-merge, so GitHub merges the pull request once the required `ci` check passes. If nothing changed, or `main` already has the changes, it opens nothing and closes its own stale bump-deps pull request instead, unless someone else committed to its branch.

Its pull request merges without review, so the factory limits what it commits, whatever the agent or the skill says. A change outside these rules fails the run and waits for a human:

- Under `.github/`, the only change is a re-pinned action: an existing `uses:` line moved to the commit that its `# <tag>` comment names in the action's own repository, because those workflows run with deploy secrets once the pull request merges.
- Nothing under `.agents/` (the skills and the policy) or `.vite-hooks/`.
- No `.npmrc`, `.pnpmfile.*`, patch file (`*.patch`, anything in a `patches/` directory, or a file `patchedDependencies` names) or `package.yaml`, `package.yml` or `package.json5` project manifest, at any depth: they decide what gets installed and what runs.
- Nothing the repository's [policy](policy.md) forbids. This repository's forbids the factory's own source, `apps/factory/src/`, since every module there runs in the same Worker as the merge gate, and every `vite.config.*`, `vitest.config.*`, `vitest.workspace.*`, `cloudflare.config.*`, `wrangler.*`, `postcss.config.*`, `.postcssrc`, `.postcssrc.*` or `tailwind.config.*` file and test file (`*.test.*`, `*.spec.*`), since the deploy runs the tests before it builds the Worker.
- A file written at a parent directory's path, such as `.agents` or `apps/factory`, counts as a change to everything below it.
- In `package.json`, `pnpm-workspace.yaml` and `pnpm-lock.yaml`, only registry versions: each dependency, catalog or override it adds or changes must be a version from the registry, never a `link:`, `file:`, `workspace:`, git or URL specifier, and never a different package under the same name (an `npm:` alias may only keep its target); the lockfile may gain no entry resolved outside the registry (a package entry it adds or changes resolves by its integrity alone), no importer (workspace project) may be added or removed, each importer entry must still resolve the package it did before, and each dependency of an installed package must resolve the package it names, unless the lockfile already aliased that name to that package. A changed `pnpm-lock.yaml` or `pnpm-workspace.yaml` must be in the form pnpm writes, or it is refused before it is parsed: UTF-8 with no byte order mark, `\n` or `\r\n` line breaks, no lone `\r`, tab, other control character or Unicode line separator, and no YAML directive, merge key (`<<`), anchor, alias or tag. pnpm's YAML parser could read any of these differently from the check. A changed lockfile also may have no top-level key pnpm does not write. `scripts`, workspace `packages`, `patchedDependencies` and every other setting stay as they are; only the versions in `engines`, `packageManager` and `devEngines` may change.

It checks these before verification and again before committing, and checks the changes against the commit it cloned, read from GitHub, not against the sandbox's Git history, which the agent can rewrite.

This repository's skill upgrades npm packages (prerelease tracks included), pnpm, the minimum Node.js version, and SHA-pinned GitHub Actions.

## Using it on a repository

1. Commit a skill at `.agents/skills/bump-deps/SKILL.md` that says where the repository keeps versions, what may be upgraded and how far, and how to verify the result. [This repository's skill](../../.agents/skills/bump-deps/SKILL.md) is an example.
2. Set `TARGET_REPO` in `apps/factory/cloudflare.config.ts`.

Whatever the skill says, the agent never weakens checks, changes CI configuration beyond version pins, edits lockfiles by hand, or edits the skill.
