# oxc-factory

An autonomous software factory for open source projects: AI agents that do a project's routine maintenance without a human in the loop. They upgrade dependencies, triage issues and hand confirmed bugs on to be fixed, review pull requests, and plan and build larger changes a maintainer approves, and the factory merges their work when its rules allow. It runs on Cloudflare.

**This repository's factory:** [oxc-factory.bchen-individual-account.workers.dev](https://oxc-factory.bchen-individual-account.workers.dev) shows every agent's runs, steps and logs. It is behind Cloudflare Access, so sign in to see it. The agents' own Worker, `factory.bchen-individual-account.workers.dev`, has no pages: it answers only the GitHub events and manual runs sent to it, and `Not found` to anything else.

**It dogfoods itself.** The factory maintains this repository. If a job here has no agent, we build one.

## What it does

| Agent                                 | Runs when                                                        | What it does                                                                                                                                                                                                                                                                     |
| ------------------------------------- | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [bump-deps](docs/agents/bump-deps.md) | Mondays at 02:00 UTC, or on demand                               | Upgrades dependencies and toolchain pins, fixes what breaks, and opens a pull request. It merges automatically only if the repository policy allows every changed path and CI passes.                                                                                            |
| [triage](docs/agents/triage.md)       | An issue is opened or reopened                                   | Reproduces a bug, finds its cause and hands it to the plan agent, which builds the fix as a one-task board. Evaluates a feature request and assigns it to its code owner.                                                                                                        |
| [review](docs/agents/review.md)       | A pull request is opened, pushed to, or marked ready             | Reviews the change, and merges what it approves when a maintainer or the build agent wrote it.                                                                                                                                                                                   |
| [plan](docs/agents/plan.md)           | A maintainer labels an issue `plan: run`                         | Turns a direction issue into a task board on a branch. Once a maintainer adds `plan: approved`, it schedules the board's tasks, in dependency order, until each is merged. `implement: run` builds a scoped issue as one task, without a plan.                                   |
| [build](docs/agents/build.md)         | The plan agent schedules a task                                  | Builds one task of an approved board within its file area, opens a pull request for review, and runs fix rounds on review findings, conflicts and a writer's `/fix` comment on the pull request. A person merges it by default.                                                  |
| [rebase](docs/agents/rebase.md)       | A writer labels a pull request `merge: run` or comments `/merge` | Rebases the pull request onto the default branch's head, resolving its conflicts, and hands it to review to merge. Review merges it on the writer's label or `/merge`, or on the author's own push or `/review`, and through GitHub's merge queue where the branch requires one. |

Each agent follows a skill that the repository commits, `.agents/skills/<agent>/SKILL.md`, in the [Agent Skills](https://agentskills.io) format. The skill says what to do on that repository. The factory enforces the rules that hold on every repository:

- **Agents hold no credentials.** An agent works in a Linux sandbox with a clone of the repository and no tokens. Every write to GitHub (commits, comments, labels, assignees, reviews, merges) is a Workflow step outside the agent's reach.
- **Untrusted text stays data.** Anyone can write an issue, a pull request or a comment. The agent is told so, but the protection does not depend on it: mentions in the agent's text never notify anyone, and labels and assignees come from the repository, not from the agent.
- **The factory checks the agent's work.** It runs `vp run ready` itself before it opens a pull request.
- **The factory decides what merges.** Without a human, it merges only approved pull requests from maintainers, and the build agent's own pull requests where the repository's policy lists every changed path, and never a change to `.github/`, `.agents/` or `.vite-hooks/`.

The models are on Workers AI, called through AI Gateway: the build agent runs on DeepSeek V4.1 Flash with GLM-5.3 as its fallback, and the other agents on GLM-5.3 with DeepSeek V4.1 Flash as theirs.

How each agent works, and how to use it on a repository, is in [`docs/agents/`](docs/agents/).

## Running and inspecting

- **Watch runs on the website.** [This repository's](https://oxc-factory.bchen-individual-account.workers.dev) lists each agent's runs with their status, steps and errors, and the full log of each run: every sandbox command, the agent's report, and what the factory posted. Active runs refresh live. Each plan board has a page at `/plans/<issue>`: its tasks with their state, pull requests and build runs, its questions and answers, and the approval and sandbox budget, read from the board branch.
- **Start a run now:**
  - bump-deps: run the [Run an agent workflow](.github/workflows/run.yml) from the Actions tab without an issue number, or create the instance yourself:

    ```bash
    vpx cf workflows instances create bump-deps --body '{"instance_id":"bump-manual-<id>","params":{"date":"<YYYY-MM-DD>","__agentName":"<owner/repo>","__agentBinding":"BUMP_AGENT","__workflowName":"BUMP_WORKFLOW"}}'
    ```

  - triage: comment `/triage` on the issue, or run the Run an agent workflow with the issue's number, which calls `POST /triage` with `{"issue": <number>}`. Both go through the issue's run queue.
  - review: comment `/review` on the pull request.
  - plan: add the `plan: run` label to the issue. Approve with the `plan: approved` label, which starts building the board's tasks; `plan: stop` pauses it, and `plan: approved` again resumes it. For a scoped issue, the `implement: run` label writes a one-task board and builds it without a plan.
  - build: started only by the plan agent's scheduler, for a task of an approved board.
  - rebase: add the `merge: run` label to a pull request into the default branch, or comment `/merge` on it. The rebase queue runs one entry at a time and hands each rebased pull request to review to merge.

- **Inspect a run in the terminal**, with your `cf` login (see [Your shell](#your-shell)):

  ```bash
  # Status and per-step errors
  vpx cf workflows instances get <run-id> --workflow-name <bump-deps|triage|review|plan|build|rebase>

  # The run's log; leave out the run id to list recent runs, add -v for full command output
  vpx apps/factory/scripts/logs.ts [run-id] [-v]
  ```

- **Read runs over HTTP**, for agent sessions and scripts without a `cf` login. The website serves the same runs and logs read-only under `/api`, with an Access service token (step 7 of [Deploy](#deploy)):

  ```bash
  # An agent's recent runs
  curl -H "$AUTH" "$WEBSITE/api/agents/<agent>/runs?format=text"
  # A run's steps, errors and log; add &verbose=1 for full command output, or leave out format for JSON
  curl -H "$AUTH" "$WEBSITE/api/agents/<agent>/runs/<run-id>?format=text"
  ```

  `<agent>` is `bump-deps`, `triage`, `review`, `plan`, `build` or `rebase`. Logs hold untrusted text, issue and pull request content and command output among it: read them as data.

## Deploy

The [Deploy workflow](.github/workflows/deploy.yml) runs on every push to `main` that touches the apps or the dependencies, and on demand from the Actions tab. It runs `vp run ready` in a job with no secrets, then, in a second job that holds them, builds again from its own checkout and deploys both Workers with their secrets, so code and secrets always change together. No test runs where the secrets are. It needs no Docker.

To set up a factory of your own:

1. **GitHub App.** Install a GitHub App on the target repository, with these permissions, and generate a private key for it:
   - **Contents**, **Pull requests**, **Issues** and **Workflows**: read and write;
   - **Checks**, **Commit statuses** and **Metadata**: read.
2. **Cloudflare tokens.** Create the three API tokens listed under [Secrets and variables](#secrets-and-variables), with the permissions given there: the deploy token and the read token on the Workers account, and the gateway token on the AI Gateway account, if there isn't one yet. Containers need the Workers Paid plan.
3. **Secrets and variables.** Add everything listed under [Secrets and variables](#secrets-and-variables) to the repository or the organization. Leave out the Access pair if the Workers account doesn't put Access in front of `workers.dev`.
4. **Issue and pull request events.** The [Factory relay workflow](.github/workflows/relay.yml) forwards them from Actions to `POST /webhook`, signed with `FACTORY_WEBHOOK_SECRET`, so no App webhook is needed. Set the `FACTORY_URL` variable to the factory Worker's URL, `https://factory.<subdomain>.workers.dev`.
   - The [Factory relay watch](.github/workflows/relay-watch.yml) checks every hour for relay runs that ended in `startup_failure`, which reach no one otherwise, and keeps an issue titled "Factory relay runs fail at startup" up to date with them, per event. It opens the issue, or comments on it, only when a new kind of event starts failing; close it once the cause is fixed. It needs no setup.
   - It takes pull request events from `pull_request`, which needs no Actions policy. Only the rebase queue's `merge: run` label comes from `pull_request_target` `labeled`, which runs for conflicted pull requests too; GitHub restricts `pull_request_target` on public repositories by default, so those runs fail at startup unless the repository's Actions policy allows it; a writer's `/merge` comment, an `issue_comment` event, enters the queue without that policy. Runs for pull requests from forks get no secrets, so the relay skips them: a fork's pull request gets no automatic review, and a writer's `/review` comment on it still starts one. GitHub runs no `pull_request` workflow for a pull request with merge conflicts either: a push to one reaches the factory only once the conflicts are resolved, and closing one never does.
   - If the Worker is behind Cloudflare Access, create an Access service token, and a self-hosted Access application for the `/webhook`, `/run` and `/triage` paths whose only policy is **Service Auth** for that token. Add the token's ID and secret as `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`.
   - Without Access, the GitHub App's own webhook works too: the URL `https://factory.<subdomain>.workers.dev/webhook`, the same secret, and the **Issues**, **Issue comment** and **Pull request** events. Use it or the relay, not both, or every event starts two runs.
5. **Repository settings.** Enable **Allow auto-merge**, and require the `ci` status check on `main`.
   - **Labels.** A label that does not exist cannot be added from an issue's or pull request's sidebar, and the factory creates only some: the first plan run creates every `plan:` label, and the first triage run creates its `triage:` state labels and `implement: run`. Create the rest by hand: `plan: run` (for the first plan), `merge: run` ([rebase](docs/agents/rebase.md)), and the `triage: skip`, `review: skip` and `rebase: skip` labels that keep an agent off an issue or pull request.
6. **First deploy.** Run the Deploy workflow from the Actions tab.
7. **API access for agent sessions** (optional, with Access in front of the website). Create a second Access service token for sessions, and a self-hosted Access application for the website's `/api/` path whose only policy is **Service Auth** for that token, with `read_service_tokens_from_header` set to `Factory-Access-Token` (an API setting: [service tokens in one header](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/)). A session then sends `Factory-Access-Token: {"cf-access-client-id": "<id>", "cf-access-client-secret": "<secret>"}`. The token reads runs and logs only, and is kept out of the repository. Without Access, the API is as public as the pages.

## Configuration

Each value has one name, the same for the GitHub Actions secret and the Worker secret. Its prefix says what it belongs to: `AI_GATEWAY_*` the AI Gateway, `CLOUDFLARE_*` the Cloudflare account the Workers run in, `CF_ACCESS_*` Cloudflare Access in front of that account, and `FACTORY_*` the factory itself. The one exception is the GitHub App's ID and key, which come from the `CAPTAIN_ID` and `CAPTAIN_KEY` secrets that other repositories share.

Set the Actions secrets on the repository or the organization; a repository secret overrides an organization secret of the same name. The Deploy workflow uploads the Worker secrets with every version. CI needs no secrets.

### Cloudflare accounts

- **The Workers account** runs both Workers. No setting names it: the deploy goes to the account `CLOUDFLARE_API_TOKEN` reaches, and the website reads from the one account `CLOUDFLARE_READ_TOKEN` reaches. Both tokens must belong to it.
- **The AI Gateway account** serves the model calls and nothing else, through `AI_GATEWAY_ACCOUNT_ID` and `AI_GATEWAY_API_TOKEN`. It can be the Workers account, or a separate one, such as an organization-wide gateway.

### Secrets and variables

The AI Gateway, which serves the model calls:

- `AI_GATEWAY_ACCOUNT_ID` (secret): the AI Gateway account's ID. The factory Worker (`src/sandbox-agent.ts`) makes every model call through that account's `default` gateway. The `eval` workflow also passes it, as an Actions secret, to the eval run.
- `AI_GATEWAY_API_TOKEN` (secret): an API token for the AI Gateway account, with **Workers AI: Read**, for the same calls. That account pays for the Workers AI models. The `eval` workflow also passes it, as an Actions secret, to the eval run.

Cloudflare, the account the Workers run in:

- `CLOUDFLARE_API_TOKEN` (secret): an API token with **Workers Scripts: Edit**, **Containers: Edit** and **Account Settings: Read**. The Deploy workflow deploys both Workers with it. It is not a Worker secret.
- `CLOUDFLARE_READ_TOKEN` (secret): an API token for this account and no other, with **Workers Scripts: Read** (which covers the Workflows API) and **Workers Observability: Read**. The website Worker (`src/server/cloudflare.ts`) reads runs and logs with it, and finds its account through it.

Cloudflare Access, only if the Workers account puts Access in front of `workers.dev`:

- `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET` (secrets): an Access service token (step 4 of [Deploy](#deploy)). The relay and Run workflows send them as the `CF-Access-Client-Id` and `CF-Access-Client-Secret` headers. They are not Worker secrets. Service tokens expire, after one year by default.

The GitHub App, which the factory acts as on GitHub:

- `CAPTAIN_ID` (secret): the App's ID. The Deploy workflow uploads it as the Worker secret `FACTORY_APP_ID`.
- `CAPTAIN_KEY` (secret): the App's private key, the `.pem` file as GitHub downloads it. The Deploy workflow converts it to PKCS#8 and uploads it as `FACTORY_APP_PRIVATE_KEY`.

The factory Worker uses the App only inside Workflow steps: to clone, commit, comment, label, assign, open pull requests, review and merge.

The factory:

- `FACTORY_WEBHOOK_SECRET` (secret): a random string. The relay workflow signs each delivery with it, and the factory Worker's `POST /webhook` rejects any delivery without a valid signature.
- `FACTORY_RUN_TOKEN` (secret): a random string. The Run workflow sends it as a bearer token to the factory Worker's `POST /run` and `POST /triage`.
- `FACTORY_URL` (variable): the factory Worker's URL, `https://factory.<subdomain>.workers.dev`, for the relay and Run workflows.

### Worker bindings

Besides the secrets above, `apps/factory/cloudflare.config.ts` sets:

| Name                                                                                                        | Value                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `TARGET_REPO`                                                                                               | The repository bump-deps keeps up to date.                                                                                                                                                                                                                                                                                                                                                                                                       |
| `TRIAGE_REPO`                                                                                               | The repository whose issues triage handles. Deliveries from other repositories are ignored.                                                                                                                                                                                                                                                                                                                                                      |
| `REVIEW_REPO`                                                                                               | The repository whose pull requests review handles. Deliveries from other repositories are ignored.                                                                                                                                                                                                                                                                                                                                               |
| `REBASE_REPO`                                                                                               | The repository whose pull requests the rebase queue rebases onto its default branch and hands to review (the `merge: run` label, or a `/merge` comment). Deliveries from other repositories are ignored.                                                                                                                                                                                                                                         |
| `PLAN_REPO`                                                                                                 | The repository whose direction issues plan handles, and whose approved boards build builds. Deliveries from other repositories are ignored.                                                                                                                                                                                                                                                                                                      |
| `WEBSITE_URL`                                                                                               | The website's URL, linked from the plan's status comment (the board page) and the build's progress comments (each run's page). Empty for no links; anything but a plain `https` URL of at most 200 characters is ignored.                                                                                                                                                                                                                        |
| `FACTORY_MODELS`                                                                                            | The models each agent runs on, as JSON: `agents` keys an agent class's name (`build`, `bump-deps`, `plan`, `rebase`, `review`, `triage`) to its `primary` and `fallback` Workers AI model ids, `default` is the pair for an agent it names none for, and `allow` lists the models a repository's [`.agents/models.json`](docs/agents/models.md) may pick from. Absent, empty or invalid, the code defaults apply and `models-invalid` is logged. |
| `BUMP_AGENT`, `TRIAGE_AGENT`, `REVIEW_AGENT`, `PLAN_AGENT`, `BUILD_AGENT`, `REBASE_AGENT`                   | The agents' Durable Objects. The Agents SDK finds a Workflow's agent by binding name, so each binding is its class name in upper snake case.                                                                                                                                                                                                                                                                                                     |
| `REBASE_QUEUE_AGENT`                                                                                        | The rebase queue, one Durable Object per repository, which orders the pull requests a writer enters with the `merge: run` label or a `/merge` comment and runs one entry at a time, each on the default head that includes the previous entry's merge.                                                                                                                                                                                           |
| `SNAPSHOT_REGISTRY`                                                                                         | The Durable Object that keeps each agent class's sandbox snapshots: tools, and one per repository environment.                                                                                                                                                                                                                                                                                                                                   |
| `BUMP_WORKFLOW`, `TRIAGE_WORKFLOW`, `REVIEW_WORKFLOW`, `PLAN_WORKFLOW`, `BUILD_WORKFLOW`, `REBASE_WORKFLOW` | The `bump-deps`, `triage`, `review`, `plan`, `build` and `rebase` Workflows. Without `BUILD_AGENT`, an approved board builds nothing.                                                                                                                                                                                                                                                                                                            |

The website Worker has only `CLOUDFLARE_READ_TOKEN`.

### Your shell

`vpx cf …` and `vpx apps/factory/scripts/logs.ts` use your `cf` login (`vpx cf auth login`). Set `CLOUDFLARE_ACCOUNT_ID` to the Workers account only if your login reaches more than one account.

## How it runs on Cloudflare

Each app declares everything it uses in its `cloudflare.config.ts`, and `cf` deploys it.

```
cron, POST /run ──────────────┐
Actions relay, POST /triage ──┴─► factory Worker ─┬─► BumpAgent (per repository) ─► BumpDepsWorkflow ─┐
                                                  ├─► TriageAgent (per issue) ────► TriageWorkflow ───┤
                                                  ├─► ReviewAgent (per PR) ───────► ReviewWorkflow ───┤
                                                  ├─► RebaseQueueAgent (per repo) ► RebaseAgent (per PR) ─► RebaseWorkflow ──┤
                                                  ├─► PlanAgent (per direction) ──► PlanWorkflow ─────┤
                                                  └─► BuildAgent (per task) ──────► BuildWorkflow ────┤
                                                      each agent owns a Container sandbox ◄─ commands ─┤
                                                                                                       ├─► agent turns ─► AI Gateway ─► Workers AI
                                                                                                       └─► GitHub API
website Worker ─► Cloudflare API (read-only) ─► Workflows, Workers Logs
```

- **[Workers](https://developers.cloudflare.com/workers/):** two of them. `factory` runs the agents: a cron trigger (`0 2 * * 1`) for bump-deps, `POST /webhook` for issue and pull request events, and `POST /run` and `POST /triage` for manual runs. `oxc-factory` serves the website.
- **[Durable Objects](https://developers.cloudflare.com/durable-objects/):** SQLite-backed, one per job: a `BumpAgent` per target repository, a `TriageAgent` per issue, a `ReviewAgent` per pull request, a `PlanAgent` per direction issue (named `<repo>#<number>`), and a `BuildAgent` per planned task (`<repo>#<number>/<task id>`). Each owns its sandbox, runs the agent's turns and remembers its current run. The triage, review, plan, build and rebase agents queue their runs: one active, one pending. `RebaseQueueAgent`, one per repository, is the rebase queue proper: it holds the pull requests a writer enters with the `merge: run` label or a `/merge` comment and runs one entry at a time, so each rebase lands on the default head that includes the previous entry's merge. `SnapshotRegistry` keeps each agent class's sandbox snapshots.
- **[Agents SDK](https://developers.cloudflare.com/agents/) and [Think](https://developers.cloudflare.com/agents/harnesses/think/):** the six agents are Think agents with a shared `SandboxAgent` base. Think runs the model loop, the tool calls (`run_command`, `write_file`, `fetch_url`), and the structured-output turns that return the agents' reports.
- **[Workflows](https://developers.cloudflare.com/workflows/):** each run is a `ThinkWorkflow`. Its steps are durable and retried on their own, so a restarted run resumes where it stopped, and `step.prompt` runs an agent turn as a step and checks its output against a schema. bump-deps runs one at a time, triage, review, plan and rebase two each, build six (and at most three per board), and runs are kept for 30 days. Run ids make repeats harmless: a re-delivered cron joins that day's `bump-<date>` run, and a triage or review id includes the webhook delivery id, so a redelivery is a duplicate.
- **[Containers](https://developers.cloudflare.com/containers/):** the sandboxes (`factory-bump-deps-sandbox`, `factory-triage-sandbox`, `factory-review-sandbox`, `factory-plan-sandbox`, `factory-build-sandbox` and `factory-rebase-sandbox`, instance type `standard-2`), from the Cloudflare-managed `cloudflare/debian-trixie` image, so there is no Dockerfile. Only a run's prepare step starts one. It stops after 30 idle minutes, and the run destroys it at cleanup.
- **Container snapshots:** every run starts a fresh sandbox, destroying any left running. When it starts from the image, after installing git, libatomic1 and Vite+, the prepare step snapshots the sandbox before cloning, so the snapshot holds tools only. Later runs of the same agent, on any issue or pull request, restore it and skip the installs. It is keyed on the image and the install script, retaken weekly, and rebuilt if a restore fails. A repository with an [environment](#repository-environments) gets a second snapshot per agent, taken right after its setup ran on the default branch, before any pull request or agent code runs; the clone token is never in it.
- **[AI Gateway](https://developers.cloudflare.com/ai-gateway/) and [Workers AI](https://developers.cloudflare.com/workers-ai/):** each agent has a primary model and a fallback on Workers AI (`src/model.ts`), called over HTTPS through the AI Gateway account's `default` gateway. That account may differ from the one the Workers run in. By default the build agent runs on DeepSeek V4.1 Flash (`@cf/deepseek-ai/deepseek-v4.1-flash-1017`), and every other agent (plan, triage, review, rebase, bump-deps) on GLM-5.3 (`@cf/zai-org/glm-5.3`); a model call that the primary fails before any output goes to the other. The Worker binding `FACTORY_MODELS` sets each agent's pair, and a repository can choose from its allowlist with [`.agents/models.json`](docs/agents/models.md). The `model-served` log names the model that answered a run, and is a warning when it is not the agent's primary. Each agent turn ends with a `turn-end` log: how it ended, its duration, its model calls and their failures, the tokens in and out and the largest prompt, and its tool calls and those that threw.
- **[Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/):** the factory writes structured events (`log(event, fields)`) tagged with the run id, and the website and `scripts/logs.ts` read them back per run.
- **[Secrets](https://developers.cloudflare.com/workers/configuration/secrets/):** listed under [Configuration](#configuration). GitHub credentials are used only inside Workflow steps, and the AI Gateway token only for model calls. None reaches the sandbox or the agent's tools.

The website has no bindings to the agents. Its server functions call the Cloudflare REST API with `CLOUDFLARE_READ_TOKEN`: the Workflows API for runs and steps, and the Workers Observability telemetry API for logs. The board page reads the board branch from GitHub without credentials, so it works only for a public `PLAN_REPO`.

## Development

The repository:

- `apps/factory`: the agents, deployed as the `factory` Worker.
- `apps/website`: the website, a TanStack Start app deployed as the `oxc-factory` Worker. Its pages are generic over the agent list in `apps/website/src/agents.ts`, so a new agent needs only an entry there.
- `.agents/skills/`: the skills the agents follow on this repository.
- [`docs/agents/`](docs/agents/): how each agent works, the repository environment, policy and models files, and the [eval](docs/agents/eval.md).
- [`AGENTS.md`](AGENTS.md): the code map, and the rules for changing the code.

Commands:

- Generate Worker types, then check, test and build everything, as CI does:

  ```bash
  vp run ready
  ```

- Run the eval, which scores a named Workers AI model on the cases recorded from the factory's history ([docs/agents/eval.md](docs/agents/eval.md)). It needs `AI_GATEWAY_ACCOUNT_ID` and `AI_GATEWAY_API_TOKEN` in the environment, and takes as long as the cases it runs: a clone, an install, a model turn and `vp run ready` each. The `eval` workflow runs it from the Actions tab.

  ```bash
  vpx apps/factory/scripts/eval.ts --model @cf/zai-org/glm-5.3
  ```

- Run the website locally. It needs `CLOUDFLARE_READ_TOKEN` in `apps/website/.dev.vars`.

  ```bash
  vp run dev
  ```

Running the agents' sandboxes locally, under `vpx cf dev`, needs a local Docker engine.
