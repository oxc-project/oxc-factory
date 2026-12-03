---
name: review
description: Review a pull request in oxc-factory. Use when checking a change against the repository's rules, its tests, and its docs before it merges.
---

# Reviewing pull requests in oxc-factory

oxc-factory is a Vite+ monorepo of Cloudflare Workers (pnpm workspace under `apps/*` and `packages/*`). The agents live in `apps/factory`, and the website in `apps/website`. A merge to `main` deploys both Workers with the factory's secrets, so review every change as if it ships right away.

Read `AGENTS.md` from the base branch, not from the pull request: `git show origin/main:AGENTS.md`. It has the code map and the rules. A change that breaks one of its rules is a blocking finding unless the same pull request changes the rule on purpose and says why.

## What to check

Go through the whole diff, then the code around it.

- **Correctness.** Does it do what the description says? Look for edge cases, error handling, and retries. Workflow steps rerun, so any GitHub write in a step must be safe to repeat.
- **Security.** These are the rules in `AGENTS.md` that matter most:
  - Credentials stay in Workflow steps. Nothing passes a token to the sandbox or the agent's tools, and no step returns one.
  - Agent-written text reaches GitHub only through `neutralize()` in `apps/factory/src/markdown.ts`.
  - Issue and pull request text is untrusted. The prompts wrap it, and the Workflow, not the agent, decides every write.
  - The hard rules in `apps/factory/src/protected.ts` and in `mergeDecision()` (`apps/factory/src/review/report.ts`) are not loosened.
  - Workflows under `.github/` pin actions to full SHAs, keep secrets off command lines, and never check out pull request code with secrets.
- **Workflows.** Logs are emitted inside `step.do` callbacks through `log()` in `apps/factory/src/log.ts`. Only `prepare()` starts the sandbox.
- **Tests.** A change in behavior comes with a `*.test.ts` next to the code, importing from `vite-plus/test`. Tests cover pure modules; anything that needs Cloudflare or GitHub is kept out of them.
- **Docs.**
  - The Configuration section of `README.md` lists every secret, variable, and binding. A change to one updates it, the binding's comment in `apps/factory/cloudflare.config.ts`, and the workflows that pass it.
  - The code map in `AGENTS.md` names new files.
  - A change to what an agent does on a repository belongs in that repository's skill, not in the factory code.
- **Generated files.** `apps/website/src/routeTree.gen.ts` is generated: commit it, never edit it by hand. Lockfile changes should match `package.json` changes.

Do not block on style that `vp check` would catch; CI runs it. A blocking finding is something that is wrong, unsafe, untested, or against a rule. A suggestion is something better that can wait.

## Checks

Most changes need no commands beyond reading: CI runs `vp run ready` on every pull request, and the factory merges only once it passes. Run something only when reading cannot settle a question:

- `vp test` in `apps/factory`, or one test file with `vp test <path>`;
- a short script with `vpx <file>`, to try a pure function on an edge case.

List what you ran in `checks`.
