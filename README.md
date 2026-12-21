# oxc-factory

An autonomous software factory for open source projects: AI agents that do a project's routine maintenance without a human in the loop. They upgrade dependencies, triage issues and hand confirmed bugs on to be fixed, and review pull requests. They also plan and build larger changes that a maintainer approves. The factory merges their work when its rules allow. It runs on Cloudflare.

**This repository's factory:** [oxc-factory.void.app](https://oxc-factory.void.app) shows every agent's runs, steps and logs. It is public, `/api` included. The agents' own Worker, `factory.bchen-individual-account.workers.dev`, has no pages. It answers only the GitHub events and manual runs sent to it, and it answers `Not found` to anything else.

**It dogfoods itself.** The factory maintains this repository. If a job here has no agent, we build one.

## What it does

| Agent                                 | Runs when                                                          | What it does                                                                                                                                                                                                                                                                |
| ------------------------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [bump-deps](docs/agents/bump-deps.md) | Mondays at 02:00 UTC, or on demand                                 | Upgrades dependencies and toolchain pins, fixes what breaks, and opens a pull request. Review reviews it, and the factory merges it when the policy lists every changed path, each file passes the check for its kind, and CI passes.                                       |
| [triage](docs/agents/triage.md)       | An issue is opened or reopened                                     | Reproduces a bug, finds its cause, and hands it to the plan agent, which writes a one-task board that waits for a writer's `plan: approved`. Evaluates a feature request and assigns it to its code owner.                                                                  |
| [review](docs/agents/review.md)       | A pull request is opened, pushed to, or marked ready               | Reviews the change. It merges what it approves when a maintainer or the build agent wrote it.                                                                                                                                                                               |
| [plan](docs/agents/plan.md)           | A maintainer labels an issue `plan: run`                           | Turns a direction issue into a task board on a branch. When a maintainer adds `plan: approved`, it schedules the board's tasks, in dependency order, until each is merged. `implement: run` builds a scoped issue as one task, without a plan.                              |
| [build](docs/agents/build.md)         | The plan agent schedules a task                                    | Builds one task of an approved board within its file area, and opens a pull request for review. It runs fix rounds on review findings, on conflicts, and on a writer's `/fix` comment on the pull request. By default, a person merges it.                                  |
| [rebase](docs/agents/rebase.md)       | A writer labels a pull request `merge: run` or comments `/merge`   | Rebases the pull request onto the default branch's head, resolves its conflicts, and hands it to review to merge. Review merges it on the writer's label or `/merge`, or on the author's own push or `/review`. It uses GitHub's merge queue where the branch requires one. |
| [captain](docs/agents/captain.md)     | A maintainer comments `@oxc-captain …` on an issue or pull request | Answers that one request, read-only. It reads the issue or pull request, its code, its checks and its logs, and asks for a sandbox or git history only when it needs them. It posts one reply, and opens no issue, adds no label and changes nothing else.                  |

Each agent follows a skill that the repository commits, `.agents/skills/<agent>/SKILL.md`, in the [Agent Skills](https://agentskills.io) format. The skill says what to do on that repository. Every agent's prompt also carries the factory's command reference, each command and label a person can write with where it works, who may use it and what blocks it, so the agent can point a person to the command that works even where a repository commits no skill. The factory enforces the rules that hold on every repository:

- **Agents hold no credentials.** An agent works in a Linux sandbox with a clone of the repository and no tokens. Every write to GitHub (commits, comments, labels, assignees, reviews, merges) is a Workflow step that the agent cannot reach.
- **Untrusted text stays data.** Anyone can write an issue, a pull request or a comment. The agent is told so, but the protection does not depend on that. Mentions in the agent's text never notify anyone, and labels and assignees come from the repository, not from the agent.
- **The factory checks the agent's work.** It runs `vp run ready` itself before it opens a pull request.
- **The factory decides what merges.** Without a human, it merges only approved pull requests from maintainers, and the build agent's own pull requests where the repository's policy lists every changed path. It never merges a change to `.github/`, `.agents/` or `.vite-hooks/`.

The models are on Workers AI, and the factory calls them through AI Gateway. The build agent runs on DeepSeek V4.1 Flash with GLM-5.3 as its fallback. The other agents run on GLM-5.3 with DeepSeek V4.1 Flash as their fallback.

[`docs/agents/`](docs/agents/) explains how each agent works, and how to use it on a repository.

## Running and inspecting

- **Watch runs on the website.** [This repository's](https://oxc-factory.void.app) lists each agent's runs with their status, steps and errors. It also shows the full log of each run: every sandbox command, the agent's report, and what the factory posted. Active runs refresh live. Each plan board has a page at `/plans/<issue>`. It shows the board's tasks with their state, pull requests and build runs, its questions and answers, and the approval and sandbox budget. The page reads all of this from the board branch.
- **Start a run now:**
  - bump-deps: run the [Run an agent workflow](.github/workflows/run.yml) from the Actions tab without an issue number, or create the instance yourself:

    ```bash
    vpx cf workflows instances create bump-deps --body '{"instance_id":"bump-manual-<id>","params":{"date":"<YYYY-MM-DD>","__agentName":"<owner/repo>","__agentBinding":"BUMP_AGENT","__workflowName":"BUMP_WORKFLOW"}}'
    ```

  - triage: comment `/triage` on the issue, or run the Run an agent workflow with the issue's number, which calls `POST /triage` with `{"issue": <number>}`. Both go through the issue's run queue.
  - review: comment `/review` on the pull request.
  - plan: add the `plan: run` label to the issue. Approve with the `plan: approved` label, which starts building the board's tasks. `plan: stop` pauses the build, and `plan: approved` again resumes it. For a scoped issue, the `implement: run` label writes a one-task board and builds it without a plan.
  - build: only the plan agent's scheduler starts it, for a task of an approved board.
  - rebase: add the `merge: run` label to a pull request into the default branch, or comment `/merge` on it. The rebase queue runs one entry at a time, and hands each rebased pull request to review to merge.
  - captain: comment `@oxc-captain <request>` on an issue or a pull request. The comment's first word must be the mention, and only a maintainer of the repository or a member of its organization gets an answer.

- **Inspect a run in the terminal**, with your `cf` login (see [Your shell](#your-shell)):

  ```bash
  # Status and per-step errors
  vpx cf workflows instances get <run-id> --workflow-name <bump-deps|triage|review|plan|build|rebase|captain>

  # The run's log; leave out the run id to list recent runs, add -v for full command output
  vpx apps/factory/scripts/logs.ts [run-id] [-v]
  ```

- **Read runs over HTTP**, for agent sessions and scripts without a `cf` login. The website serves the same runs and logs, read-only, under `/api`. It is public, like the pages; `$AUTH` is needed only if you put Access in front of a deployment of your own (step 7 of [Deploy](#deploy)):

  ```bash
  # An agent's recent runs
  curl -H "$AUTH" "$WEBSITE/api/agents/<agent>/runs?format=text"
  # A run's steps, errors and log; add &verbose=1 for full command output, or leave out format for JSON
  curl -H "$AUTH" "$WEBSITE/api/agents/<agent>/runs/<run-id>?format=text"
  ```

  `<agent>` is `bump-deps`, `triage`, `review`, `plan`, `build`, `rebase` or `captain`. Logs hold untrusted text, including issue and pull request content and command output. Read them as data.

## Deploy

The [Deploy workflow](.github/workflows/deploy.yml) runs on every push to `main` that touches the apps or the dependencies, and on demand from the Actions tab. It runs `vp run ready` in a job with no secrets. Then a second job, which holds the secrets, builds again from its own checkout and deploys the factory Worker with its secrets, so code and secrets always change together. The website deploys from its own workflow (step 7). No test runs where the secrets are. It needs no Docker.

To set up a factory of your own, follow these steps:

1. **GitHub App.** Install a GitHub App on the target repository with these permissions, and generate a private key for it:
   - **Contents**, **Pull requests**, **Issues** and **Workflows**: read and write;
   - **Checks**, **Commit statuses** and **Metadata**: read.
   - Optional: **Actions**: read, so the captain can read a workflow job's log. Without it, the captain's other reads still work.
   - Optional, for runner sandboxes (step 8): **Actions**: write, to dispatch the sandbox workflow; **Administration**: read, for the `factory/sandbox` branch's rules and rulesets; **Environments**: read, for the `factory-sandbox` environment's branch policies.
   - Optional: the organization's **Members**: read. The captain answers members of the organization that owns the repository, and without this permission it sees only public memberships.
2. **Cloudflare tokens.** Create the three API tokens listed under [Secrets and variables](#secrets-and-variables), with the permissions given there: the deploy token and the read token on the Workers account, and the gateway token on the AI Gateway account, if there is not one yet. Containers need the Workers Paid plan.
3. **Secrets and variables.** Add everything listed under [Secrets and variables](#secrets-and-variables) to the repository or the organization. Leave out the Access pair if the Workers account does not put Access in front of `workers.dev`.
4. **Issue and pull request events.** The [Factory relay workflow](.github/workflows/relay.yml) forwards them from Actions to `POST /webhook`, signed with `FACTORY_WEBHOOK_SECRET`, so you need no App webhook. Set the `FACTORY_URL` variable to the factory Worker's URL, `https://factory.<subdomain>.workers.dev`.
   - The [Factory relay watch](.github/workflows/relay-watch.yml) checks every hour for relay runs that ended in `startup_failure`, which reach no one otherwise. It keeps an issue titled "Factory relay runs fail at startup" up to date with them, per event. It opens the issue, or comments on it, only when a new kind of event starts failing. Close the issue once the cause is fixed. It needs no setup.
   - The relay takes pull request events from `pull_request`, which needs no Actions policy. Only the rebase queue's `merge: run` label comes from `pull_request_target` `labeled`, which runs for conflicted pull requests too. GitHub restricts `pull_request_target` on public repositories by default, so those runs fail at startup unless the repository's Actions policy allows it. A writer's `/merge` comment, an `issue_comment` event, enters the queue without that policy. Runs for pull requests from forks get no secrets, so the relay skips them. A fork's pull request gets no automatic review, but a writer's `/review` comment on it still starts one. GitHub also runs no `pull_request` workflow for a pull request with merge conflicts. A push to such a pull request reaches the factory only after the conflicts are resolved, and closing one never reaches it.
   - If the Worker is behind Cloudflare Access, create an Access service token. Also create a self-hosted Access application for the `/webhook`, `/run` and `/triage` paths, whose only policy is **Service Auth** for that token. Add the token's ID and secret as `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`.
   - Without Access, the GitHub App's own webhook works too. Use the URL `https://factory.<subdomain>.workers.dev/webhook`, the same secret, and the **Issues**, **Issue comment** and **Pull request** events. Use it or the relay, not both, or every event starts two runs.
5. **Repository settings.** Require the `ci` status check on `main`. Nothing needs GitHub's **Allow auto-merge**: the factory merges a reviewed commit itself, or adds it to the base branch's merge queue.
   - **Labels.** You cannot add a label that does not exist from an issue's or pull request's sidebar, and the factory creates only some labels. The first plan run creates every `plan:` label. The first triage run creates its `triage:` state labels and `implement: run`. Create the rest by hand: `plan: run` (for the first plan), `merge: run` ([rebase](docs/agents/rebase.md)), and the `triage: skip`, `review: skip` and `rebase: skip` labels that keep an agent off an issue or pull request.
6. **First deploy.** Run the Deploy workflow from the Actions tab.
7. **The website.** It deploys to a Void Cloud project from the [Deploy website workflow](.github/workflows/void-deploy.yml), with a short-lived GitHub OIDC token instead of a stored one. Once: `void connect https://api.void.cloud`, a first `void deploy --platform void --project <slug>` from `apps/website` (it creates the project; commit `apps/website/.void/project.json`), `void secret put CLOUDFLARE_READ_TOKEN --project <slug>`, and `void github connect <slug> --repo <owner/repo> --branch main --executor github_actions --workflow .github/workflows/void-deploy.yml`, which lets only that workflow deploy. Change `VOID_PROJECT` in the workflow and the factory's `WEBSITE_URL` to your project. The site is public, `/api` included: its pages already show the same runs and logs, and every request spends the read token's Cloudflare API rate limit. Void Cloud has no per-path Access; put the project behind Zero Trust once your platform offers it if you want it private.
8. **Runner sandboxes (optional).** By default an agent's sandbox is a Cloudflare container. A repository can run it on its own GitHub-hosted runner instead, with `sandbox.backend` set to `runner` in its [`.agents/environment.json`](docs/agents/environments.md): the factory dispatches one fixed workflow on a `factory/sandbox` branch, and the job's relay dials back to the Worker's `/sandbox` route. The workflow's shape is the factory's, so the factory refuses to dispatch a copy that differs from your default branch's, or one its lint refuses. To adopt it:
   - **The relay.** Copy the relay from this repository to your own, unchanged and at the same paths: the action directory [`.github/actions/sandbox-relay/`](.github/actions/sandbox-relay/) (its `action.yml`, `relay.js`, `probe.js` and `controls/`), the self-test workflow [`.github/workflows/sandbox-relay-test.yml`](.github/workflows/sandbox-relay-test.yml), and the protocol fixture the self-test reads, `apps/factory/src/runner/protocol.fixture.json`. Merge them, then cut and protect the relay tag, as the tags bullet below says; the workflow's relay step must name your repository, not this one, because the factory refuses a relay that is not the repository's own.
   - **The workflow.** Copy [`.github/actions/sandbox-relay/factory-sandbox.yml`](.github/actions/sandbox-relay/factory-sandbox.yml) to `.github/workflows/factory-sandbox.yml` on your default branch, edit its setup steps (the toolchain and the cache key) to match your CI, and set its relay step to your repository and a relay tag, as the tags bullet below says; then merge it. Then create the `factory/sandbox` branch at that commit with the same file, byte for byte.
   - **The branch.** Protect `factory/sandbox` with a ruleset that blocks updates, deletions and force-pushes, with no bypass actor but admins, and not the App. The factory refuses to dispatch unless all three rules apply to the branch.
   - **The environment.** Create the `factory-sandbox` environment with exactly one deployment branch policy, whose name is exactly `factory/sandbox` (no wildcard), and leave protected branches off.
   - **No OIDC trust policy.** Set no OIDC trust policy that matches `factory/sandbox` or `factory-sandbox`. A policy that exchanges a GitHub OIDC token for a credential elsewhere, as a deploy's does, must not accept this branch or this environment, so a job's token is worth only the factory's `/sandbox` route.
   - **The relay's tags.** Point the workflow's relay step at your own repository (`<owner>/<repo>/.github/actions/sandbox-relay`): the factory refuses a relay that is not the repository's own. Cut the first relay tag (`sandbox-relay-v1`, matching `sandbox-relay-v*`) at the merged relay's commit, set the workflow's relay pin to that commit with the tag in its comment, and protect the tags with a ruleset that blocks updates and deletions and names no bypass actor but admins, and not the App. The factory refuses a pin that no relay tag points at.
   - **Access.** If Cloudflare Access is in front of `workers.dev`, add an Access **Bypass** application for `/sandbox`: the runner's job carries no Access service token, and the route's own check is its sign-in.
   - **The backend.** `FACTORY_SANDBOX_BACKENDS` is the deployment's list of allowed backends. This repository's production deployment keeps `container`, so the runner stays off there until the checklist below passes; widening it is a separate pull request by a person. A deployment that allows only `runner` needs no container bindings: the runner path never starts or requires one, and a `container` ask on it fails with a fixed reason.
   - **Bumps.** bump-deps never bumps the relay pin, so a relay security release is applied by a person, in a pull request that changes the pin and the tag together.
   - **The checklist.** A person runs these before the deployment allows the runner:
     - The relay's self-test (`.github/workflows/sandbox-relay-test.yml`) runs from the Actions tab in a real job, and every probe fails inside the sandbox while its control succeeds outside.
     - A test repository gets a triage, a build that goes through a fix round, and a review on its runner: each run's log shows the relay connect, and each one reaches GitHub.
     - A burst of events holds no more than `sandbox.max_jobs` jobs at once (default 4): the runs beyond it wait their turn.
     - A job cancelled from the Actions tab ends its run as `sandbox-lost`, with a retry.
     - After the deploy, `/sandbox` answers outside Cloudflare Access, and a request without a token is refused.
     - `factory/sandbox`'s rulesets name no bypass actor but admins. The App holds Administration read, which cannot read a bypass list, so the factory accepts an absent one and a person confirms it.

## Configuration

Each value has one name, the same for the GitHub Actions secret and the Worker secret. Its prefix says what it belongs to: `AI_GATEWAY_*` is the AI Gateway, `CLOUDFLARE_*` is the Cloudflare account the Workers run in, `CF_ACCESS_*` is Cloudflare Access in front of that account, and `FACTORY_*` is the factory itself. The one exception is the GitHub App's ID and key. They come from the `CAPTAIN_ID` and `CAPTAIN_KEY` secrets that other repositories share.

Set the Actions secrets on the repository or the organization. A repository secret overrides an organization secret of the same name. The Deploy workflow uploads the Worker secrets with every version. CI needs no secrets.

### Cloudflare accounts

- **The Workers account** runs the factory Worker. No setting names it. The deploy goes to the account that `CLOUDFLARE_API_TOKEN` reaches, and the website reads from the one account that `CLOUDFLARE_READ_TOKEN` reaches. Both tokens must belong to it.
- **The AI Gateway account** serves the model calls and nothing else, through `AI_GATEWAY_ACCOUNT_ID` and `AI_GATEWAY_API_TOKEN`. It can be the Workers account, or a separate account, such as an organization-wide gateway.

### Secrets and variables

The AI Gateway, which serves the model calls:

- `AI_GATEWAY_ACCOUNT_ID` (secret): the AI Gateway account's ID. The factory Worker (`src/sandbox-agent.ts`) makes every model call through that account's `default` gateway. The `eval` workflow also passes it, as an Actions secret, to the eval run.
- `AI_GATEWAY_API_TOKEN` (secret): an API token for the AI Gateway account, with **Workers AI: Read**, for the same calls. That account pays for the Workers AI models. The `eval` workflow also passes it, as an Actions secret, to the eval run.

Cloudflare, the account the Workers run in:

- `CLOUDFLARE_API_TOKEN` (secret): an API token with **Workers Scripts: Edit**, **Containers: Edit** and **Account Settings: Read**. The Deploy workflow deploys the factory Worker with it. It is not a Worker secret.
- `CLOUDFLARE_READ_TOKEN`: an API token for this account and no other, with **Workers Scripts: Read** (which covers the Workflows API) and **Workers Observability: Read**. The website (`src/server/cloudflare.ts`) reads runs and logs with it, and finds its account through it. It is a secret on the website's Void Cloud project (`void secret put`), not an Actions secret.

Cloudflare Access, only if the Workers account puts Access in front of `workers.dev`:

- `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET` (secrets): an Access service token (step 4 of [Deploy](#deploy)). The relay and Run workflows send them as the `CF-Access-Client-Id` and `CF-Access-Client-Secret` headers. They are not Worker secrets. Service tokens expire, by default after one year.

The GitHub App, which the factory acts as on GitHub:

- `CAPTAIN_ID` (secret): the App's ID. The Deploy workflow uploads it as the Worker secret `FACTORY_APP_ID`.
- `CAPTAIN_KEY` (secret): the App's private key, the `.pem` file as GitHub downloads it. The Deploy workflow converts it to PKCS#8 and uploads it as `FACTORY_APP_PRIVATE_KEY`.

The factory Worker uses the App only inside Workflow steps: to clone, commit, comment, label, assign, open pull requests, review and merge.

The factory:

- `FACTORY_WEBHOOK_SECRET` (secret): a random string. The relay workflow signs each delivery with it, and the factory Worker's `POST /webhook` rejects any delivery without a valid signature.
- `FACTORY_RUN_TOKEN` (secret): a random string. The Run workflow sends it as a bearer token to the factory Worker's `POST /run` and `POST /triage`.
- `FACTORY_URL` (variable): the factory Worker's URL, `https://factory.<subdomain>.workers.dev`, for the relay and Run workflows.

### Worker bindings

`apps/factory/cloudflare.config.ts` sets these, besides the secrets above:

| Name                                                                                                                            | Value                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TARGET_REPO`                                                                                                                   | The repositories the old bump-deps agent served, as a list separated by commas; the cron and `POST /run` no longer read it (the weekly upgrade runs in each `PLAN_REPO` repository). The first is the factory's own: it holds the captain's allowlist (`.agents/captain.json`).                                                                                                                                                                                                 |
| `TRIAGE_REPO`                                                                                                                   | The repositories whose issues triage handles, as a list separated by commas. Deliveries from other repositories are ignored.                                                                                                                                                                                                                                                                                                                                                    |
| `REVIEW_REPO`                                                                                                                   | The repositories whose pull requests review handles, as a list separated by commas. Deliveries from other repositories are ignored.                                                                                                                                                                                                                                                                                                                                             |
| `REBASE_REPO`                                                                                                                   | The repositories whose pull requests the rebase queue rebases onto their default branch and hands to review (the `merge: run` label, or a `/merge` comment), as a list separated by commas. Each repository has its own queue. Deliveries from other repositories are ignored.                                                                                                                                                                                                  |
| `PLAN_REPO`                                                                                                                     | The repositories whose direction issues plan handles, and whose approved boards build builds, as a list separated by commas. Deliveries from other repositories are ignored. The cron and `POST /run` start the weekly dependency upgrade in each one.                                                                                                                                                                                                                          |
| `CAPTAIN_REPO`                                                                                                                  | The repositories whose issues and pull requests the captain answers on, as a list separated by commas. Deliveries from other repositories are ignored.                                                                                                                                                                                                                                                                                                                          |
| `WEBSITE_URL`                                                                                                                   | The website's URL, linked from the plan's status comment (the board page) and the build's progress comments (each run's page). Leave it empty for no links. The factory ignores anything but a plain `https` URL of at most 200 characters.                                                                                                                                                                                                                                     |
| `FACTORY_URL`                                                                                                                   | The factory Worker's own URL, `https://factory.<subdomain>.workers.dev`. It is also the audience a sandbox relay's GitHub OIDC token must name: the relay asks GitHub for a token with this audience, and the `/sandbox` route checks the token's `aud` against this binding, never against the request's origin.                                                                                                                                                               |
| `FACTORY_MODELS`                                                                                                                | The models each agent runs on, as JSON. `agents` maps an agent class's name (`build`, `bump-deps`, `captain`, `plan`, `rebase`, `review`, `triage`) to its `primary` and `fallback` Workers AI model ids. `default` is the pair for an agent that `agents` does not name. `allow` lists the models that a repository's [`.agents/models.json`](docs/agents/models.md) may pick from. If it is absent, empty or invalid, the code defaults apply and `models-invalid` is logged. |
| `FACTORY_MAX_INSTANCE`                                                                                                          | The largest sandbox instance a repository's [`.agents/environment.json`](docs/agents/environments.md) may ask for: a Cloudflare instance type (`lite`, `basic`, `standard-1` to `standard-4`). An ask above it runs at it.                                                                                                                                                                                                                                                      |
| `FACTORY_MAX_BUILD_MS`                                                                                                          | The longest environment build, in milliseconds, a repository may ask for (`1800000`, 30 minutes). The factory cuts a cap above 45 minutes, so no build outruns the prepare step's 50.                                                                                                                                                                                                                                                                                           |
| `FACTORY_MAX_CACHE_BYTES`                                                                                                       | The largest build cache the deployment keeps for one repository, in bytes (`21474836480`, 20 GiB, the sandbox's disk).                                                                                                                                                                                                                                                                                                                                                          |
| `FACTORY_MAX_FILED_PER_DAY`                                                                                                     | The most issues the factory may file itself for one repository in a day (`5`), besides the 2 it keeps for a red default branch and a stuck run. A repository's `self_filing_max_per_day` only lowers it.                                                                                                                                                                                                                                                                        |
| `FACTORY_SANDBOX_BACKENDS`                                                                                                      | The sandbox backends a repository's [`.agents/environment.json`](docs/agents/environments.md) may ask for, separated by commas: `container` (the Cloudflare container) or `runner` (the repository's own GitHub-hosted runner). Absent, empty or invalid allows the container only. A backend the deployment does not allow fails the run with a fixed reason. This repository's production deployment keeps `container`.                                                       |
| `BUMP_AGENT`, `TRIAGE_AGENT`, `REVIEW_AGENT`, `PLAN_AGENT`, `BUILD_AGENT`, `REBASE_AGENT`, `CAPTAIN_AGENT`                      | The agents' Durable Objects. The Agents SDK finds a Workflow's agent by binding name, so each binding is its class name in upper snake case.                                                                                                                                                                                                                                                                                                                                    |
| `REBASE_QUEUE_AGENT`                                                                                                            | The rebase queue, one Durable Object per repository. It orders the pull requests that a writer enters with the `merge: run` label or a `/merge` comment. It runs one entry at a time, each on the default head that includes the previous entry's merge.                                                                                                                                                                                                                        |
| `FILING_AGENT`                                                                                                                  | The filing records, one Durable Object per repository: the map from a report's key to the issue it filed, the day's ledger and its kept reports, the boards the sweep watches, and the key's pending open. It holds no credential and calls GitHub never: every read and write is a Workflow step's.                                                                                                                                                                            |
| `SNAPSHOT_REGISTRY`                                                                                                             | The Durable Object that keeps each agent class's sandbox snapshots: tools, and one per repository environment.                                                                                                                                                                                                                                                                                                                                                                  |
| `RUNNER_COORDINATOR`                                                                                                            | The runner sandboxes' Durable Object, one per repository, keyed by the repository's numeric id: its runner slots (the repository's `sandbox.max_jobs`), the runs dispatched and not yet released, the relay's socket and its connection budget. A plain Durable Object: it holds no container.                                                                                                                                                                                  |
| `SANDBOX_RATE_LIMIT`                                                                                                            | The `/sandbox` route's global limit, keyed by the connecting IP and never by the token: 300 WebSocket upgrades a minute per IP, so a flood of junk tokens spends its share too. A deployment that does not bind it refuses every upgrade.                                                                                                                                                                                                                                       |
| `BUMP_WORKFLOW`, `TRIAGE_WORKFLOW`, `REVIEW_WORKFLOW`, `PLAN_WORKFLOW`, `BUILD_WORKFLOW`, `REBASE_WORKFLOW`, `CAPTAIN_WORKFLOW` | The `bump-deps`, `triage`, `review`, `plan`, `build`, `rebase` and `captain` Workflows. Without `BUILD_AGENT`, an approved board builds nothing.                                                                                                                                                                                                                                                                                                                                |
| `SWEEP_WORKFLOW`                                                                                                                | The `sweep` Workflow, which the hourly cron starts once per tick: it reads the default branch's own checks, keeps the red-main record that holds new builds while main is red, releases the hold after two sweeps in a row read the branch green, files `main:red` and `env:broken` through the filing object, and sends an advance to every board in its registry.                                                                                                             |
| Cron triggers                                                                                                                   | `0 2 * * 1` starts the weekly dependency upgrade in each repository `PLAN_REPO` lists. `0 * * * *` starts the sweep every hour, all day UTC: a Worker cron has no working hours, so a red default branch holds new builds for at most two sweeps.                                                                                                                                                                                                                               |

The four `FACTORY_MAX_*` bindings cap what a repository's [`.agents/environment.json`](docs/agents/environments.md) may ask for. A repository asks for its instance, build limit, checks, cache, filed issues a day, pull request rules, labels, re-runs, fast path, agent switches, review scope and shadow mode there, from its default branch only; a key it leaves out keeps the factory's value. Absent or invalid, each cap falls back to the factory's default: `standard-4`, 30 minutes, 20 GiB and 5 issues a day. `FACTORY_SANDBOX_BACKENDS` is the other cap: it lists where a repository's sandbox may run, and a backend it leaves out fails the run with a fixed reason.

The captain answers on the repositories `CAPTAIN_REPO` lists, and reads each one plus the other public repositories that `.agents/captain.json` lists (`{ "repositories": ["owner/repo"] }`, at most 20). The allowlist always comes from the factory's own repository, the first `TARGET_REPO` lists, never from a repository the captain answers on: commit the file there, and the factory reads it at that repository's default branch head. A listed repository counts only when it is public and the App is installed on it, both read live. A listed repository's own copy of the file is never read, so it cannot widen the list.

The website has only `CLOUDFLARE_READ_TOKEN`, a secret on its Void Cloud project.

### Your shell

`vpx cf …` and `vpx apps/factory/scripts/logs.ts` use your `cf` login (`vpx cf auth login`). Set `CLOUDFLARE_ACCOUNT_ID` to the Workers account only if your login reaches more than one account.

## How it runs on Cloudflare

Each app declares everything it uses in its `cloudflare.config.ts`, and `cf` deploys it.

```
cron, POST /run ──────────────┐                   ┌─► WeeklyWorkflow (per repository) ─► week's issue ─► PlanAgent
Actions relay, POST /triage ──┴─► factory Worker ─┼─► BumpAgent (per repository) ─► BumpDepsWorkflow ─┐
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

- **[Workers](https://developers.cloudflare.com/workers/):** two of them. `factory` runs the agents. It has two cron triggers, `0 2 * * 1` for the weekly dependency upgrade and `0 * * * *` for the hourly sweep, `POST /webhook` for issue and pull request events, and `POST /run` and `POST /triage` for manual runs. `oxc-factory` serves the website.
- **[Durable Objects](https://developers.cloudflare.com/durable-objects/):** SQLite-backed, one per job: a `BumpAgent` per target repository, a `TriageAgent` per issue, a `ReviewAgent` per pull request, a `PlanAgent` per direction issue (named `<repo>#<number>`), a `BuildAgent` per planned task (`<repo>#<number>/<task id>`), and a `CaptainAgent` per issue or pull request the captain answers on (`<repo>#<number>`). Each one owns its sandbox, runs the agent's turns and remembers its current run. The triage, review, plan, build, rebase and captain agents queue their runs: one active, one pending. `RebaseQueueAgent`, one per repository, is the rebase queue proper. It holds the pull requests that a writer enters with the `merge: run` label or a `/merge` comment, and runs one entry at a time. So each rebase lands on the default head that includes the previous entry's merge. `SnapshotRegistry` keeps each agent class's sandbox snapshots.
- **[Agents SDK](https://developers.cloudflare.com/agents/) and [Think](https://developers.cloudflare.com/agents/harnesses/think/):** the seven agents are Think agents with a shared `SandboxAgent` base. Think runs the model loop, the tool calls (`run_command`, `write_file`, `fetch_url`), and the structured-output turns that return the agents' reports.
- **[Workflows](https://developers.cloudflare.com/workflows/):** each run is a `ThinkWorkflow`. Its steps are durable and retried on their own, so a restarted run resumes where it stopped. `step.prompt` runs an agent turn as a step and checks its output against a schema. bump-deps runs one at a time. Triage, review, plan, rebase and captain run two each. Build runs six (and at most three per board). The factory keeps runs for 30 days. The weekly upgrade's start (`WeeklyWorkflow`, the `weekly` Workflow) files the week's issue in a step and enqueues its plan run, so the Worker entry holds no credential. Run ids make repeats harmless: a re-delivered cron joins that day's `weekly-<owner>-<repo>-<date>` run of the same repository, and a triage, review or captain id includes the webhook delivery id, so a redelivery is a duplicate.
- **[Containers](https://developers.cloudflare.com/containers/):** the sandboxes (`factory-bump-deps-sandbox`, `factory-triage-sandbox`, `factory-review-sandbox`, `factory-plan-sandbox`, `factory-build-sandbox`, `factory-rebase-sandbox` and `factory-captain-sandbox`, instance type `standard-2`), from the Cloudflare-managed `cloudflare/debian-trixie` image, so there is no Dockerfile. Only a run's prepare step starts one. It stops after 30 idle minutes, and the run destroys it at cleanup.
- **Container snapshots:** every run starts a fresh sandbox, and destroys any sandbox left running. When the sandbox starts from the image, the prepare step installs git, libatomic1 and Vite+, and then snapshots the sandbox before cloning, so the snapshot holds tools only. Later runs of the same agent, on any issue or pull request, restore it and skip the installs. The snapshot is keyed on the image and the install script. It is taken again every week, and rebuilt if a restore fails. A repository with an [environment](docs/agents/environments.md) gets a second snapshot per agent. The factory takes it right after the setup ran on the default branch, before any pull request or agent code runs. The clone token is never in it.
- **[AI Gateway](https://developers.cloudflare.com/ai-gateway/) and [Workers AI](https://developers.cloudflare.com/workers-ai/):** each agent has a primary model and a fallback on Workers AI (`src/model.ts`). The factory calls them over HTTPS through the AI Gateway account's `default` gateway. That account may differ from the one the Workers run in. By default the build agent runs on DeepSeek V4.1 Flash (`@cf/deepseek-ai/deepseek-v4.1-flash-1017`), and every other agent (plan, triage, review, rebase, bump-deps, captain) runs on GLM-5.3 (`@cf/zai-org/glm-5.3`). A model call that the primary fails before any output goes to the other model. The Worker binding `FACTORY_MODELS` sets each agent's pair, and a repository can choose from its allowlist with [`.agents/models.json`](docs/agents/models.md). The `model-served` log names the model that answered a run. It is a warning when that model is not the agent's primary. Each agent turn ends with a `turn-end` log. It records how the turn ended, its duration, its model calls and their failures, the tokens in and out and the largest prompt, and its tool calls and those that threw.
- **[Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/):** the factory writes structured events (`log(event, fields)`) tagged with the run id. The website and `scripts/logs.ts` read them back per run.
- **[Secrets](https://developers.cloudflare.com/workers/configuration/secrets/):** listed under [Configuration](#configuration). The factory uses GitHub credentials only inside Workflow steps, and the captain's read-only token inside its Durable Object, for the one turn it runs. The AI Gateway token serves model calls. None of them reaches the sandbox or a tool's output.

The website has no bindings to the agents. Its server functions call the Cloudflare REST API with `CLOUDFLARE_READ_TOKEN`: the Workflows API for runs and steps, and the Workers Observability telemetry API for logs. The board page reads the board branch from GitHub without credentials, so it works only for a public `PLAN_REPO`.

## Development

The repository:

- `apps/factory`: the agents, deployed as the `factory` Worker.
- `apps/website`: the website, a TanStack Start app deployed to the Void Cloud project `oxc-factory`. Its pages work for any agent in the list in `apps/website/src/agents.ts`, so a new agent needs only an entry there.
- `.agents/skills/`: the skills the agents follow on this repository.
- [`docs/agents/`](docs/agents/): how each agent works, the repository environment, policy and models files, and the [eval](docs/agents/eval.md).
- [`AGENTS.md`](AGENTS.md): the code map, and the rules for changing the code.

Commands:

- Generate Worker types, then check, test and build everything, as CI does:

  ```bash
  vp run ready
  ```

- Run the eval, which scores a named Workers AI model on the cases recorded from the factory's history ([docs/agents/eval.md](docs/agents/eval.md)). It needs `AI_GATEWAY_ACCOUNT_ID` and `AI_GATEWAY_API_TOKEN` in the environment. It takes as long as the cases it runs: each case needs a clone, an install, a model turn and `vp run ready`. The `eval` workflow runs it from the Actions tab.

  ```bash
  vpx apps/factory/scripts/eval.ts --model @cf/zai-org/glm-5.3
  ```

- Run the website locally. It needs `CLOUDFLARE_READ_TOKEN` in `apps/website/.env` (Void reads no other dotenv file, and refuses to start beside a `.dev.vars`).

  ```bash
  vp run dev
  ```

To run the agents' sandboxes locally, under `vpx cf dev`, you need a local Docker engine.
