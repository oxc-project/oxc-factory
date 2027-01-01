# oxc-factory

An autonomous software factory for open source projects on GitHub. It triages issues, plans, builds, verifies, reviews and merges, and it looks for work itself. How much it may do alone is a setting.

It is one Cloudflare Worker. Nothing in it is public: it polls GitHub once a minute, and its website is behind Cloudflare Access.

## How work flows

issue → triage → plan, if large → acceptance checks → build → CI → verify → review → merge → watch the default branch

- **Bugs** go ahead once the factory has reproduced them, whoever reported them.
- **Features** go ahead if `.agents/goals.md` asks for them. Otherwise a maintainer comments `/approve`.
- **Pull requests from people** are reviewed, and merged only when a maintainer comments `/merge`.
- If the default branch breaks after a factory merge, the factory reverts it and stops merging alone.

## Settings

Each repository has a settings page: [the one for this repository](https://factory.bchen-individual-account.workers.dev/oxc-project/oxc-factory/settings). Anyone Cloudflare Access lets in can read it. Only the emails in `FACTORY_ADMINS` can save.

| Setting                              | What it does                                                                    | At first                |
| ------------------------------------ | ------------------------------------------------------------------------------- | ----------------------- |
| Level                                | How much the factory may do. See below                                          | 0 Observe               |
| Pause                                | Start nothing, write nothing                                                    | Off                     |
| Bug fixes, Features, Chores          | What the factory may merge alone at level 3. See below                          | Low-risk paths          |
| Low-risk paths                       | The files that the "low-risk paths" rule covers                                 | `docs/**` and `**/*.md` |
| Runs at once                         | How many agents may work at the same time                                       | 4                       |
| Budget per day                       | No new run starts once the day's runs cost this much. A day starts at 00:00 UTC | $25                     |
| Look for work nobody reported        | The scout opens issues for what it finds, at most 5 at a time                   | On                      |
| Review pull requests from other bots | Off means only people's pull requests and its own are reviewed                  | Off                     |
| Models                               | One to build and resolve conflicts, and a different one for everything else     | See the page            |

### Level

| Level     | The factory may                                       |
| --------- | ----------------------------------------------------- |
| 0 Observe | Run and record. It writes nothing to GitHub.          |
| 1 Advise  | Also comment, label and review.                       |
| 2 Propose | Also open pull requests. A person merges.             |
| 3 Merge   | Also merge its own pull requests, by the rules below. |

The factory lowers itself from 3 to 2 when one of its merges breaks the default branch, or when 5 runs in a row fail. An admin raises it again.

### What merges alone

At level 3, there is one rule for bug fixes, one for features and one for chores (docs, tests, dependencies, cleanup):

- **A person merges**
- **Merge inside the low-risk paths**
- **Merge whatever passes the proof**: CI and the review pass. Bug fixes and features must also pass the hidden acceptance checks, and a bug fix needs a test that fails without it and passes with it

Whatever the settings say, a person merges changes to `.github/`, `.agents/`, any `AGENTS.md` or `CLAUDE.md`, and the paths a repository protects in `.agents/factory.json`. The factory cannot push to `.github/` at all, and it never publishes a release.

## Commands

Write one at the start of a comment. All need write access to the repository.

| Command       | What it does                                        |
| ------------- | --------------------------------------------------- |
| `/triage`     | Triage the issue again, or for the first time       |
| `/approve`    | Go ahead with this issue                            |
| `/stop`       | Stop the work                                       |
| `/retry`      | Try again after the factory gave up                 |
| `/review`     | Review the pull request again                       |
| `/fix <what>` | Change the factory's pull request                   |
| `/merge`      | Merge this commit once it is reviewed and CI passes |

`/merge` covers the commit the factory had already seen when you wrote it. If someone pushed since, it asks you to name the commit: `/merge <sha>`.

`@oxc-factory <anything>` asks the captain. It can stop, repeat or change work in that thread, but never approve or merge.

## Add a repository

1. Install the GitHub App on it. Contents, Issues and Pull requests: write. Checks, Commit statuses, Actions and Metadata: read.
2. Add `.agents/factory.json` (see `src/core/config.ts`) and `.agents/goals.md` to its default branch.
3. Add it to `REPOS` in `cloudflare.config.ts` and deploy.
4. Raise its level on its [settings page](#settings) when you trust what you see.

Issues opened before that stay alone until someone comments `/triage`.

## Deploy

A push to `main` deploys. The workflow needs these Actions secrets:

| Secret                    | What it is                                                            |
| ------------------------- | --------------------------------------------------------------------- |
| `CLOUDFLARE_API_TOKEN`    | Deploys to the account it belongs to                                  |
| `AI_GATEWAY_ACCOUNT_ID`   | The Cloudflare account that runs and pays for the models              |
| `AI_GATEWAY_API_TOKEN`    | A token for that account with Workers AI: Read. Used for nothing else |
| `FACTORY_APP_ID`          | The GitHub App                                                        |
| `FACTORY_APP_PRIVATE_KEY` | Its private key                                                       |
| `FACTORY_ADMINS`          | Emails that may save settings, separated by spaces or commas          |

`ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` in `cloudflare.config.ts` name the Access application in front of the Worker.

## Develop

```sh
vp install
vp run ready # everything CI runs
```

[docs/design.md](docs/design.md) explains how it works and why.
