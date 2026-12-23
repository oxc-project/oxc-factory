# Working on oxc-factory

oxc-factory is an autonomous software factory: Cloudflare Workers that run maintenance agents on GitHub repositories. `README.md` says what it does. This file is about working on the code.

To add a skill or an agent, see [docs/adding-agents.md](docs/adding-agents.md).

## Commands

- Run `vp run ready` before you finish. It generates the Worker types, runs `vp check` (format, lint, types), runs every app's `test` script, and builds every app. CI runs it as the required `ci` check. `apps/factory`'s `test` script runs both test groups below.
- `vp run ready:changed` is a build fix round's gate (`SandboxAgent.verify()`): the same steps, with each app's `test:changed` (Vitest's `--changed`, on uncommitted changes). The Workers-runtime group runs whole unless only Markdown changed (`forceRerunTriggers` in `vitest.workers.config.ts`), since `--changed` does not follow the Worker entry. Each test config's `forceRerunTriggers` reruns its whole group for a changed manifest, lockfile, workspace or config file that no test imports. Never make it the CI check.
- Unit tests sit next to the code as `*.test.ts`, import from `vite-plus/test`, and cover pure modules only. They run in Node: `apps/factory/vite.config.ts` leaves the Workers plugin out in test mode. A test of anything that meets the Workers runtime (a Workflow's steps and their wiring, a Durable Object, a binding, the Worker entry) belongs in the Workers-runtime group ([docs/workers-tests.md](docs/workers-tests.md)).
- The Workers-runtime tests run the production Worker in workerd, with GitHub, the model and the sandbox faked: `apps/factory/src/workers-test/`, on `apps/factory/vitest.workers.config.ts`.
  - Run both groups with `vp run factory#test`.
  - Run only this group with `cd apps/factory && vp test --config vitest.workers.config.ts --no-fsModuleCache`. The flag is required: with workerd's filesystem module cache on, the group fails on a machine the factory sandbox's size (7 of its 10 files error with `Worker exited unexpectedly during started state`).
  - It takes a couple of minutes.
- Run `cf` as `vpx cf <command>`, and Void as `vpx void <command>` (from `apps/website`). Both are local dev dependencies.
- `.github/workflows/deploy.yml` deploys the factory on push to `main`, uploading the code and the Worker secrets together; `.github/workflows/void-deploy.yml` deploys the website to Void Cloud the same way (a secret-free `ready` job, then a deploy job with no cache and no test), on a GitHub OIDC token instead of a secret. Its `ready` job runs `vp run ready` with no secrets. The `deploy` job holds the secrets, runs only after `ready`, from its own checkout with no dependency cache, and builds without running a test.
- To test an agent end to end after a deploy, follow the README's "Running and inspecting":
  - Start a run. The weekly dependency upgrade: `POST /run`, or the Run an agent workflow from the Actions tab with no issue number. triage: `POST /triage`, or a `/triage` comment on an issue. review: a `/review` comment on a pull request. plan: add `plan: run` to an issue, then `plan: approved` to approve its board (this starts build runs for its tasks). rebase: add `merge: run` to a pull request into the default branch.
  - Watch it: `vpx cf workflows instances get <id> --workflow-name <weekly|sweep|triage|review|plan|build|rebase>`.
  - Read its log: `vpx apps/factory/scripts/logs.ts <id>`.

## Guides

Each folder below has an `AGENTS.md` with the rules for its code. Read the guide of every folder you change, and the ones above it. How each agent works, step by step, is in `docs/agents/`.

- [`apps/factory`](apps/factory/AGENTS.md): the factory Worker: rules for every agent, the relay, the sandbox; read it before a change under `.github/` or to `.agents/policy.json` too
- [`apps/factory/src/triage`](apps/factory/src/triage/AGENTS.md): the triage agent
- [`apps/factory/src/plan`](apps/factory/src/plan/AGENTS.md): the plan agent: boards, answers, the scheduler
- [`apps/factory/src/build`](apps/factory/src/build/AGENTS.md): the build agent, and the weekly dependency upgrade (bump-deps)
- [`apps/factory/src/review`](apps/factory/src/review/AGENTS.md): the review agent and the merge decision
- [`apps/factory/src/captain`](apps/factory/src/captain/AGENTS.md): the captain, which answers maintainers
- [`apps/factory/src/filing`](apps/factory/src/filing/AGENTS.md): the factory's own issues, and the hourly sweep in `src/sweep`
- [`apps/website`](apps/website/AGENTS.md): the website

`apps/factory/src/rebase` (the merge queue), `src/runner` (the sandbox on a GitHub runner) and `src/eval` (the eval) have no guide of their own. The tests that run in the Workers runtime are in `src/workers-test` ([docs/workers-tests.md](docs/workers-tests.md)). The files directly in `apps/factory/src/` are shared by the agents, and each says at its top what it does.

## Security

Paths that start with `src/` are under `apps/factory/`.

- Credentials stay in Workflow steps. Never pass a token to the sandbox or the agent's tools, and never return one from a step: step results are saved. Five exceptions, each a read-only token created in `src/github.ts` and revoked when its work ends:
  - **The clone token**: contents:read only, created and revoked inside the prepare step (`prepareSandbox()` in `src/steps.ts`). It reaches git only through `GIT_CONFIG_*` env vars. Nothing else uses it: the prepare step reads the environment file with the App's own client, as other steps read the policy and the skill.
  - **The captain's deepen clone token**: contents:read only, created and revoked inside the `deepen-N` step (`deepenSandbox()` in `src/steps.ts`), for the captain's `needs: { history }` ask. It reaches git only through `TOKEN_GIT`, as prepare's fetch does, so `git bisect` works without the sandbox ever holding a token. `docs/design/captain-agent.md` §5 names it beside the clone token and the queue's token.
  - **The queue's write-access token**: metadata:read only. `QueuedSandboxAgent` creates it in its Durable Object, outside any step, to check live, before the trigger takes or replaces the pending slot, whether someone can push: a `/triage`, `/review` or `/fix` command's author, or the sender of a `plan: run` or `plan: approved` label or an answer. `RebaseQueueAgent` creates one to check the merge label's adder or the `/merge` comment's author before it keeps an entry. It never reaches the sandbox, the tools, storage or a step result.
  - **The captain's read token**: created per turn by `CaptainAgent` in its Durable Object (`createInstallationReadTokens()`), with `issues`, `pull_requests`, `contents`, `checks` and `actions` read only, over this repository and the allowlisted ones, and revoked when the turn ends and again in cleanup. The read tools run on it inside the Durable Object. It never reaches the sandbox, a tool's output, storage or a step result. Rules: [captain](apps/factory/src/captain/AGENTS.md).
  - **The webhook's config token**: contents:read only, over the delivery's one repository. The Worker's webhook handler and `POST /triage` create it (`readDeliveryServed()` in `src/served.ts`) for a delivery from a repository of the factory's owner whose route needs the config (an agent's switch, the review's scope, triage's re-run rules, the merge's fan-out), read whether the factory serves that repository and its config with it (`readConfig()`), and revoke it once the read ends, whatever happened. It never reaches a Durable Object, the sandbox, the tools, storage or a step result.

## Repository

- README.md's Configuration section lists every Actions secret and variable, Worker secret and binding, and what each becomes. When you add, rename or repurpose one, update that section, the binding's comment in `cloudflare.config.ts`, and the workflows that pass it, in the same change.
- Each value has one name, the same as Actions secret and Worker secret, prefixed by owner: `AI_GATEWAY_*` (the AI Gateway), `CLOUDFLARE_*` (the Workers' account), `CF_ACCESS_*` (Cloudflare Access), `FACTORY_*` (the factory). Name new values the same way, and never rename one between Actions and the Worker. The one exception: the GitHub App's shared organization secrets `CAPTAIN_ID` and `CAPTAIN_KEY`, which `deploy.yml` uploads as `FACTORY_APP_ID` and `FACTORY_APP_PRIVATE_KEY`.
- Pin GitHub Actions to full commit SHAs with a `# vX.Y.Z` comment. The organization rejects tag pins.
- Shared dependency versions live in `pnpm-workspace.yaml`'s `catalog:`; packages refer to them as `"catalog:"`.
- Keep `README.md` for humans: what the factory is, its rules in brief, how to run, deploy and configure it. How each agent works, and the repository files that configure it, go in `docs/agents/`; update the agent's page when you change what it does.
- Keep each `AGENTS.md` under 32 KB, or the factory does not give it to its agents (`src/guides.test.ts` checks). A rule goes in one guide, the one of the folder it covers. How something works goes in `docs/agents/`, and what a file holds goes in a comment at its top.
- Keep `README.md` about the project, not one organization's custom setup.

<!--VITE PLUS START-->

# Using Vite+, the Unified Toolchain for the Web

This project is using Vite+, a unified toolchain built on top of Vite, Rolldown, Vitest, tsdown, Oxlint, Oxfmt, and Vite Task. Vite+ wraps runtime management, package management, and frontend tooling in a single global CLI called `vp`. Vite+ is distinct from Vite, and it invokes Vite through `vp dev` and `vp build`. Run `vp help` to print a list of commands and `vp <command> --help` for information about a specific command.

Docs are local at `node_modules/vite-plus/docs` or online at https://viteplus.dev/guide/.

## Built-in Commands vs Scripts

`vp <name>` runs a built-in command. `vp run <name>` runs a `package.json` script or a `vite.config.ts` task. Scripts cannot overwrite built-ins, so `vp dev` and `vp run dev` may do different things. Check `package.json` and `vite.config.ts` first, and run `vp run <name>` when the project defines a script or task with that name.

## Imports

Import `defineConfig` from `vite-plus` in `vite.config.ts`. Import test APIs from `vite-plus/test`, for example `import { describe, expect, it } from 'vite-plus/test'`, not from `vitest`. A single `vite-plus` install provides them.

## Running Scripts

Run TypeScript and JavaScript files with `vpx <file>`, for example `vpx ./scripts/seed.ts --dry-run`. It handles enums, decorators, JSX, and tsconfig `paths`, so do not add `tsx` or `ts-node` to run scripts. `vpx --watch <file>` reruns the file when a file it uses changes, in place of `tsx watch`. `vp node <file>` runs plain Node.js.

## Tool Versions

Run `vp toolchain` to show versions and relationships in the active Vite+
release. Add a tool name to select part of the graph. For example, run
`vp toolchain vite`. Use `--global` to ignore the local `vite-plus` package. Use
`vp why <package>` to show the package-manager dependency graph.

## Review Checklist

- [ ] Run `vp install` after pulling remote changes and before getting started.
- [ ] Run `vp check` and `vp test` to format, lint, type check and test changes.
- [ ] Check if there are `vite.config.ts` tasks or `package.json` scripts necessary for validation, run via `vp run <script>`.
- [ ] If setup, runtime, or package-manager behavior looks wrong, run `vp env doctor` and include its output when asking for help.

<!--VITE PLUS END-->
