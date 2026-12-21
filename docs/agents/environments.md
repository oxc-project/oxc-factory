# Repository environments

A repository can define its sandbox environment, so runs skip most of their setup. Commit `.agents/environment.json`:

```json
{
  "setup": "vp install --frozen-lockfile",
  "env": { "NODE_OPTIONS": "--max-old-space-size=4096" },
  "cache_key_files": ["package.json", "pnpm-workspace.yaml"]
}
```

- `setup` is a bash script. It runs with `set -e` in the workspace.
- `env` holds non-secret variables for the setup and for every later command in the sandbox. The factory refuses names it sets itself (`PATH`, `CI`, `GIT_*`, ...) and names that look like credentials.
- `cache_key_files` lists the files that the setup's result depends on. The common lockfiles always count too; you do not need to list them.

Beyond these three keys, the file may also set the repository's config keys: `instance`, `build_timeout_ms`, `sandbox`, `checks`, `build_cache`, `formatter_bots`, `pull_request`, `labels`, `triage`, `agents`, `self_filing_max_per_day` and `review`. Each one parses, and a key the file leaves out keeps the factory's own value. The factory reads `instance`, `build_timeout_ms`, `checks`, `formatter_bots`, `pull_request`, `labels` and `triage` on a run today, and the sandbox reads `build_cache`: it stores and restores the `paths` that key names, but only on a deployment that binds a `BUILD_CACHE` R2 bucket. This factory binds none (it provisions nothing outside Void), so it warms and restores nothing and only keeps those paths out of the snapshot (`build-cache-warm` logs `status: "unbound"`). Of `agents`, the factory reads `self_filing` and `bump-deps` (the weekly dependency upgrade's `read-config` step skips a repository that turns it off), and no other switch yet. No run reads `self_filing_max_per_day` or `review` yet. A run logs one warning, `environment-unread-keys`, naming each key the file sets that the factory's read list still leaves out: `sandbox`, `build_cache`, `agents`, `self_filing_max_per_day` and `review`. The list lags the code in two places: the sandbox uses `sandbox` and `build_cache`, yet the warning names both keys. So a key that looks live but changes nothing says so in the run's log. A file holding only `setup`, `env` and `cache_key_files` logs none.

## Where the sandbox runs

The `sandbox` key says where an agent's sandbox runs, and what a runner may use:

```json
{ "sandbox": { "backend": "runner", "max_jobs": 4, "start_timeout_ms": 600000 } }
```

- `backend` is `container` (the default, a Cloudflare container) or `runner`, the repository's own GitHub-hosted runner. A deployment allows the runner only when its `FACTORY_SANDBOX_BACKENDS` binding lists it, and an ask the deployment does not allow fails the run with a fixed reason (`sandboxRefusal()` in `src/environment.ts`).
- `max_jobs` is how many runner jobs the repository's runs hold at once, for every agent together: 1 to 8, default 4. A start beyond it waits for a slot, which the run takes before it dispatches anything.
- `start_timeout_ms` is how long a dispatched runner job may take to connect back to the factory: 1 minute to 45, default 10 minutes. A job that connects later is cancelled, and its run ends as a lost sandbox.

On a runner, `setup` is unused: the sandbox workflow's own setup steps take its place, so every job starts from the runner's image, with no snapshot to restore and none to build. `env` still applies to every command, and `cache_key_files` changes nothing. `instance` and `build_cache` keep their meaning for the container only. The README's Deploy step 8 lists what a repository sets up for the runner, and the checklist a person runs before a deployment allows it.

The factory reads the file from the default branch's head through the GitHub API. It never reads it from a pull request, so a pull request cannot change the environment it is reviewed in. The first run clones that commit into a fresh sandbox, runs `setup`, and takes a snapshot of the sandbox. Later runs of the same agent on the repository restore the snapshot, fetch the default branch's head (and the pull request's head, for review), and run `vp install`. This installs only what changed.

The factory rebuilds the snapshot when the setup, `env`, the contents of a cache key file or the sandbox tools change, and every week. The build, setup included, must finish within 8 minutes. If the build fails or runs out of time, the run goes on with a fresh clone, as if the file did not exist (`env` included). The factory does not retry that build for an hour, or for a day after two failures in a row, unless its inputs change. A build that succeeds resets the count. The factory ignores an invalid file and logs `environment-invalid`. It logs a file that it cannot read as `environment-read-failed`. Each run logs how long its prepare phases took as `prepare-phases`.

The setup is trusted as much as the default branch it comes from. It runs as root, so it, or a dependency it installs, can change anything in the snapshot, including git and its TLS stack, `/etc/ld.so.preload`, `/etc/hosts` and PATH. Later runs restore that snapshot and fetch into it with a token. The token can only read that repository, and the factory revokes it when the prepare step ends. So a compromised setup can at most read the same repository during that step. A Claude Code cloud environment gives its setup script the same trust. A repository whose default branch is not trusted should not define an environment.

A restored run keeps the files that the setup left behind and that git ignores, as a CI cache would. These are installed dependencies and build caches. They also include build outputs from the snapshot's older commit, which stay stale unless the run's own scripts rebuild them. A setup should install, not build. The factory removes the git config and hooks that the setup added (a `core.hooksPath` from a `prepare` script, for example) before it takes the snapshot.

The file is under `.agents/`, which neither triage nor bump-deps may change.
