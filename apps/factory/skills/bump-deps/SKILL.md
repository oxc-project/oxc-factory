---
name: bump-deps
description: Keep a repository's dependencies and toolchain pins up to date. Use when you upgrade the packages a repository depends on, its package manager or runtime version pins, or the actions its workflows use.
---

# Upgrading dependencies

This is the factory's default dependency upgrade skill. A repository can replace it with its own skill, which names its package manager, its commands and its rules.

The goal of a run is one pull request that moves everything below to its newest version, while the repository's checks still pass.

## What to read first

- The repository's own instructions for contributors and agents, when it has them: a file such as `AGENTS.md`, `CONTRIBUTING.md` or the README's development section. They name the package manager, the commands that check a change, and where shared versions live.
- The manifests and the lockfile at the root and in each workspace package, so you know every place that holds a version.

## What to check

Check every place that holds a version, not only the direct dependencies:

1. **Packages** in every workspace package, not only the root. When the repository keeps shared versions in one place, change them there, not in each package.
2. **Prerelease pins.** A pin to a prerelease is compared only with the stable release by most outdated checks. Look at the package's published versions, and move to the newest version on the same track, or to a newer stable release. Never move from a prerelease to an older stable release.
3. **The package manager's version**, when the repository pins one.
4. **The runtime's minimum version**: keep it the minimum. Raise it only when an upgraded dependency needs a newer runtime.
5. **Workflow actions** pinned to a commit: keep the pin format. Find the newest release, resolve its tag to the commit, and change the commit and the tag comment together. The comment must name the exact tag that points at that commit.

The prompt lists what the factory never commits. Change nothing else under the workflows folder than re-pinned actions.

## How to upgrade

- Do patch and minor updates together, then install and run the repository's checks.
- Do major upgrades one at a time. Read the changelog or release notes first, fix the breaking changes in the source, and run the checks again. Link the release notes in the report.
- If the package manager refuses a version because it is too new for the repository's release-age policy, take the newest version that is old enough, or skip it and say so. Do not change the policy.
- If you cannot make an upgrade pass with reasonable effort, undo only that upgrade and report it as skipped, with a concrete reason.

## Checking the change

The repository's full checks (format, lint, types, tests and build) must pass on the final state.

## Your report

Write in simple English. List what moved, from which version to which, what you skipped and why, and the checks you ran with their results.
