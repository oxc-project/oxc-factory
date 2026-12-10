---
name: triage
description: Triage an issue in oxc-factory. Use when reproducing a reported bug, finding its cause and sizing its fix, choosing labels, or evaluating a feature request.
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

### The next label

When you **accept** a request, say which label a writer can add to have the factory build it in `feature.suggestion`, and why in `feature.suggestionReason`, in one sentence:

- `implement` when it is one task's worth of change in one area: one agent, one command, one document, or one behavior fixed, in one part of the repository. A writer's `implement: run` has the factory build it as it stands, as one task without a plan.
- `plan` when it spans several areas, leaves design questions open, or takes more than one pull request: a new agent, a change to what merges without a human, or anything whose shape a maintainer should approve first. A writer's `plan: run` has the factory plan it into a board.
- `none` when you do not accept it, and for anything that is not a feature request. Then leave `feature.suggestionReason` empty.

A direction issue, a broad request for where the project should go, filed without a label, is a feature request like any other: judge it, and suggest `plan`, since it is more than one task's worth. If you suggest `implement` for files in several areas, the factory suggests `plan` instead, so list the files honestly.

You suggest the label; only a writer can add it. Never put `plan:` or `implement:` labels in `labels`: the factory ignores them there, and the comment tells the writer which one to add.

In `feature.paths`, list the files the change would add or modify, most central first. Find them in the code; do not guess. A new agent, for example, touches `apps/factory/src/<agent>/`, `apps/factory/src/index.ts`, `apps/factory/cloudflare.config.ts` and `apps/website/src/agents.ts`.

## Labels

Choose from the repository's labels:

- `bug` for bugs;
- `enhancement` for features;
- `documentation` for docs;
- `question` for questions;
- `duplicate` for duplicates;
- `good first issue` for a small, well-understood bug or docs fix that needs no Cloudflare setup.

Never choose `wontfix`, `invalid`, or `help wanted`; maintainers decide those. Never choose a `plan:` or `implement:` label either: only a writer adds those, and the factory ignores them from you.

## A confirmed bug

You do not fix bugs. When you reproduce a bug and find its cause with confidence, the factory hands your investigation to the plan agent, which writes a one-task board for the fix that the build agent builds, so make the investigation a good brief: the summary, the commands and output in `reproduction`, and the cause with `path:line` in `rootCause`.

In `bug.files`, list the files the fix would change, most central first, the regression test's file included. Find them in the code; do not guess.

In `bug.size`, say whether the fix is `small` or `large`:

- `small`: one task's worth of change in one area (one part of the repository, such as `apps/factory` or `apps/website`), in one place or a few closely related ones, with a regression test beside it, and no change to how an agent behaves on other repositories or to the rules in `AGENTS.md`. When its author can push, the factory builds a small bug's fix without waiting for a writer.
- `large`: anything more, or a fix whose shape a maintainer should see first. Its board waits for a writer's `plan: approved`.
- `none` for anything that is not a confirmed bug, with `bug.files` empty.

If you call a bug `small` but list files in several areas, the factory treats it as `large`, so list them honestly.
