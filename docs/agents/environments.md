# Repository environments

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
