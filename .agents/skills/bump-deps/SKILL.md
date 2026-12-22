---
name: bump-deps
description: The weekly dependency upgrade's method in oxc-factory. Use when the build agent builds the week's bump task: it moves npm packages, the pnpm version, the minimum Node.js version, and the GitHub Actions pins.
---

# Upgrading dependencies in oxc-factory

This is a Vite+ monorepo managed with pnpm. Its workspace packages are under `apps/*` and `packages/*`.

The factory runs this upgrade every week. The Monday cron files the week's issue and the plan agent writes it as a one-task board, which it approves as the factory's own hand-off. The build agent then builds that task, and this skill is its method. The goal of the task is one pull request: it moves everything below to its newest version, and `vp run ready` still passes.

The factory does the rest. It commits the change, checks it against the rules below, and opens the pull request for review. A review may ask for a fix round, and a fix round continues on the pull request; this skill still says what to move and what to report.

## What to check

Check every place that holds a version, not only the dependencies in `package.json`.

1. **npm packages.** Run `vp outdated -r --format json`. This covers all workspace packages, not only the root. Do not pass `-w`. Shared versions live in the `catalog:` section of `pnpm-workspace.yaml`. Workspace packages point to them with `"catalog:"`. So change the catalog, not the package.
2. **Prerelease tracks.** Some catalog entries are pinned to a prerelease (for example `2.0.0-rc.5`). `vp outdated` compares only with the `latest` dist-tag, so it misses newer prereleases. For each prerelease pin, run `vp pm view <name> dist-tags --json` and `vp pm view <name> versions --json`. Move to the newest version on the same track (`rc`, `beta`, ...), or to a stable release that is newer. Never move from a prerelease to an older stable version.
3. **pnpm.** This is `devEngines.packageManager.version` in the root `package.json`. Use the newest pnpm release from `vp pm view pnpm dist-tags --json`. A major version is allowed if `vp install` and `vp run ready` pass.
4. **Node.js.** `engines.node` in `package.json` is the minimum supported version. Keep it that way. Raise it only if an upgraded dependency needs a newer Node.js, and name that dependency in your report.
5. **GitHub Actions.** Every `uses:` in `.github/workflows/*.yml` is pinned to a full commit SHA with a `# vX.Y.Z` comment. Keep that format. Steps:
   - Find the newest release with `https://api.github.com/repos/<owner>/<repo>/releases/latest`.
   - Turn its tag into a commit SHA with `https://api.github.com/repos/<owner>/<repo>/commits/<tag>` (the `sha` field).
   - Change the SHA and the comment together. The comment must name the exact tag, because the factory checks that the tag points at the SHA.
   - Read the release notes before a major upgrade.

Re-pinning actions is the only change the factory commits under `.github/`. Do not change anything else there, including the `node-version` inputs.

## Release age

pnpm refuses packages published in the last 24 hours (`minimumReleaseAge`). If `vp install` rejects a version because it is too new, take the newest version that is old enough. Or skip the update and give that as the reason. Do not change the policy.

## How to upgrade

- Do the patch and minor npm updates together: `vp update <names...> --latest -r`, then `vp install`, then `vp run ready`.
- Do major upgrades (npm, pnpm, Node.js, actions) one at a time. First read the changelog or release notes. Then upgrade, fix the breaking changes in the source, and run `vp run ready` again.
- Fix the code a breaking change needs. Never weaken a check to make a failure go away: no looser lint or format configuration, no lower `tsconfig` strictness, no changed test expectation, and no edited CI step.
- If you cannot make an upgrade pass with reasonable effort, undo only that upgrade. Report it as skipped, with a concrete reason. A person makes it later.

## What the factory refuses

The factory checks your change before it commits it, and again before it merges the pull request. A change it refuses throws away the whole task, so keep to these rules:

- Nothing under `.agents/` or `.vite-hooks/`: this skill, the repository's policy and environment files, and the Git hooks. Never edit this skill.
- At any depth, no `.npmrc`, no `.pnpmfile.*`, no patch file, and no `package.yaml`, `package.yml` or `package.json5` project manifest.
- In `package.json`, `pnpm-workspace.yaml` and `pnpm-lock.yaml`, only versions, each from the registry: no `link:`, `file:`, `workspace:`, git or URL specifiers, no new workspace package, and no change to `scripts` or any other setting. Never edit a lockfile by hand; only `vp install` may change it.
- No new dependency, unless a migration guide needs it. Say so in your report when you add one.
- Keep the source changes minimal, and in the existing style.

## Your report

The pull request shows your upgrade report, so a person sees what moved and what did not. Put it in the build report's own fields, beside the summary:

- `upgraded`: every upgrade you made, with its kind (`npm`, `package-manager`, `node`, `github-action`), its name, the old and new version, `releaseNotes` (the link to the release notes or changelog you read for the new version: every major upgrade needs one, empty otherwise) and `notes` (the breaking changes you handled, or empty).
- `skipped`: every available upgrade you left alone, with its kind, its name, the latest version and the reason.
- `codeChanges`: a short summary of the source changes the upgrade needed, or an empty string.

## Verification

`vp run ready` (typegen, `vp check`, the tests and the builds) must pass on the final state.
