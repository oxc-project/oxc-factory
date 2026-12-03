# oxc-factory

An autonomous software factory for open source projects: agents that do a project's routine maintenance without a human in the loop. Dependency upgrades open pull requests that merge themselves once CI passes, issue fixes open pull requests, and a review agent reviews every pull request and merges the ones it may. It runs on Cloudflare: Workers, Durable Objects, Workflows, Containers, Workers AI, and AI Gateway (see [How it runs on Cloudflare](#how-it-runs-on-cloudflare)).

| App            | What it is                                                                        |
| -------------- | --------------------------------------------------------------------------------- |
| `apps/factory` | The agents, bump-deps, triage and review: one Cloudflare Worker.                  |
| `apps/website` | The factory's website: agents, their runs, and run logs. A TanStack Start Worker. |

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

The sandbox and the agent never hold credentials; only the Workflow talks to GitHub.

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

## triage

Triages a repository's issues. When an issue is opened or reopened, it:

1. Re-reads the issue and its comments. It stops if the issue is closed or labeled `triage: skip`, and otherwise labels it `triage: in progress`.
2. Starts a Linux sandbox and clones the repository with its history, the same way bump-deps does.
3. Reads the repository's skill, [`.agents/skills/triage/SKILL.md`](.agents/skills/triage/SKILL.md). The skill says what can be reproduced and how, which labels mean what, and when to fix; a run fails if the repository has none.
4. Runs the agent on the issue. The agent decides the issue's kind, tries to reproduce it in the sandbox, and finds the root cause. For a feature request, it instead evaluates the request against the skill, and recommends accepting, declining or discussing it.
5. For a reproduced bug with a confident root cause, it resets the sandbox and asks the agent to fix the bug with a regression test.
   - Then it runs `vp run ready` itself. A fix that fails, or that touches `.github/`, `.agents/` or `.vite-hooks/`, is discarded.
   - Otherwise it opens or updates a pull request from `factory/triage-<number>`, which says `Fixes #<number>`, and hands it to the [review](#review) agent.
6. For a feature request, assigns the issue to the code owners of the files the feature would change, from the repository's `CODEOWNERS` on the default branch, if they can push. They decide; the recommendation is advice. An issue that already has an assignee is left alone.
7. Posts one comment with what it found: the reproduction, its output, the root cause, a possible duplicate, the fix or the recommendation and its owners, and any questions for the reporter.
8. Sets one state label: `triage: fix proposed`, `triage: confirmed`, `triage: needs info`, `triage: not reproduced`, `triage: accept`, `triage: decline`, `triage: discuss`, or `triage: done`, or `triage: failed` if the run fails. It also adds the skill's classification labels, but only labels the repository already has.

A run starts again on these comments:

- **`/triage`**, from someone who can push to the repository;
- **the author's reply**, while the issue is labeled `triage: needs info`.

Other comments, bots (the factory included), and pull requests are ignored.

Each issue has its own agent, which queues runs: one runs at a time, and the newest request waits for it. At most two issues are triaged at once.

The agent reads the issue as untrusted text. It holds no credentials, and everything it writes is posted by the Workflow:

- mentions in its text never notify anyone;
- labels it suggests are applied only if they exist;
- it never picks whom to assign: it names files, and the owners come from `CODEOWNERS`;
- its fix is a pull request, which the review agent merges only under [its rules](#review).

### Using it on a repository

1. Commit a skill at `.agents/skills/triage/SKILL.md`, in the same format as bump-deps' skill. [This repository's skill](.agents/skills/triage/SKILL.md) is an example.
2. Commit a [`CODEOWNERS`](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-code-owners) file, in `.github/`, the root or `docs/`, so feature requests reach their owners. Only users in it are assigned, not teams. [This repository's](.github/CODEOWNERS) is an example.
3. Set `TRIAGE_REPO` in `apps/factory/cloudflare.config.ts`.
4. Add the [Factory relay workflow](.github/workflows/relay.yml) to that repository, with its secrets and `FACTORY_URL` variable, so its issue events reach the factory (see [Deploy](#deploy)).

## review

Reviews a repository's pull requests, and merges the ones it approves when it may. When a pull request is opened, reopened, marked ready for review, or pushed to, it:

1. Re-reads the pull request. It stops if the pull request is closed, a draft, labeled `review: skip`, bump-deps' own, or not into the default branch.
2. Starts a Linux sandbox, clones the repository with its history, and checks out the pull request's head: exactly the commit it read in step 1.
3. Reads the repository's skill, [`.agents/skills/review/SKILL.md`](.agents/skills/review/SKILL.md), from the base branch, so a pull request cannot change what its reviewer is told. A run fails if the repository has none.
4. Runs the agent on the change. It returns a verdict (approve, request changes, or comment), a summary, findings on specific lines, and the checks it ran. An approval with a blocking finding counts as a request for changes.
5. Posts a GitHub review on the reviewed commit, with findings as inline comments where the diff shows their lines. On the factory's own pull requests, GitHub allows only a comment review.
6. Merges, if the factory may. It waits up to 30 minutes for GitHub to report the pull request ready to merge with every check passed, then squash-merges exactly the reviewed commit. A push, a close, a draft or `review: skip` stops it first, and a push starts a new review. If it promised to merge and could not, it says why on the pull request.

The factory decides whether to merge, not the agent. It merges only:

- an approval;
- of a maintainer's pull request (its author can push to the repository, checked live, and its branch is in this repository or the author's own fork), or of the triage agent's own fix (opened by the App from `factory/triage-<number>`, with every commit its own);
- that changes nothing under `.github/`, `.agents/` or `.vite-hooks/`;
- and, for a triage fix, no file that runs in CI or at deploy time: `package.json`, `pnpm-*`, `cloudflare.config.ts`, `vite.config.ts`.

Everything else gets the review, and a maintainer merges it. Outside contributors' pull requests are reviewed, never merged by the factory.

A maintainer's `/review` comment reruns it. Each pull request has its own agent, which queues runs like triage's; at most two pull requests are reviewed at once. The agent reads the pull request as untrusted text, holds no credentials, and everything it writes is posted by the Workflow.

### Using it on a repository

1. Commit a skill at `.agents/skills/review/SKILL.md`. [This repository's skill](.agents/skills/review/SKILL.md) is an example.
2. Set `REVIEW_REPO` in `apps/factory/cloudflare.config.ts`.
3. Add the [Factory relay workflow](.github/workflows/relay.yml), as for triage. It forwards `pull_request_target` events, which run with the repository's secrets even for pull requests from forks; it never checks out their code.
4. Make the default branch require the checks that must pass before anything merges.

## Configuration

Each value has one name, used both for the GitHub Actions secret and for the Worker secret. The one exception is the GitHub App's ID and key: they come from the `CAPTAIN_ID` and `CAPTAIN_KEY` secrets, which other repositories share, and the Deploy workflow uploads them as `FACTORY_APP_ID` and `FACTORY_APP_PRIVATE_KEY`. The prefix says what a value belongs to:

- `AI_GATEWAY_*`: the AI Gateway, which serves the model calls;
- `CLOUDFLARE_*`: the Cloudflare account the Workers run in;
- `CF_ACCESS_*`: Cloudflare Access in front of that account, if any;
- `FACTORY_*`: the factory itself.

Set the Actions secrets on the repository or the organization. A repository secret overrides an organization secret of the same name. The Deploy workflow uploads the Worker secrets with every version, so code and secrets change together. CI needs no secrets.

### Cloudflare accounts

- **The Workers account** runs both Workers. No setting names it:
  - the deploy goes to whichever account `CLOUDFLARE_API_TOKEN` reaches;
  - the website reads from the one account `CLOUDFLARE_READ_TOKEN` reaches.

  Both tokens must belong to this account.

- **The AI Gateway account** serves the model calls and nothing else, through `AI_GATEWAY_ACCOUNT_ID` and `AI_GATEWAY_API_TOKEN`. It can be the Workers account, or a separate one, such as an organization-wide gateway.

### Secrets and variables

| Name                                             | Kind     | Value                                                                                                                                                                                  | Used by                                                                                                                                    |
| ------------------------------------------------ | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `AI_GATEWAY_ACCOUNT_ID`                          | secret   | The AI Gateway account's ID                                                                                                                                                            | The factory Worker (`src/sandbox-agent.ts`), for every model call, through the account's `default` gateway                                 |
| `AI_GATEWAY_API_TOKEN`                           | secret   | API token for the AI Gateway account, with **Workers AI: Read**                                                                                                                        | The factory Worker, for the same calls                                                                                                     |
| `CLOUDFLARE_API_TOKEN`                           | secret   | API token for the Workers account, with **Workers Scripts: Edit**, **Containers: Edit** and **Account Settings: Read**                                                                 | Deploy, which deploys both Workers with it. Not a Worker secret.                                                                           |
| `CLOUDFLARE_READ_TOKEN`                          | secret   | API token for the Workers account and no other, with **Workers Scripts: Read** (which covers the Workflows API) and **Workers Observability: Read**                                    | The website Worker (`src/server/cloudflare.ts`), which finds its account through it                                                        |
| `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET` | secret   | Only if the Workers account puts Cloudflare Access in front of `workers.dev`: an Access service token (step 4 of [Deploy](#deploy)). Service tokens expire, after one year by default. | Factory relay and Run, which send them as the `CF-Access-Client-Id` and `CF-Access-Client-Secret` headers. Not Worker secrets.             |
| `CAPTAIN_ID`                                     | secret   | The GitHub App's ID. The factory Worker gets it as `FACTORY_APP_ID`.                                                                                                                   | The factory Worker, in the Workflow steps that clone, commit, comment, label, open, review and merge PRs                                   |
| `CAPTAIN_KEY`                                    | secret   | The GitHub App's private key: the `.pem` GitHub downloads, as is. The factory Worker gets it as `FACTORY_APP_PRIVATE_KEY`, converted to PKCS#8 by the Deploy workflow.                 | The factory Worker, in the same steps                                                                                                      |
| `FACTORY_WEBHOOK_SECRET`                         | secret   | A random string                                                                                                                                                                        | Factory relay, which signs each delivery with it; the factory Worker's `POST /webhook`, which rejects deliveries without a valid signature |
| `FACTORY_RUN_TOKEN`                              | secret   | A random string                                                                                                                                                                        | Run, which sends it as a bearer token; the factory Worker's `POST /run` and `POST /triage`                                                 |
| `FACTORY_URL`                                    | variable | The factory Worker's URL, `https://factory.<subdomain>.workers.dev`                                                                                                                    | Factory relay, Run                                                                                                                         |

### Worker bindings

Besides the secrets above, `apps/factory/cloudflare.config.ts` sets:

| Name                                                  | Value                                                                                                                                        |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `TARGET_REPO`                                         | The repository bump-deps keeps up to date                                                                                                    |
| `TRIAGE_REPO`                                         | The repository whose issues triage handles; deliveries from other repositories are ignored                                                   |
| `REVIEW_REPO`                                         | The repository whose pull requests review handles; deliveries from other repositories are ignored                                            |
| `BUMP_AGENT`, `TRIAGE_AGENT`, `REVIEW_AGENT`          | The agents' Durable Objects. The Agents SDK finds a Workflow's agent by binding name, so each binding is its class name in upper snake case. |
| `SNAPSHOT_REGISTRY`                                   | The Durable Object that holds each agent class's sandbox snapshot                                                                            |
| `BUMP_WORKFLOW`, `TRIAGE_WORKFLOW`, `REVIEW_WORKFLOW` | The `bump-deps`, `triage` and `review` Workflows                                                                                             |

The website Worker has only `CLOUDFLARE_READ_TOKEN`.

### Your shell

`vpx cf …` and `vpx apps/factory/scripts/logs.ts` use your `cf` login (`vpx cf auth login`). Set `CLOUDFLARE_ACCOUNT_ID` to the Workers account only if your login reaches more than one account.

## Website

Lists each agent's runs, with status, steps, errors, and the full log of every run. The log includes every sandbox command, the agent's report, and the PR. Active runs refresh live. It reads Cloudflare Workflows and Workers Logs with the read-only `CLOUDFLARE_READ_TOKEN`.

The pages are generic over the agent registry in `apps/website/src/agents.ts`, so a new agent needs only an entry there.

## How it runs on Cloudflare

Everything is declared in each app's `cloudflare.config.ts` and deployed with `cf`.

```
cron, POST /run ──────────────┐
Actions relay, POST /triage ──┴─► factory Worker ─┬─► BumpAgent (per repository) ─► BumpDepsWorkflow ─┐
                                                  ├─► TriageAgent (per issue) ────► TriageWorkflow ───┤
                                                  └─► ReviewAgent (per PR) ───────► ReviewWorkflow ───┤
                                                      each agent owns a Container sandbox ◄─ commands ─┤
                                                                                                       ├─► agent turns ─► AI Gateway ─► Workers AI
                                                                                                       └─► GitHub API
website Worker ─► Cloudflare API (read-only) ─► Workflows, Workers Logs
```

| Primitive                                                                                                                   | Used for                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| --------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Workers](https://developers.cloudflare.com/workers/)                                                                       | Two Workers. `factory` has a cron trigger (`0 2 * * 1`) for bump-deps and serves `POST /webhook` (issue and pull request events, signed with `FACTORY_WEBHOOK_SECRET`) and `POST /run` and `POST /triage`, guarded by `FACTORY_RUN_TOKEN`. `oxc-factory` serves the website.                                                                                                                                                                                                                                                                                                           |
| [Durable Objects](https://developers.cloudflare.com/durable-objects/)                                                       | SQLite-backed. `BumpAgent`, one per target repository (named after `TARGET_REPO`), `TriageAgent`, one per issue (`<repo>#<number>`), and `ReviewAgent`, one per pull request (`<repo>#<number>`). Each owns its sandbox Container, runs the agent's turns, and stores the current run id; `TriageAgent` and `ReviewAgent` also queue their runs (one active, one pending). `SnapshotRegistry` holds each agent class's sandbox snapshot record.                                                                                                                                        |
| [Agents SDK](https://developers.cloudflare.com/agents/), [Think](https://developers.cloudflare.com/agents/harnesses/think/) | `BumpAgent`, `TriageAgent` and `ReviewAgent` are Think agents sharing a `SandboxAgent` base: Think supplies the model loop, the tool calls (`run_command`, `write_file`, `fetch_url`), and the structured-output turns that return the reports.                                                                                                                                                                                                                                                                                                                                        |
| [Workflows](https://developers.cloudflare.com/workflows/)                                                                   | `BumpDepsWorkflow`, `TriageWorkflow` and `ReviewWorkflow` (all `ThinkWorkflow`s) are the runs. Each step is durable and retried on its own, so a restart resumes where it stopped. `step.prompt` runs an agent turn as a step and validates its output against a schema. bump-deps runs one at a time, and triage and review two each; instances are kept for 30 days. The cron's instance id is `bump-<date>`, so a re-delivered cron joins that day's run; a triage or review run's id includes the delivery id, so a redelivery, or a re-run of the same relay run, is a duplicate. |
| [Containers](https://developers.cloudflare.com/containers/)                                                                 | The Linux sandboxes (`factory-bump-deps-sandbox`, `factory-triage-sandbox` and `factory-review-sandbox`, `standard-2`), from the Cloudflare-managed `cloudflare/debian-trixie` image, so there is no Dockerfile. Only the prepare step starts one; it stops after 30 idle minutes and is destroyed at cleanup.                                                                                                                                                                                                                                                                         |
| Container snapshots                                                                                                         | After installing git, libatomic1 and Vite+, prepare snapshots the sandbox before cloning, so the snapshot holds tools only. Later runs of the same agent, on any issue or pull request, restore it and skip the bootstrap. It is keyed on the image and bootstrap script, retaken weekly, and rebuilt if a restore fails.                                                                                                                                                                                                                                                              |
| [Workers AI](https://developers.cloudflare.com/workers-ai/)                                                                 | The model, GLM-5.3 (`@cf/zai-org/glm-5.3`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| [AI Gateway](https://developers.cloudflare.com/ai-gateway/)                                                                 | Every model call goes through the `default` gateway, over HTTPS with `AI_GATEWAY_ACCOUNT_ID` and `AI_GATEWAY_API_TOKEN`. That account may differ from the one the Workers run in.                                                                                                                                                                                                                                                                                                                                                                                                      |
| [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/)                                  | Both Workers enable observability. The factory writes structured JSON events (`log(event, fields)`) tagged with the run id; the website and `scripts/logs.ts` query them back per run.                                                                                                                                                                                                                                                                                                                                                                                                 |
| [Secrets](https://developers.cloudflare.com/workers/configuration/secrets/)                                                 | GitHub App, webhook secret, AI Gateway, `FACTORY_RUN_TOKEN`, and the website's read token. The [Configuration](#configuration) section lists them all. GitHub credentials are used only inside Workflow steps; the AI Gateway token only for the Durable Object's model calls. None reaches the sandbox or the agent's tools.                                                                                                                                                                                                                                                          |

The website has no bindings to the agents. Its server functions call the Cloudflare REST API with `CLOUDFLARE_READ_TOKEN`: the Workflows API for runs and steps, and the Workers Observability telemetry query API for logs. The token must reach exactly one account.

## Deploy

The [Deploy workflow](.github/workflows/deploy.yml) runs on every push to `main` that touches the apps or the dependencies, and on demand from the Actions tab. It runs `vp run ready`, then deploys both Workers with their secrets, so code and secrets always change together. No Docker is needed.

One-time setup:

1. **GitHub App.** Install a GitHub App on the target repository with these permissions:
   - **Contents**, **Pull requests**, **Issues** and **Workflows**: read and write;
   - **Metadata**: read.

   Generate a private key for it.

2. **Cloudflare tokens.** Create the three API tokens in the [Secrets and variables](#secrets-and-variables) table, with the permissions it lists:
   - on the Workers account, the deploy token and the read token;
   - on the AI Gateway account, the gateway token, if there isn't one yet.

   Containers need the Workers Paid plan.

3. **Secrets and variable.** Add everything in the [Secrets and variables](#secrets-and-variables) table, on the repository or the organization. Leave out the Access pair if the Workers account doesn't put Access in front of `workers.dev`.
4. **Issue and pull request events.** The [Factory relay workflow](.github/workflows/relay.yml) forwards issue and pull request events from Actions to `POST /webhook`, signed with `FACTORY_WEBHOOK_SECRET`. It needs no App webhook. Set the `FACTORY_URL` variable to the factory Worker's URL, `https://factory.<subdomain>.workers.dev`.
   - If the Worker is behind Cloudflare Access, create an Access service token, and a self-hosted Access application for the `/webhook`, `/run` and `/triage` paths whose only policy is **Service Auth** for that token. Add the token's ID and secret as `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`.
   - Without Access, the GitHub App's own webhook works too: URL `https://factory.<subdomain>.workers.dev/webhook`, the same secret, and the **Issues**, **Issue comment** and **Pull request** events. Use it or the relay, not both, or each event starts two runs.
5. **Repository settings.** Enable **Allow auto-merge**, and require the `ci` status check on `main`.
6. **First deploy.** Run the Deploy workflow from the Actions tab.

## Running and inspecting

- Start a bump-deps run now, instead of waiting for Monday:

  ```bash
  vpx cf workflows instances create bump-deps --body '{"instance_id":"bump-manual-<id>","params":{"date":"<YYYY-MM-DD>","__agentName":"<owner/repo>","__agentBinding":"BUMP_AGENT","__workflowName":"BUMP_WORKFLOW"}}'
  ```

- Triage an issue now: comment `/triage` on it, or call `POST /triage` with `{"issue": <number>}`. Unlike creating the instance by hand, this goes through the issue's run queue.

- Review a pull request now: comment `/review` on it.

- The [Run workflow](.github/workflows/run.yml) calls `POST /run`, or `POST /triage` when given an issue number. It uses the relay's `FACTORY_URL` variable and, behind Access, its service token (step 4 of [Deploy](#deploy)).

- See a run's status and per-step errors:

  ```bash
  vpx cf workflows instances get <run-id> --workflow-name <bump-deps|triage|review>
  ```

- Read a run's log in the terminal. This uses the local `cf` login.

  ```bash
  vpx apps/factory/scripts/logs.ts [run-id] [-v]
  ```

  You can also read it on the website.

## Development

- Generate Worker types, then check, test, and build everything, as CI does:

  ```bash
  vp run ready
  ```

- Run the website locally. It needs `CLOUDFLARE_READ_TOKEN` in `apps/website/.dev.vars`.

  ```bash
  vp run dev
  ```

  Running the agents' sandboxes locally under `vpx cf dev` needs a local Docker engine.
