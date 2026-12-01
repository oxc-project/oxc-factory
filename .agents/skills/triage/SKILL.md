---
name: triage
description: Triage an issue in oxc-factory. Use when reproducing a reported bug, finding its cause, choosing labels, and fixing it with a regression test.
---

# Triaging issues in oxc-factory

oxc-factory is a Vite+ monorepo of Cloudflare Workers (pnpm workspace under `apps/*` and `packages/*`). Read `AGENTS.md` first: it has the code map and the rules. The agents live in `apps/factory` and the website in `apps/website`.

## Kinds

- **bug**: the code does something other than what it, `README.md`, or `AGENTS.md` says it does.
- **feature**: a request for new behavior, a new agent, or support for another repository.
- **docs**: `README.md`, `AGENTS.md`, a skill, or a code comment is wrong or missing.
- **question**: how to set up, deploy, or use the factory.
- **duplicate**: an open issue already reports it. Set `duplicateOf`.
- **invalid**: spam, or nothing a change here could address.

## What you can reproduce here

The sandbox has the repository and its dependencies, but no Cloudflare account, no GitHub App, and no credentials.

- **Pure logic.** For example, the helpers in `apps/factory/src/tools.ts`, `protected.ts`, and `triage/{webhook,labels,report,context}.ts`, or the website's `src/format.ts` and `src/run-view.ts`. Write a small script and run it with `vpx <file>`. Or write a Vitest test next to the module (`*.test.ts`, importing from `vite-plus/test`) and run it with `vp test` in `apps/factory`.
- **Types, lint, and build.** Use `vp run ready` from the root. It runs typegen, `vp check`, the tests, and both builds.
- **The website's rendering.** Use `vp run website#build`, or a script against its view-model helpers. The website has no tests yet. To test a website fix, add `"test": "vp test"` to `apps/website/package.json`, so `vp run ready` runs it, and put the test next to the module.

These you cannot reproduce: anything that needs the deployed Workers, such as Workflows, Durable Objects, Containers, AI Gateway, the GitHub App, webhooks, or the Cloudflare API.

- If the cause is clear from the code, report what you found, with `reproduction.status` set to `not-applicable`.
- Otherwise use `needs-info`, and ask for the run id and the output of `vpx apps/factory/scripts/logs.ts <run-id>`, or the page on the website.

## Evidence

Put the exact commands you ran in `reproduction.steps`. Put the lines of output that show the problem in `reproduction.evidence`: an excerpt, not the whole log.

## Root cause

Point at `path:line` in the clone. If the behavior used to work, find the commit that changed it with `git log -p -- <path>` or `git blame`, and name it.

## Labels

Choose from the repository's labels:

- `bug` for bugs;
- `enhancement` for features;
- `documentation` for docs;
- `question` for questions;
- `duplicate` for duplicates;
- `good first issue` for a small, well-understood bug or docs fix that needs no Cloudflare setup.

Never choose `wontfix`, `invalid`, or `help wanted`; maintainers decide those.

## Fixing

Fix only when the cause is local and the change is small, in one place or a few closely related ones.

- Add a regression test as a `*.test.ts` file next to the code, importing from `vite-plus/test`. It must fail without the fix and pass with it.
- Do not change how an agent behaves on other repositories, the rules in `AGENTS.md`, or anything under `.github/`, `.agents/`, or `.vite-hooks/`.

## Verification

`vp run ready` must pass from the repository root on the final state.
