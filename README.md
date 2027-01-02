# oxc-factory

An autonomous software factory for open source projects on GitHub. It triages issues, plans, builds, verifies, reviews and merges, and it looks for work itself. How much it may do alone is a setting.

It is one Cloudflare Worker. Nothing in it is public: it polls GitHub once a minute, and its website is behind Cloudflare Access.

## How work flows

issue → triage → plan, if large → acceptance checks → build → CI → verify → review → merge → watch the default branch

- **Bugs** go ahead once the factory has reproduced them, whoever reported them.
- **Features and chores** go ahead if `.agents/goals.md` asks for them. Otherwise a maintainer comments `/approve`.
- **Pull requests from people** are reviewed, and merged only when a maintainer comments `/merge`.
- If the default branch breaks after a factory merge, the factory opens a revert, merges it once CI passes, and stops merging alone.
- When the factory is stuck, it says why on the issue and waits for a person.

Each issue has one status comment, which the factory keeps up to date.

## Website

The website is at [factory.bchen-individual-account.workers.dev](https://factory.bchen-individual-account.workers.dev), for anyone Cloudflare Access lets in.

- **Repositories**: each one's level, and how much needs a person.
- **A repository**: its work, runs, log and cost, and how many merges needed no help in the last 30 days.
- **An item or a run**: everything that happened, with the model's whole conversation for 30 days.
- **Settings**: see below.

## Settings

Each repository has a settings page: [the one for this repository](https://factory.bchen-individual-account.workers.dev/oxc-project/oxc-factory/settings). Only the emails in `FACTORY_ADMINS` can save it.

| Setting                              | What it does                                                                    | At first                |
| ------------------------------------ | ------------------------------------------------------------------------------- | ----------------------- |
| Level                                | How much the factory may do. See below                                          | 0 Observe               |
| Pause                                | Start nothing, write nothing, and leave the merge queue                         | Off                     |
| Bug fixes, Features, Chores          | What the factory may merge alone at level 3. See below                          | Low-risk paths          |
| Low-risk paths                       | The files that the "low-risk paths" rule covers                                 | `docs/**` and `**/*.md` |
| Runs at once                         | How many agents may work at the same time. Answers to maintainers do not wait   | 4                       |
| Budget per day                       | No new run starts once the day's runs cost this much. A day starts at 00:00 UTC | $25                     |
| Look for work nobody reported        | The scout opens issues for what it finds, at most 5 at a time                   | On                      |
| Review pull requests from other bots | Off means only people's pull requests and its own are reviewed                  | Off                     |
| Models                               | One to build and resolve conflicts, and a different one for everything else     | See the page            |

### Level

| Level     | The factory may                                                 |
| --------- | --------------------------------------------------------------- |
| 0 Observe | Run and record. It writes nothing to GitHub.                    |
| 1 Advise  | Also comment, label, review, and open and close issues.         |
| 2 Propose | Also open pull requests. A person merges, or comments `/merge`. |
| 3 Merge   | Also merge its own pull requests, by the rules below.           |

The factory lowers itself from 3 to 2 when one of its merges breaks the default branch, or when 5 runs in a row fail. An admin raises it again.

### What merges alone

At level 3, the factory merges a change of its own only with proof, on the exact commit:

- CI and the review pass.
- The hidden acceptance checks pass. A chore that only changes prose may have none.
- For a bug fix, a test fails without the fix and passes with it.

Then a rule decides. There is one for bug fixes, one for features and one for chores (docs, tests, dependencies, cleanup):

- **A person merges**
- **Merge inside the low-risk paths**: only if every file is in those paths and the change is not high risk
- **Merge whatever passes the proof**

Whatever the settings say, a person merges changes to `.github/`, `.agents/`, any `AGENTS.md` or `CLAUDE.md`, and the paths a repository protects in `.agents/factory.json`. The factory cannot push to `.github/` at all, and it never publishes a release.

## Commands

Start a comment with one. All need write access to the repository.

| Command       | What it does                                                                         |
| ------------- | ------------------------------------------------------------------------------------ |
| `/triage`     | Triage the issue, again or for the first time                                        |
| `/approve`    | Go ahead with this issue                                                             |
| `/stop`       | Stop the work                                                                        |
| `/retry`      | Try again after the factory gave up                                                  |
| `/review`     | Review the pull request again                                                        |
| `/fix <what>` | Change the factory's pull request                                                    |
| `/merge`      | Resolve conflicts, then merge this commit once the review and CI pass. Needs level 2 |

`/merge` covers the commit the factory had already seen when you wrote it. If someone pushed since, it asks you to name the commit: `/merge <sha>`.

`@oxc-factory <anything>` asks the captain. It can stop, repeat or change work in that thread and open issues, but never approve or merge.

## Add a repository

1. Install the GitHub App on it. Contents, Issues and Pull requests: write. Checks, Commit statuses, Actions and Metadata: read. Do not give it Workflows.
2. Add `.agents/factory.json` and `.agents/goals.md` to its default branch.
3. Add it to `REPOS` in `cloudflare.config.ts` and deploy.
4. Raise its level on its [settings page](#settings) when you trust what you see.

The factory leaves alone whatever was open before step 3, until someone comments a command on it, such as `/triage` or `/review`.

`goals.md` says what the factory may build without asking, and what it must refuse, one goal per line. Put what it must refuse under a heading that says so, such as `## Refused`: no line there starts work. `factory.json` says how to work on the repository:

| Key             | What it is                                                                        | If left out  |
| --------------- | --------------------------------------------------------------------------------- | ------------ |
| `setup`         | Installs tools and dependencies, once, for all runs to start from                 | Required     |
| `refresh`       | Runs after each checkout, to catch up with changed dependencies                   | Nothing runs |
| `check`         | The repository's full check, which must pass before a pull request opens          | Required     |
| `checkMinutes`  | How long `check` may take, up to 90                                               | 30           |
| `instance`      | The container's size, `standard-1` to `standard-4`                                | `standard-2` |
| `cacheKeyFiles` | Files that make `setup` run again when they change                                | None         |
| `labels`        | The only labels the factory may add                                               | None         |
| `protected`     | Paths only a person may merge, besides the ones named [above](#what-merges-alone) | None         |
| `sensitive`     | Paths that make a change high risk, which adds a security review                  | None         |

## Deploy

A push to `main` deploys, unless it only changes `docs/`, `.agents/` or a Markdown file at the root. The workflow needs these Actions secrets:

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

[AGENTS.md](AGENTS.md) has the rules for changing the code, and [docs/design.md](docs/design.md) explains how it works and why.
