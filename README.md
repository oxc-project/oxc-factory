# oxc-factory

An autonomous software factory for open source projects: agents that do a project's routine maintenance without a human in the loop, and open pull requests that merge themselves once CI passes. It runs on Cloudflare: Workers, Workflows, Containers, and Workers AI.

| App              | What it is                                                                        |
| ---------------- | --------------------------------------------------------------------------------- |
| `apps/bump-deps` | The dependency-upgrade agent, a Cloudflare Worker.                                |
| `apps/website`   | The factory's website: agents, their runs, and run logs. A TanStack Start Worker. |

## bump-deps

Keeps a repository's dependencies and toolchain up to date. Every Monday at 02:00 UTC, or on demand, it:

1. Starts a Linux sandbox container, clones the repository with a short-lived read-only token, and runs `vp install`.
2. Reads the repository's skill, [`.agents/skills/bump-deps/SKILL.md`](.agents/skills/bump-deps/SKILL.md). The skill says what to upgrade and how; a run fails if the repository has none.
3. Runs a coding agent (GLM-5.3 on Workers AI, through AI Gateway) that follows the skill and decides what to upgrade. This repository's skill covers:
   - npm packages, including prerelease tracks;
   - the pnpm version;
   - the minimum Node.js version;
   - SHA-pinned GitHub Actions.

   The agent reads release notes before major upgrades and fixes breaking changes until `vp run ready` passes. Upgrades it cannot land are skipped, with a reason.

4. Runs `vp run ready` again itself. Under `.github/` it commits only re-pinned actions, each checked to be the commit its `# <tag>` comment names in the action's repository; any other change there fails the run, whatever the agent or the skill did, because those workflows run with secrets once the PR merges. Then it commits the changes through the GitHub API to the `factory/bump-deps` branch. It opens or updates a pull request with the agent's report: what was upgraded, what was skipped, and why.
5. Enables auto-merge, so GitHub merges the PR once the required `ci` check passes. If nothing changed, it closes any stale `factory/bump-deps` PR instead.

Each run is a durable [Workflow](https://developers.cloudflare.com/workflows/), so it survives restarts and retries failed steps. The agent is a [Think](https://developers.cloudflare.com/agents/harnesses/think/) agent (Cloudflare Agents SDK) working in a [Container](https://developers.cloudflare.com/containers/) sandbox. The sandbox and the agent never hold credentials; only the Workflow talks to GitHub.

### Using it on a repository

Commit a skill at `.agents/skills/bump-deps/SKILL.md`. It uses the [Agent Skills](https://agentskills.io) format: Markdown with `name` and `description` frontmatter. The skill tells the agent:

- where the repository keeps versions;
- what may be upgraded, and how far;
- how to verify the result.

[This repository's skill](.agents/skills/bump-deps/SKILL.md) is an example.

Whatever the skill says, the agent may never:

- weaken checks;
- change anything in CI configuration except version pins;
- hand-edit lockfiles;
- edit the skill.

### Credentials

The Worker has these secrets, all uploaded by the Deploy workflow:

| Worker secret                                   | Purpose                                                                                                                                                                        |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `AI_GATEWAY_ACCOUNT_ID`, `AI_GATEWAY_API_TOKEN` | The account that owns the AI Gateway (its `default` gateway) and a token with **Workers AI Read** on it. It may be a different account from the one the Worker is deployed to. |
| `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`       | The GitHub App that clones, commits, and opens PRs. The key is PKCS#8; the Deploy workflow converts GitHub's key.                                                              |
| `RUN_TOKEN`                                     | Bearer token for `POST /run`, which starts a run outside the cron.                                                                                                             |

## Website

Lists each agent's runs, with status, steps, errors, and the full log of every run. The log includes every sandbox command, the agent's report, and the PR. Active runs refresh live. It reads Cloudflare Workflows and Workers Logs with the read-only `CLOUDFLARE_READ_TOKEN`.

The pages are generic over the agent registry in `apps/website/src/agents.ts`, so a new agent needs only an entry there.

## Deploy

The [Deploy workflow](.github/workflows/deploy.yml) runs on every push to `main` that touches the apps or the dependencies, and on demand from the Actions tab. It runs `vp run ready`, then deploys both Workers with their secrets, so code and secrets always change together. No Docker is needed.

One-time setup:

1. **GitHub App.** Install a GitHub App on the target repository with these permissions:
   - **Contents**, **Pull requests**, **Issues** and **Workflows**: read and write;
   - **Metadata**: read.

   No webhook is needed. Generate a private key for it.

2. **Cloudflare deploy token.** Create a Cloudflare API token for the account that hosts the Workers, with these permissions:
   - **Workers Scripts: Edit**;
   - **Containers: Edit**;
   - **Account Settings: Read**.

   Containers need the Workers Paid plan.

3. **Cloudflare read token.** Create a second, read-only token for the website, with read access to **Workflows** and **Workers Observability**.
4. **Secrets.** Add these Actions secrets, either on the repository or on the organization:

   | Actions secret          | Value                                                     |
   | ----------------------- | --------------------------------------------------------- |
   | `CLOUDFLARE_API_TOKEN`  | The deploy token (step 2)                                 |
   | `CLOUDFLARE_READ_TOKEN` | The read token (step 3)                                   |
   | `CLOUDFLARE_ACCOUNT_ID` | The AI Gateway's account; becomes `AI_GATEWAY_ACCOUNT_ID` |
   | `CLOUDFLARE_API_KEY`    | The AI Gateway's token; becomes `AI_GATEWAY_API_TOKEN`    |
   | `CAPTAIN_ID`            | The GitHub App's ID; becomes `GITHUB_APP_ID`              |
   | `CAPTAIN_KEY`           | The `.pem` GitHub downloaded, as is                       |
   | `RUN_TOKEN`             | A random string                                           |

5. **Repository settings.** Enable **Allow auto-merge**, and require the `ci` status check on `main`.
6. **First deploy.** Run the Deploy workflow from the Actions tab.

## Running and inspecting

- Start a run now, instead of waiting for Monday:

  ```bash
  vpx cf workflows instances create bump-deps --body '{"instance_id":"bump-manual-<id>","params":{"date":"<YYYY-MM-DD>","__agentName":"<owner/repo>","__agentBinding":"BUMP_AGENT","__workflowName":"BUMP_WORKFLOW"}}'
  ```

  The [Run workflow](.github/workflows/run.yml) does the same through `POST /run`. To use it, set the `BUMP_DEPS_URL` variable, and make sure the Worker URL is reachable from Actions.

- See a run's status and per-step errors:

  ```bash
  vpx cf workflows instances get <run-id> --workflow-name bump-deps
  ```

- Read a run's log in the terminal. This uses the local `cf` login.

  ```bash
  vpx apps/bump-deps/scripts/logs.ts [run-id] [-v]
  ```

  You can also read it on the website.

## Development

- Generate Worker types, then check and build everything, as CI does:

  ```bash
  vp run ready
  ```

- Run the website locally. It needs `CLOUDFLARE_READ_TOKEN` in `apps/website/.dev.vars`.

  ```bash
  vp run dev
  ```

  Running the bump-deps sandbox locally under `vpx cf dev` needs a local Docker engine.
