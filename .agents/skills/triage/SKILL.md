---
name: triage
description: Triage an issue in oxc-factory. Use when reproducing a reported bug, finding its cause, choosing labels, fixing it with a regression test, evaluating a feature request, or implementing an approved one.
---

# Triaging issues in oxc-factory

oxc-factory is a Vite+ monorepo of Cloudflare Workers (pnpm workspace under `apps/*`). Read `AGENTS.md` first: it has the code map and the rules. The agents live in `apps/factory` and the website in `apps/website`.

## Kinds

- **bug**: the code does something other than what it, `README.md`, `docs/agents/`, or `AGENTS.md` says it does.
- **feature**: a request for new behavior, a new agent, or support for another repository.
- **docs**: `README.md`, `docs/agents/`, `AGENTS.md`, a skill, or a code comment is wrong or missing.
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

## Feature requests

Recommend `accept`, `decline` or `discuss` in `feature.recommendation`, with your reasons in `feature.rationale`. The factory assigns the issue to the code owners of the files in `feature.paths`; they decide.

- **accept** a request that:
  - fits what the factory is for: agents that do an open source project's routine maintenance without a human in the loop, on Cloudflare (see `README.md`);
  - works for any repository. What an agent does on one repository belongs in that repository's skill, not in the factory;
  - keeps the rules in `AGENTS.md`: agents hold no credentials, the Workflow does every write, issue and pull request text stays untrusted, and only `mergeDecision()` merges;
  - is clear enough to build as described.
- **decline** a request that:
  - loosens those rules, for example by giving an agent credentials or direct GitHub writes, merging agent changes under `.github/`, `.agents/` or `.vite-hooks/`, or merging outside contributors' pull requests;
  - is one organization's custom setup;
  - is already possible, or duplicates an agent. Say how.
- **discuss** a request that fits but needs a maintainer's decision first: a new agent or trigger, a change to what merges without a human, a new Cloudflare product or cost, or a trade-off between the rules.
- If the request is too vague to judge, such as a title with no body, use `needs-info` and ask what it should do, for whom, and why. Do not invent the design.

Use `high` confidence when the criteria decide it plainly, and `low` when it depends on intent the issue does not state.

In `feature.paths`, list the files the change would add or modify, most central first. Find them in the code; do not guess. A new agent, for example, touches `apps/factory/src/<agent>/`, `apps/factory/src/index.ts`, `apps/factory/cloudflare.config.ts` and `apps/website/src/agents.ts`.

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

## Implementing an approved feature

A code owner approved the request by labeling it `triage: implement`; what they wrote on the issue is the design. Build what the issue and the approval describe, and nothing more.

- Follow the shape of what exists. A new agent, for example, gets its own `apps/factory/src/<agent>/` (workflow, agent, prompt, report, and webhook if events start it), its exports in `src/index.ts`, its Durable Object accessor in `src/agents.ts`, its bindings in `cloudflare.config.ts`, and an entry in `apps/website/src/agents.ts`.
- Keep the rules in `AGENTS.md`. New code runs in Workflow steps; the agent gets no credentials and writes nothing to GitHub itself.
- Test the new pure logic with `*.test.ts` files next to it.
- Update `README.md`, the code map in `AGENTS.md`, and the Configuration section when you add a secret, variable or binding.
- A new agent needs a skill under `.agents/skills/`, and a new trigger may need `.github/workflows/relay.yml`. You cannot write either: put their full contents in `maintainerNotes`.

## Verification

`vp run ready` must pass from the repository root on the final state.
