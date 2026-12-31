# oxc-factory

An autonomous software factory for open source projects on GitHub. It triages issues, plans, builds, verifies, reviews and merges, and it looks for work itself. How much it may do alone is a setting.

It is one Cloudflare Worker. Nothing in it is public: it polls GitHub once a minute, and its website is behind Cloudflare Access.

## How work flows

issue → triage → plan, if large → acceptance checks → build → CI → verify → review → merge → watch the default branch

- **Bugs** go ahead once the factory has reproduced them, whoever reported them.
- **Features** go ahead if `.agents/goals.md` asks for them. Otherwise a maintainer comments `/approve`.
- **Pull requests from people** are reviewed, and merged only when a maintainer comments `/merge`.
- If the default branch breaks after a factory merge, the factory reverts it and stops merging alone.

## Autonomy levels

An admin sets one per repository on the website. New repositories start at 0.

| Level     | The factory may                                       |
| --------- | ----------------------------------------------------- |
| 0 Observe | Run and record. It writes nothing to GitHub.          |
| 1 Advise  | Also comment, label and review.                       |
| 2 Propose | Also open pull requests. A person merges.             |
| 3 Merge   | Also merge its own pull requests, by the rules below. |

At level 3, each repository has a rule for bug fixes, for features and for chores (docs, tests, dependencies, cleanup): a person merges, the factory merges inside the low-risk paths, or it merges whatever passes the proof. New repositories start with the low-risk paths, `docs/**` and `**/*.md`.

At every level, a person merges changes to `.github/`, `.agents/`, any `AGENTS.md` or `CLAUDE.md`, and the paths a repository protects, and the factory never publishes a release.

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
4. Raise its level on the website when you trust what you see.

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
