# Project: oxc-factory

We are building an autonomous software factory for open source projects.

It is built on top of Cloudflare, using the `cf` CLI. `cf` is a local dev dependency, so run it with `vpx cf <command>`.

## Agents

- `apps/bump-deps`: the dependency-upgrade agent (Cloudflare Worker).
  - `src/agent.ts`: `BumpAgent`, a Think agent (Agents SDK) with the sandbox Container and the model tools (`run_command`, `write_file`, `fetch_url`).
  - `src/workflow.ts`: `BumpDepsWorkflow`, the durable run (prepare, outdated, agent turn, verify, commit, PR, auto-merge).
  - `src/prompt.ts`: the agent's system prompt. `src/report.ts`: the structured report schema and PR body.
  - `src/github.ts`: GitHub App client. Credentials stay in Workflow steps, never in the sandbox or agent tools.
  - `cloudflare.config.ts`: bindings, cron, container. Worker types are generated into `.cloudflare/types` by `vp run -r typegen` (part of `vp run ready`).
- The sandbox uses the Cloudflare-managed `cloudflare/debian-trixie` image; `prepare()` installs git and Vite+ into it. Do not add a Dockerfile: building one needs Docker, and `vp run ready` must keep working inside the agent's own sandbox, which has none.

<!--VITE PLUS START-->

# Using Vite+, the Unified Toolchain for the Web

This project is using Vite+, a unified toolchain built on top of Vite, Rolldown, Vitest, tsdown, Oxlint, Oxfmt, and Vite Task. Vite+ wraps runtime management, package management, and frontend tooling in a single global CLI called `vp`. Vite+ is distinct from Vite, and it invokes Vite through `vp dev` and `vp build`. Run `vp help` to print a list of commands and `vp <command> --help` for information about a specific command.

Docs are local at `node_modules/vite-plus/docs` or online at https://viteplus.dev/guide/.

## Built-in Commands vs Scripts

`vp <name>` runs a built-in command. `vp run <name>` runs a `package.json` script or a `vite.config.ts` task. Scripts cannot overwrite built-ins, so `vp dev` and `vp run dev` may do different things. Check `package.json` and `vite.config.ts` first, and run `vp run <name>` when the project defines a script or task with that name.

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
