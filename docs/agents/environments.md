# Repository environments

A repository can define its own config in `.agents/environment.json`, so its runs skip most of their setup and behave as the repository needs. Commit the file:

```json
{
  "setup": "vp install --frozen-lockfile",
  "env": { "NODE_OPTIONS": "--max-old-space-size=4096" },
  "cache_key_files": ["package.json", "pnpm-workspace.yaml"],
  "checks": { "full": { "command": "vp run ready", "timeout_ms": 1800000 } },
  "labels": { "priority_prefix": "- P", "area_prefix": "A-" }
}
```

The factory reads the file from the default branch's head through the GitHub API. It never reads it from a pull request, so a pull request cannot change the environment it is reviewed in.

## The sandbox

- `setup` is a bash script. It runs with `set -e` in the workspace, on the default branch's commit.
- `env` holds non-secret variables for the setup and for every later command in the sandbox. The factory refuses names it sets itself (`PATH`, `CI`, `GIT_*`, ...) and names that look like credentials.
- `cache_key_files` lists the files that the setup's result depends on, besides the common lockfiles, which always count. You do not need to list them.

The first run clones that commit into a fresh sandbox, runs `setup`, and takes a snapshot of the sandbox. Later runs of the same agent on the repository restore the snapshot, fetch the default branch's head (and the pull request's head, for review), and run `vp install`. This installs only what changed. On Void every agent shares the repository's one environment snapshot, and a new one replaces the old.

The factory rebuilds the snapshot when the setup, `env`, the contents of a cache key file or the sandbox tools change, and every week. The build, setup included, must finish within the repository's `build_timeout_ms`: 8 minutes, unless the file asks for more, and never past the deployment's `FACTORY_MAX_BUILD_MS`. If the build fails or runs out of time, the run goes on with a fresh clone, as if the file did not exist (`env` included). The factory does not retry that build for an hour, or for a day after two failures in a row, unless its inputs change. A build that succeeds resets the count. The factory ignores an invalid file and logs `environment-invalid`. It logs a file that it cannot read as `environment-read-failed`. Each run logs how long its prepare phases took as `prepare-phases`.

The setup is trusted as much as the default branch it comes from. It runs as root, so it, or a dependency it installs, can change anything in the snapshot, including git and its TLS stack, `/etc/ld.so.preload`, `/etc/hosts` and PATH. Later runs restore that snapshot and fetch into it with a token. The token can only read that repository, and the factory revokes it when the prepare step ends. So a compromised setup can at most read the same repository during that step. A Claude Code cloud environment gives its setup script the same trust. A repository whose default branch is not trusted should not define an environment.

A restored run keeps the files that the setup left behind and that git ignores, as a CI cache would. These are installed dependencies and build caches. They also include build outputs from the snapshot's older commit, which stay stale unless the run's own scripts rebuild them. A setup should install, not build. The factory removes the git config and hooks that the setup added (a `core.hooksPath` from a `prepare` script, for example) before it takes the snapshot.

## The config keys

Every key but `setup` is optional, and a key the file leaves out keeps the factory's own value.

The file is also what makes the factory serve a repository at all. It serves one when its owner is the owner of the factory's own repository (`FACTORY_REPO`), it is public, the App is installed on it, and its default branch has a valid file; no binding lists the repositories. A repository with no file, or an invalid one, has every agent off: its deliveries start nothing (`webhook-not-served`, with the reason `no-config` or `invalid-config`), the crons' loops leave it out, and a run already going reads every switch off. A config the factory cannot read for a GitHub failure is neither: the webhook answers 503, so the delivery fails where a person sees it and can re-run or redeliver it, and a run's step retries.

| Key                          | What it sets                                                                                                                                                                                                                                                                                                                                                                                                                | Default                            |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| `instance`                   | The sandbox's instance, on the container backend: a named Cloudflare size (`lite`, `basic`, `standard-1` to `standard-4`), or `vcpu`, `memory_mib` and `disk_mb`. An ask above the deployment's `FACTORY_MAX_INSTANCE` runs at the cap. On Void every sandbox is the project's one instance type, `standard-4`, whatever the file asks.                                                                                     | `standard-2`                       |
| `build_timeout_ms`           | The longest environment build, in ms. Cut to the deployment's `FACTORY_MAX_BUILD_MS`.                                                                                                                                                                                                                                                                                                                                       | 8 minutes                          |
| `sandbox.backend`            | Where the sandbox runs: `container` (the deployment's own managed sandbox: the Void platform's sandbox on Void, a Cloudflare container elsewhere), or `runner` (the repository's own GitHub-hosted runner). A deployment allows the container alone unless its `FACTORY_SANDBOX_BACKENDS` names more; a backend it does not allow fails the run with a fixed reason. See [Where the sandbox runs](#where-the-sandbox-runs). | `container`                        |
| `sandbox.max_jobs`           | The most runner jobs the repository's runs hold at once, on the runner backend.                                                                                                                                                                                                                                                                                                                                             | 4                                  |
| `sandbox.start_timeout_ms`   | The longest a sandbox may take to start, in ms, on the runner backend.                                                                                                                                                                                                                                                                                                                                                      | 10 minutes                         |
| `checks.full`                | The check a build runs, as `command` and `timeout_ms`.                                                                                                                                                                                                                                                                                                                                                                      | `vp run ready`, 30 minutes         |
| `checks.fix`                 | The check a fix round runs instead, as `command` and `timeout_ms`. The default runs only when the repository's root `package.json` defines its `ready:changed` script; a command the file sets runs as it is.                                                                                                                                                                                                               | `vp run ready:changed`, 30 minutes |
| `build_cache.paths`          | The paths the deployment keeps warm between runs, such as `node_modules/`, at most 16. Container backend only. See [The build cache](#the-build-cache).                                                                                                                                                                                                                                                                     | none                               |
| `build_cache.key_files`      | Parses, but nothing reads it yet: the cache is keyed by the environment's own key.                                                                                                                                                                                                                                                                                                                                          | none                               |
| `formatter_bots`             | Logins of bots whose commits a build or bump-deps branch tolerates beside the App's, such as `autofix-ci[bot]`, at most 16. A person's commit still refuses a fix round.                                                                                                                                                                                                                                                    | none                               |
| `pull_request.title_pattern` | A regular expression the factory's pull request title must match. The factory fits the task's title into it: a title that matches is used as it is, else the pattern's literal prefix goes before it.                                                                                                                                                                                                                       | none: the task's title             |
| `pull_request.body_lines`    | Lines the factory's pull request body must hold, added as written, such as a closing keyword or an AI disclosure, at most 16.                                                                                                                                                                                                                                                                                               | none                               |
| `labels.priority_prefix`     | The prefix of the repository's priority labels, such as `- P`. Triage picks one for an issue.                                                                                                                                                                                                                                                                                                                               | none                               |
| `labels.area_prefix`         | The prefix of the repository's area labels, such as `A-`. Triage picks at most three.                                                                                                                                                                                                                                                                                                                                       | none                               |
| `triage.rerun.commands`      | The comments that re-run triage, in place of `/triage`, at most 8. Each still needs someone who can push.                                                                                                                                                                                                                                                                                                                   | `/triage`                          |
| `triage.rerun.author_reply`  | Whether the author's reply on an issue labeled `triage: needs info` re-runs triage.                                                                                                                                                                                                                                                                                                                                         | `true`                             |
| `triage.rerun.any_comment`   | Whether any person's comment on an open issue re-runs triage. The agent then judges whether the comment changes anything.                                                                                                                                                                                                                                                                                                   | `false`                            |
| `triage.fast_path`           | Whether the hand-off of a confirmed, unassigned bug approves its own one-task board, so the build starts with no writer's `plan: approved`. See [triage](triage.md#the-bug-fast-path).                                                                                                                                                                                                                                      | `false`                            |
| `triage.shadow`              | Whether triage only investigates and records: such a run writes nothing to GitHub. See [triage](triage.md#shadow-mode).                                                                                                                                                                                                                                                                                                     | `false`                            |
| `triage.skill`               | The folder under `.agents/skills/` whose `SKILL.md` is the triage agent's core skill. Name another folder, such as `factory-triage`, when `triage` belongs to another tool, like a bot you compare in shadow mode. It may not be another agent's folder or `shared`. See [triage](triage.md#beside-another-bot).                                                                                                            | `triage`                           |
| `agents`                     | Which agents act on the repository: `triage`, `review`, `plan`, `rebase`, `captain` and `bump-deps` turn that agent's deliveries or its weekly upgrade off, and `self_filing` turns the factory's own issue filing on. `build` parses, but nothing reads it yet: a board builds while the deployment binds `BUILD_AGENT`.                                                                                                   | all on; `self_filing` off          |
| `self_filing_max_per_day`    | The most issues the factory may file itself for the repository in a day, besides the 2 it keeps for `main:red` and a stuck run. It only lowers the deployment's `FACTORY_MAX_FILED_PER_DAY`.                                                                                                                                                                                                                                | 5                                  |
| `review.scope`               | What review handles: `all` reviews every pull request; `factory` starts a review only on the factory's own pull requests, and leaves a person's alone, unless a hand-over reaches it. See [review](review.md#scope).                                                                                                                                                                                                        | `all`                              |

A file may hold only these keys. One the schema does not name is an invalid file, which the factory logs as `environment-invalid` and treats as no file at all: every agent off.

## The caps

A deployment caps what a repository may ask for, from its bindings (`apps/agents/void.config.ts`), so one deployment serves repositories with very different needs. The bindings are in [README's Configuration section](../../README.md#configuration).

| Binding                     | What it caps                                                                                                        | Default      |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------ |
| `FACTORY_MAX_INSTANCE`      | The sandbox's instance. An ask above the cap runs at the cap.                                                       | `standard-4` |
| `FACTORY_MAX_BUILD_MS`      | The environment build's time limit. A higher ask is cut to the cap, and the cap to 45 minutes.                      | 30 minutes   |
| `FACTORY_MAX_CACHE_BYTES`   | The build cache's archive, per repository. A larger one is not stored.                                              | 20 GiB       |
| `FACTORY_MAX_FILED_PER_DAY` | The issues the factory may file itself in a day. `self_filing_max_per_day` only lowers it.                          | 5            |
| `FACTORY_SANDBOX_BACKENDS`  | The sandbox backends a repository may ask for, comma separated. Absent, empty or invalid allows the container only. | `container`  |

A binding that is absent or invalid falls back to the code default.

## Self filing

`agents.self_filing` turns the factory's own issue filing on for the repository, and `self_filing_max_per_day` caps the issues it files there in a day. The switch is off by default, and the cap defaults to 5, from 1 to 20. The deployment's `FACTORY_MAX_FILED_PER_DAY` caps every repository's day, and the repository's key only lowers it. Two more issues a day are kept for `main:red` and a stuck run, which no other kind can spend.

The limits of what gets filed are the factory's own, and a repository cannot change them:

- an idle App pull request: 24 hours with no push, review or comment by a person (`IDLE_MS` in `src/sweep/idle.ts`);
- a command with no answer: 2 hours past its run's own timeouts (`COMMAND_GRACE_MS` in `src/filing/command.ts`);
- a stuck run: past its stage's own step timeout, plus the wait a turn may take on a transient model error (`stageLimits()` in `src/sweep/stuck.ts`).

Turn `agents.self_filing` on only after the deployment that carries the sweep is live: the `sweep` Workflow and its `0 * * * *` cron (#237's t07, the sweep's own task), with the deployment's `FACTORY_CRONS` set to `on`. Nothing releases a hold before the sweep, so a repository that turns filing on with no sweep holds its new builds for good. [Self-filing and the sweep](self-filing.md) has the rest: the label, the kinds, the cap, the hold and the sweep.

## The build cache

A deployment that binds an R2 bucket as `BUILD_CACHE` keeps the paths a repository's `build_cache.paths` names warm between runs. It works on the container backend only:

- The environment build archives those paths after the setup, once per environment key, and uploads the archive to the bucket, under `build-cache/<repo>/<key>.tar.gz`. It then removes them from the workspace, so they never enter a snapshot.
- Every sandbox start restores the archive into the workspace before the agent runs. A restore crosses the sandbox boundary in parts, so an archive larger than a Worker's memory still moves.
- An archive larger than `FACTORY_MAX_CACHE_BYTES` is not stored. A failed or missing upload, or a failed or missing restore, is logged and the run goes on without the cache: nothing here fails a run.

This factory binds no bucket, so it warms and restores nothing, and `build-cache-warm` logs `status: "unbound"`. The paths only stay out of the snapshot.

## Where the sandbox runs

The `sandbox` key says where an agent's sandbox runs, and what a runner may use:

```json
{ "sandbox": { "backend": "runner", "max_jobs": 4, "start_timeout_ms": 600000 } }
```

- `backend` is `container` (the default, the deployment's own managed sandbox: the Void platform's sandbox on Void, a Cloudflare container elsewhere) or `runner`, the repository's own GitHub-hosted runner. A deployment allows the runner only when its `FACTORY_SANDBOX_BACKENDS` binding lists it, which a Void deployment cannot (the platform refuses the rate limiter the runner's `/sandbox` route needs), and an ask the deployment does not allow fails the run with a fixed reason (`sandboxRefusal()` in `src/environment.ts`).
- `max_jobs` is how many runner jobs the repository's runs hold at once, for every agent together: 1 to 8, default 4. A start beyond it waits for a slot, which the run takes before it dispatches anything.
- `start_timeout_ms` is how long a dispatched runner job may take to connect back to the factory: 1 minute to 45, default 10 minutes. A job that connects later is cancelled, and its run ends as a lost sandbox.

On a runner, `setup` is unused: the sandbox workflow's own setup steps take its place, so every job starts from the runner's image, with no snapshot to restore and none to build. `env` still applies to every command, and `cache_key_files` changes nothing. `instance` and `build_cache` keep their meaning for the container only. The README's Deploy step 8 lists what a repository sets up for the runner, and the checklist a person runs before a deployment allows it.

## Which keys a run reads

The factory reads every key above on the run that needs it. It also keeps a list of the keys it reads in its own right (`READ_CONFIG_KEYS` in `src/environment.ts`), and a run logs one warning, `environment-unread-keys`, naming each key the file sets that this list leaves out: `sandbox`, `build_cache`, `agents`, `self_filing_max_per_day` and `review`. Each of them changes a run today (the sandbox backend, the cache, the agent switches, the filing budget and the review's scope), but the list has not caught up, so a file that sets one gets the warning anyway. A file holding only `setup`, `env` and `cache_key_files` logs none.

The file is under `.agents/`, which neither triage nor bump-deps may change.
