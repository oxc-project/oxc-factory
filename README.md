# oxc-factory

An autonomous software factory for open source projects.

It is built on top of Cloudflare, using the `cf` CLI. `cf` is a local dev dependency, so run it with `vpx cf <command>`.

## Agents

### bump-deps (`apps/bump-deps`)

Keeps this repository's dependencies up to date. Every Monday at 02:00 UTC it:

1. Clones the repository into a sandbox container and lists outdated dependencies (`vp outdated`).
2. Runs a coding agent (GLM-5.3 on Workers AI, through AI Gateway) that upgrades them, majors included, reads release notes, and fixes breaking changes until `vp run ready` passes. It skips upgrades it cannot land and says why.
3. Runs `vp run ready` again itself, then commits the changes through the GitHub API to the `factory/bump-deps` branch and opens or updates a pull request with the agent's report.
4. Enables auto-merge. GitHub merges the PR once the required `ci` check passes.

It is built on the Cloudflare Agents SDK: a [Think](https://developers.cloudflare.com/agents/harnesses/think/) agent whose Durable Object owns the sandbox [Container](https://developers.cloudflare.com/agents/tools/sandbox/), driven by a `ThinkWorkflow`. The sandbox never receives credentials; only the Workflow steps talk to GitHub.

The agent uses exactly two sets of credentials, both stored as Worker secrets:

| Access     | Secrets                                                                                                                                     |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| AI Gateway | `AI_GATEWAY_ACCOUNT_ID`, `AI_GATEWAY_API_TOKEN` (a token for that account with **Workers AI Read**; calls go through its `default` gateway) |
| GitHub     | `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` (the GitHub App's key, converted to PKCS#8)                                                       |

### Deploy

The [Deploy workflow](.github/workflows/deploy.yml) deploys the Worker on every push to `main` that touches `apps/bump-deps` or the dependencies, and on demand from the Actions tab (**Run workflow**). It builds with `vp run ready`, then uploads that build together with the Worker secrets, so code and secrets always change together. The sandbox uses Cloudflare's managed `cloudflare/debian-trixie` image, so no Docker is needed.

One-time setup:

1. Pick a GitHub App installed on the target repository with **Contents** and **Pull requests** read/write (and Metadata read); no webhook is needed. Generate a private key for it.
2. Create a Cloudflare API token with **Workers Editor** on the account that hosts the Worker. Containers need the Workers Paid plan.
3. Add these secrets to the `production` environment in the repository settings (GitHub reserves the `GITHUB_` prefix):

   | GitHub secret           | Value                                                                   |
   | ----------------------- | ----------------------------------------------------------------------- |
   | `CLOUDFLARE_API_TOKEN`  | The token from step 2                                                   |
   | `CLOUDFLARE_ACCOUNT_ID` | The account that hosts the Worker                                       |
   | `AI_GATEWAY_ACCOUNT_ID` | Becomes the Worker secret of the same name                              |
   | `AI_GATEWAY_API_TOKEN`  | Becomes the Worker secret of the same name                              |
   | `APP_ID`                | Becomes `GITHUB_APP_ID`                                                 |
   | `APP_PRIVATE_KEY`       | The `.pem` GitHub downloaded, as is; the workflow converts it to PKCS#8 |

4. In the repository settings, enable **Allow auto-merge** and require the `ci` status check on `main`.
5. Run the Deploy workflow from the Actions tab.

To run it without waiting for Monday, create an instance of the `bump-deps` Workflow with the `cf` CLI. (Running the sandbox locally under `vpx cf dev` still needs a local Docker engine.)

## Development

- Check everything is ready (generates Worker types, then checks and builds):

```bash
vp run ready
```

- Build the monorepo:

```bash
vp run -r build
```

- Run the development server:

```bash
vp run dev
```
