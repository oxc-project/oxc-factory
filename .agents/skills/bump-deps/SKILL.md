---
name: bump-deps
description: Keep this repository's dependencies and toolchain pins up to date. Use when upgrading npm packages, the pnpm version, the minimum Node.js version, or GitHub Actions.
---

# Upgrading dependencies in oxc-factory

This is a Vite+ monorepo managed with pnpm (workspace packages under `apps/*` and `packages/*`). The goal of a run is one pull request that moves everything below to its newest version and still passes `vp run ready`.

## What to check

Go through every source of versions, not just `package.json` dependencies.

1. **npm packages.** Run `vp outdated -r --format json` (all workspace packages, not only the root; do not pass `-w`). Shared versions live in the `catalog:` section of `pnpm-workspace.yaml`. Workspace packages refer to them with `"catalog:"`, so change the catalog, not the package.
2. **Prerelease tracks.** Some catalog entries are pinned to a prerelease (for example `2.0.0-rc.5`). `vp outdated` compares against the `latest` dist-tag and misses newer prereleases. For each prerelease pin, run `vp pm view <name> dist-tags --json` and `vp pm view <name> versions --json`. Move to the newest version on the same track (`rc`, `beta`, ...) or to a stable release that is newer. Never move from a prerelease to an older stable version.
3. **pnpm.** `devEngines.packageManager.version` in the root `package.json`. Use the newest pnpm release from `vp pm view pnpm dist-tags --json`. Majors are allowed if `vp install` and `vp run ready` pass.
4. **Node.js.** Keep `engines.node` in `package.json` as the minimum supported version, and only raise it if an upgraded dependency requires a newer Node.js.
5. **GitHub Actions.** Every `uses:` in `.github/workflows/*.yml` is pinned to a full commit SHA with a `# vX.Y.Z` comment. Keep that format. Steps:
   - Find the newest release with `https://api.github.com/repos/<owner>/<repo>/releases/latest`.
   - Resolve its tag to a commit SHA with `https://api.github.com/repos/<owner>/<repo>/commits/<tag>` (the `sha` field).
   - Update the SHA and the comment together. The comment must name the exact tag, since the factory checks that the tag points at the SHA.
   - Read the release notes before a major bump.

Re-pinning actions is the only change the factory commits under `.github/`. Leave everything else there alone, including the `node-version` inputs.

## Release age

pnpm refuses packages published in the last 24 hours (`minimumReleaseAge`). If `vp install` rejects a version for being too new, take the newest version that is old enough, or skip the update and give that as the reason. Do not change the policy.

## How to upgrade

- Batch the patch and minor npm updates: `vp update <names...> --latest -r`, then `vp install`, then `vp run ready`.
- Take majors (npm, pnpm, Node.js, actions) one at a time. Read the changelog or release notes first, upgrade, fix breaking changes in the source, and rerun `vp run ready`.
- If an upgrade cannot be made to pass with reasonable effort, revert just that upgrade and report it as skipped with a concrete reason.

## Verification

`vp run ready` (typegen, `vp check`, build) must pass on the final state.
