# The oxc onboarding pack

The files oxc needs so that one factory deployment can triage its issues in shadow mode beside
`oxc-captain`'s bot, and later in its place, so oxc can delete `.github/workflows/triage.yml`. They
are a draft: the factory never commits to oxc, so a maintainer copies them into a pull request of
their own.

## What to copy where

| File here          | Goes to oxc                              | What it is                                                                     |
| ------------------ | ---------------------------------------- | ------------------------------------------------------------------------------ |
| `triage-skill.md`  | `.agents/skills/factory-triage/SKILL.md` | The triage skill in the factory's format, built from the bot's four step files |
| `environment.json` | `.agents/environment.json`               | oxc's toolchain, instance, labels and agent switches: shadow triage alone      |

That is all oxc needs. Events reach the factory through the App's own webhook, which covers every
repository the App is installed on: no workflow, secret or variable goes on oxc.

`triage-skill.md` goes beside the bot's skill, not over it. The bot's action loads the skill named
`triage` from `.agents/skills/triage/`, with a `step` argument, so the shadow week needs both:
`environment.json` sets `"triage": { "skill": "factory-triage" }`, which makes the factory read its
core skill from `.agents/skills/factory-triage/SKILL.md`, and the skill's front matter names it
`factory-triage`, so a tool that finds skills by name never mixes the two up. The bot's
`SKILL.md` and its step files (`reproduce.md`, `diagnose.md`, `verify.md`, `fix.md`) stay where they
are until cutover. The factory runs one investigation instead of four stages, keeps nothing the
agent writes, and its skill still uses `ast-grep`, `cargo-insta` and the crate guides.

oxc's other skills need no change: the factory offers every flat `.agents/skills/<name>/SKILL.md`
to its agents, and gives them the root and crate `AGENTS.md` files as they open the crates'
files.

## Steps

1. **The App on oxc.** `oxc-captain` is already installed on oxc, for the old bot, and the factory
   acts as that App. Check that the installation includes oxc and grants what triage reads:
   **Contents**, **Issues** and **Pull requests**, and **Metadata**. The App's webhook is set once,
   on the App, for every repository it is installed on (step 4 of the factory's
   [Deploy](../../../README.md#deploy)), so oxc needs nothing for its events to arrive. Nothing
   changes in the factory either: no binding lists the repositories it serves, and it serves oxc
   once `.agents/environment.json` is on oxc's default branch, since oxc-project owns both oxc and
   the factory's own repository.
2. **Copy the two files** into oxc as the table says, in one pull request. Once it merges, the
   factory serves oxc with triage alone on: the file's `agents` switches keep `build`,
   `bump-deps`, `captain`, `plan`, `rebase` and `review` off, and self-filing is off by default.
3. **The shadow week.** `"triage": { "shadow": true }` makes every triage run read the issue,
   investigate it and record the run on the website, and write nothing to GitHub: no comment, no
   label, no hand-off, and not even a failure note. Watch oxc's runs at
   `https://oxc-factory.void.app/agents/triage`, next to the bot's comments on the same issues.
   A new or reopened issue and a writer's `/triage` start a run, and so does the author's reply on
   an issue labeled `triage: needs info`, since the file sets no `triage.rerun`.
4. **Cutover**, once the shadow week has compared the two, issue by issue, and the factory
   reproduces and fixes at least as many oxc bugs as the bot with pull requests that need no more
   maintainer changes (issue #225's "Done when"). Then, in one pull request:
   - set `"shadow": false` in `.agents/environment.json`, turn `build`, `plan` and `review` on,
     and add what writes need ([environments](../../agents/environments.md)): `checks`,
     `pull_request` (oxc's title rule, and the AI disclosure its `AGENTS.md` asks for),
     `formatter_bots`, `review.scope: "factory"`, and `build_cache` once the deployment binds a
     `BUILD_CACHE` bucket;
   - add an `.agents/policy.json` if oxc wants to keep paths out of the factory's own pull
     requests ([policy](../../agents/policy.md));
   - create the labels in [`labels.md`](labels.md): the factory creates its state labels on the
     first run that writes to GitHub, but not `triage: skip`;
   - delete `.github/workflows/triage.yml` and the secrets only it used;
   - delete the bot's skill (`.agents/skills/triage/` with its step files), and, if you like, move
     the factory's skill there and drop `triage.skill` from `.agents/environment.json`;
   - delete `.agents/skills/triage-bot-pr-writer/`, which is written for the bot's own output;
   - delete the bot's `triage:` labels that the factory does not use.

The pack adds no runner workflow: the sandbox stays a Cloudflare container.

## What the config sets, and why

- **Instance `standard-4`, build limit 20 minutes.** t01 measured a cold oxc build on `main` at
  `a3e3ce1a` with `rustc 1.100.1`: the toolchain, Cargo's registry cache and `target/` take
  2.66 GiB, and the whole checkout 2.83 GiB, which is 14.2% of `standard-4`'s 20 GiB disk. Both
  cargo commands take 3 min 24 s, and the whole job 4 min 12 s on a 4 vCPU runner, inside the
  default 8-minute build limit. The pack asks for 20 minutes because the sandbox's setup adds
  rustup, the four prebuilt tools and `pnpm install` to those two cargo commands. It stays under
  the deployment's 30-minute cap.
- **The warm compile.** The setup ends with the compile t01 measured,
  `cargo build --locked -p oxlint` and `cargo test --locked --no-run -p oxc_linter`, whose
  `target/` t01 measured at 1.79 GiB. With no `build_cache` in the file, nothing goes to R2:
  `target/` stays in the sandbox's snapshot with the rest of the setup, which every run restores.
  The factory rebuilds the snapshot when the setup, `env` or a cache key file changes
  (`rust-toolchain.toml`, `Cargo.toml` and `package.json`, beside the lockfiles it always
  watches), and every week.
- **Toolchain.** The setup installs the toolchain `rust-toolchain.toml` pins, with clippy and
  rustfmt, plus `just`, `cargo-insta`, `cargo-shear` and `ast-grep` (the tools oxc's `AGENTS.md`
  says are installed) as prebuilt binaries through `cargo-binstall`, as oxc's `just init` does,
  with `cargo-shear` at the version `just init` pins, and runs `vp install --frozen-lockfile` for
  the Node.js side. `INSTA_REQUIRE_FULL_MATCH=1` makes a changed snapshot fail instead of being
  written, as oxc's CI has it.
- **Labels.** `labels.priority_prefix` is `- P` and `labels.area_prefix` is `A-`, so the agent
  picks one of `- P0` to `- P3` and at most three of the `A-*` labels, from the labels oxc already
  has. The skill lists both families and their meanings. In shadow mode the choice shows only in
  the run's report.
- **Agents.** Only triage is on, in shadow mode: a `plan:` label, a pull request or a mention of
  the captain on oxc starts no run.

## What this pack does not do

- It does not delete `triage.yml`, retire the bot's labels or turn writes on: that is the
  cutover.
- It adds no workflow, secret or runner, and no second deployment.
- It does not replace Renovate, autofix.ci or oxc's labeler, and it merges nothing.
- It does not set GitHub issue types, which the bot set to `Bug`, `Feature` or `Task`; oxc's
  maintainers may keep setting them by hand.
