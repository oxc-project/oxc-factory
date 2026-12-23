# The oxc onboarding pack

The files oxc needs so that one factory deployment can triage its issues in place of
`oxc-captain`'s bot, and so oxc can delete `.github/workflows/triage.yml`. They are a draft: the
factory never commits to oxc, so a maintainer copies them into a pull request of their own.

## What to copy where

| File here           | Goes to oxc                              | What it is                                                                           |
| ------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------ |
| `triage-skill.md`   | `.agents/skills/factory-triage/SKILL.md` | The triage skill in the factory's format, built from the bot's four step files       |
| `environment.json`  | `.agents/environment.json`               | oxc's toolchain, checks, pull request rules, labels, re-runs, agents and build cache |
| `policy.json`       | `.agents/policy.json`                    | What the factory's own pull requests may change, and what only a person merges       |
| `factory-relay.yml` | `.github/workflows/factory-relay.yml`    | The relay that forwards oxc's issue and pull request events to the factory           |
| `labels.md`         | nothing: create the labels it lists      | The factory's `triage:` labels, and the bot's labels to retire at cutover            |

`triage-skill.md` goes beside the bot's skill, not over it. The bot's action loads the skill named
`triage` from `.agents/skills/triage/`, with a `step` argument, so the shadow week needs both:
`environment.json` sets `"triage": { "skill": "factory-triage" }`, which makes the factory read its
core skill from `.agents/skills/factory-triage/SKILL.md`, and the skill's front matter names it
`factory-triage`, so a tool that finds skills by name never mixes the two up. The bot's
`SKILL.md` and its step files (`reproduce.md`, `diagnose.md`, `verify.md`, `fix.md`) stay where they
are until cutover. The factory runs one investigation instead of four stages, keeps nothing the
agent writes, and hands a confirmed bug to the plan agent; its skill still uses `ast-grep`,
`cargo-insta` and the crate guides.

oxc's other skills need no change: the factory offers every flat `.agents/skills/<name>/SKILL.md`
to its agents, and gives them the root and crate `AGENTS.md` files as they open the crates'
files.

## Apply steps

1. **Copy the four files** into oxc as the table says, in one pull request.
2. **Create the labels** in [`labels.md`](labels.md). The factory creates its nine state labels on
   the first run that writes to GitHub, but not `triage: skip`, and it removes the bot's other
   `triage:` labels from the issues it triages.
3. **Secrets and variable on oxc.** In the repository's settings, or with the GitHub CLI:

   ```bash
   gh secret set FACTORY_WEBHOOK_SECRET -R oxc-project/oxc    # the factory's webhook secret
   gh secret set CF_ACCESS_CLIENT_ID -R oxc-project/oxc        # only if Access fronts the Worker
   gh secret set CF_ACCESS_CLIENT_SECRET -R oxc-project/oxc    # only if Access fronts the Worker
   gh variable set FACTORY_URL -R oxc-project/oxc --body https://factory.<subdomain>.workers.dev
   ```

   `FACTORY_WEBHOOK_SECRET` signs every delivery, so it must be the same secret the factory
   verifies with. The Access pair is the service token of the Access application in front of the
   factory's `/webhook`, `/run` and `/triage` paths; leave both out when the Worker is not behind
   Access. `FACTORY_URL` is the Worker's URL.

4. **Nothing to change in the factory.** No binding lists the repositories the factory serves: it
   serves oxc once the App is installed there (step 5) and `.agents/environment.json` is on oxc's
   default branch (step 1), since oxc-project owns both oxc and the factory's own repository. The
   file's `agents` switches keep bump-deps, rebase and the captain off. The board page already
   serves any oxc-project repository's boards, so each oxc board's link,
   `https://oxc-factory.void.app/plans/oxc-project/oxc/<issue>`, works with no website change.
   The build cache needs a `BUILD_CACHE` R2 bucket on the deployment. Today's deployment binds
   none, so a warm logs `status: "unbound"` and nothing is cached until someone binds one.
5. **The App's permissions on oxc.** Install the `oxc-captain` App on oxc with the permissions it
   has on oxc-factory, and check the ones the factory relies on:
   - **Workflows**: write, so the App may push a branch that touches `.github/workflows/`; the
     factory's own pull requests leave that path alone;
   - **Checks** and **Commit statuses**: read, so the review agent waits for oxc's CI before it
     merges;
   - **Contents**, **Pull requests** and **Issues**: read and write, and **Metadata**: read.
6. **Start in shadow mode.** `environment.json` ships `"triage": { "shadow": true }`. A shadow run
   reads the issue, investigates it and records the run on the website, and writes nothing to
   GitHub: no comment, no label, and not even a failure note. Watch oxc's runs at
   `https://oxc-factory.void.app/agents/triage`, next to the bot's comments on the same
   issues.
7. **Turn writes on** once the shadow week has compared the two, issue by issue, and the factory
   reproduces and fixes at least as many oxc bugs as the bot with pull requests that need no more
   maintainer changes (issue #225's "Done when"). Then, in one pull request:
   - set `"shadow": false` in `.agents/environment.json`, and turn `build`, `plan` and `review` on;
   - delete `.github/workflows/triage.yml` and the `oxc-captain` App's secrets it used;
   - delete the bot's skill (`.agents/skills/triage/` with its step files), and, if you like, move
     the factory's skill there and drop `triage.skill` from `.agents/environment.json`;
   - delete `.agents/skills/triage-bot-pr-writer/`, which is written for the bot's own output;
   - delete the bot's `triage:` labels that the factory does not use, and `triage: failed` if its
     description should be the factory's;
   - keep the bot installed for nothing else, or uninstall it.

The pack adds no runner workflow: the sandbox stays a Cloudflare container, and #236 covers a
GitHub-hosted runner.

## What the config sets, and why

- **Instance `standard-4`, build limit 20 minutes.** t01 measured a cold oxc build on `main` at
  `a3e3ce1a` with `rustc 1.100.1`: the toolchain, Cargo's registry cache and `target/` take
  2.66 GiB, and the whole checkout 2.83 GiB, which is 14.2% of `standard-4`'s 20 GiB disk. Both
  cargo commands take 3 min 24 s, and the whole job 4 min 12 s on a 4 vCPU runner, inside the
  default 8-minute build limit. The pack asks for 20 minutes because the sandbox's setup adds
  rustup, the four prebuilt tools and `pnpm install` to those two cargo commands, and the build
  also archives and uploads the cache. It stays under the deployment's 30-minute cap.
- **Build cache `target/`.** The factory warms the cache only from what the setup leaves in the
  configured paths, so the setup ends with the compile t01 measured:
  `cargo build --locked -p oxlint` and `cargo test --locked --no-run -p oxc_linter`.
  (`cargo install` would not do: it builds in a temporary directory, never in `target/`.) t01
  measured the resulting `target/` at 1.79 GiB, 0.55 GiB of it the dependencies alone, well inside
  the deployment's 20 GiB cache cap. Once the deployment binds a `BUILD_CACHE` bucket, the
  environment build uploads it under the environment's key, which changes with the setup and the
  cache key files (`Cargo.lock` and `pnpm-lock.yaml` by default, plus `rust-toolchain.toml`,
  `Cargo.toml` and `package.json`), and every sandbox start restores it before the agent runs;
  until then the warm logs `status: "unbound"` and every run compiles cold. Cargo's registry and
  git cache (0.16 GiB) live in `~/.cargo`, outside the workspace, so they are not cache paths: the
  warm compile downloads them into the snapshot, which every run restores. A pull request never
  writes the cache: only the environment build, on the default branch, warms it.
- **Toolchain.** The setup installs the toolchain `rust-toolchain.toml` pins, with clippy and
  rustfmt, plus `just`, `cargo-insta`, `cargo-shear` and `ast-grep` (the tools oxc's `AGENTS.md`
  says are installed) as prebuilt binaries through `cargo-binstall`, as oxc's `just init` does,
  with `cargo-shear` at the version `just init` pins, and runs `vp install --frozen-lockfile` for
  the Node.js side that `just fmt` and the napi packages need. `INSTA_REQUIRE_FULL_MATCH=1` makes
  a changed snapshot fail the check instead of being written, as oxc's CI has it.
- **Checks.** `checks.full` runs `just fmt`, then `just lint -p <crate>` and
  `just test -p <crate>` for every crate the change touches, as oxc's `.agents/verification.md`
  asks: a directory under `crates/`, `apps/`, `napi/` or `tasks/` that holds a `Cargo.toml`, by
  the package name that file declares (`napi/parser` is `oxc_parser_napi`, so the directory's
  name would not do). It passes `-p` because `just` runs every recipe from the justfile's
  directory, so changing into the crate's directory first would lint and test the whole
  workspace. It reads `git status`, so it sees new files, and it runs one crate's checks once
  however many of its files changed. `just fmt` formats rather than only checks, so the check
  formats the change; oxc's CI stays the merge gate, and a change that touches no crate gets
  formatting only. A fix round runs the same check, because oxc has no `ready:changed`
  script. The 45-minute limit covers linting and testing a few crates.
- **Pull request rules.** `pull_request.title_pattern` is oxc's own `Check PR Title` rule
  (`.github/workflows/pr.yml`). The factory fits a task's title into a pattern only when it can
  write out the pattern's literal start, and oxc's rule needs a scope that the factory cannot
  choose: a build pull request keeps the task's title, and a maintainer renames it to
  `type(scope): subject` before merge. The factory adds `Closes #<issue>` to the pull request of a
  board's last task, which is every pull request of a triage fix's one-task board. `body_lines`
  adds the AI disclosure oxc's `AGENTS.md` asks for; the run id below it names the run, whose log
  records the model that answered it, which the body cannot fill in.
- **Labels.** `labels.priority_prefix` is `- P` and `labels.area_prefix` is `A-`, so the agent
  picks one of `- P0` to `- P3` and at most three of the `A-*` labels, from the labels oxc already
  has. The skill lists both families and their meanings.
- **Re-runs.** `triage.rerun.any_comment` is on, as the bot had it: any person's new comment on
  an open issue re-runs triage, and the agent judges whether it adds anything that could change
  the report. `/triage` from someone who can push still re-runs it, and so does the author's reply
  on `triage: needs info`. After three failed runs in a row, comments start no more runs.
- **Fast path.** `triage.fast_path` is on: an unassigned, reproduced, confidently diagnosed bug's
  board is approved by the hand-off itself, so the build starts with no `plan: approved` wait.
  `triage.fast_path_paths` holds it to `crates/oxc_linter/**` and `apps/oxlint/**`, and
  `triage.fast_path_max_open` caps the unfinished fast-path boards at 5. The area starts narrow:
  oxc widens it only when another area proves itself there. A person still merges the pull request,
  and an assigned bug is still the assignee's.
- **A writer's own feature request stays quiet.** `triage.comment_on_writer_features` and
  `triage.assign_owners` are off. When someone who can push to oxc files a feature request, triage
  adds its labels and posts no comment: its report goes to the run's page on the website
  (`https://oxc-factory.void.app/agents/triage`), and the `A-*` area labels it picks sort the issue
  to the maintainers who own that area. A `/triage` from someone who can push still comments, and so
  does a run that needs information, with its questions. Nobody is assigned, and the report says a
  maintainer decides.
- **Agents.** Only `triage` is on during the shadow week: `build`, `plan` and `review` are off
  until step 7, so nothing but the shadow investigation runs on oxc, and a `plan:` label or a pull
  request there starts no run. `bump-deps` stays off (oxc has Renovate), and so do `rebase`,
  `captain` and `self_filing`. That switch would let the factory open only oxc's own
  `main:red`, `env:broken` and `idle` issues, since the factory's own failures file in the
  factory's own repository whatever it says. `review.scope` is `factory`, so once review is on
  it handles only the factory's own pull requests and never a maintainer's.
- **`formatter_bots`.** `autofix-ci[bot]` pushes `just fmt` commits to pull request branches; its
  commits do not refuse a fix round on a build branch, while a person's still do.
- **`policy.json`.** bump-deps may not change oxc's source (it is off, but a deployment that
  turned it on would be limited to the manifests and `pnpm-lock.yaml`: `triage_forbidden` bars it
  from `Cargo.lock`, `rust-toolchain.toml` and `.cargo/` too), and a planned task may not change
  `Cargo.lock`, `rust-toolchain.toml` or `.cargo/`, because oxc's fixes do not change dependencies
  and Renovate owns them. `auto_merge` lists nothing, so a person merges every pull request the
  factory opens, as oxc's "Out of scope" says.

## What this pack does not do

- It does not delete `triage.yml`, retire the bot's labels or turn writes on: that is step 7.
- It does not add a runner workflow or a second deployment.
- It does not replace Renovate, autofix.ci or oxc's labeler, and it merges nothing without a
  person.
- It does not set GitHub issue types, which the bot set to `Bug`, `Feature` or `Task`; oxc's
  maintainers may keep setting them by hand.
