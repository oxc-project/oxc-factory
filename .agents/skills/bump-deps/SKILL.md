---
name: bump-deps
description: Keep this repository's dependencies and toolchain pins up to date. Use when you upgrade npm packages, the pnpm version, the minimum Node.js version, or GitHub Actions.
---

# Upgrading dependencies in oxc-factory

This is a Vite+ monorepo managed with pnpm. Its workspace packages are under `apps/*` and `packages/*`. The goal of a run is one pull request. It moves everything below to its newest version, and `vp run ready` still passes.

## What to check

Check every place that holds a version, not only the dependencies in `package.json`.

1. **npm packages.** Run `vp outdated -r --format json`. This covers all workspace packages, not only the root. Do not pass `-w`. Shared versions live in the `catalog:` section of `pnpm-workspace.yaml`. Workspace packages point to them with `"catalog:"`. So change the catalog, not the package.
2. **Prerelease tracks.** Some catalog entries are pinned to a prerelease (for example `2.0.0-rc.5`). `vp outdated` compares only with the `latest` dist-tag, so it misses newer prereleases. For each prerelease pin, run `vp pm view <name> dist-tags --json` and `vp pm view <name> versions --json`. Move to the newest version on the same track (`rc`, `beta`, ...), or to a stable release that is newer. Never move from a prerelease to an older stable version.
3. **pnpm.** This is `devEngines.packageManager.version` in the root `package.json`. Use the newest pnpm release from `vp pm view pnpm dist-tags --json`. A major version is allowed if `vp install` and `vp run ready` pass.
4. **Node.js.** `engines.node` in `package.json` is the minimum supported version. Keep it that way. Raise it only if an upgraded dependency needs a newer Node.js.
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
- If you cannot make an upgrade pass with reasonable effort, undo only that upgrade. Report it as skipped, with a concrete reason.

## Verification

`vp run ready` (typegen, `vp check`, build) must pass on the final state.
