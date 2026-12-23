---
name: triage
description: Triage an issue in oxc-factory. Use when you reproduce a reported bug, find its cause and the files its fix would change, choose labels, or judge a feature request.
---

# Triaging issues in oxc-factory

oxc-factory is a Vite+ monorepo of Cloudflare Workers. It is a pnpm workspace, with packages under `apps/*`. The factory gives you the `AGENTS.md` files that cover what you open, which hold the rules: the root's with your first command, and a folder's own when a command names that folder. If none came, read them yourself. The agents live in `apps/factory`. The website lives in `apps/website`.

## Kinds

- **bug**: the code does something different from what the code itself, `README.md`, `docs/agents/`, or an `AGENTS.md` says it does.
- **feature**: a request for new behavior, a new agent, or support for another repository.
- **docs**: `README.md`, `docs/agents/`, an `AGENTS.md`, a skill, or a code comment is wrong or missing.
- **question**: how to set up, deploy, or use the factory.
- **duplicate**: an open issue already reports it. Set `duplicateOf`.
- **invalid**: spam, or something that no change here could fix.

## What you can reproduce here

The sandbox has the repository and its dependencies. It has no Cloudflare account, no GitHub App, and no credentials.

- **Pure logic.** For example, the helpers in `apps/factory/src/tools.ts`, `protected.ts`, and `triage/{webhook,labels,report,context}.ts`, or the website's `src/format.ts` and `src/run-view.ts`. Write a small script and run it with `vpx <file>`. Or write a Vitest test next to the module (`*.test.ts`, importing from `vite-plus/test`), and run it with `vp test` in `apps/factory`.
- **Types, lint, and build.** Run `vp run ready` from the root. It runs typegen, `vp check`, the tests, and both builds.
- **The website's rendering.** Run `vp run website#build`, or a script that uses its view-model helpers. The website has no tests yet. To test a website fix, add `"test": "vp test"` to `apps/website/package.json`, so that `vp run ready` runs it. Put the test next to the module.

You cannot reproduce anything that needs the deployed Workers, such as Workflows, Durable Objects, Containers, AI Gateway, the GitHub App, webhooks, or the Cloudflare API.

- If the code makes the cause clear, report what you found, and set `reproduction.status` to `not-applicable`.
- If not, use `needs-info`. Ask for the run id and the output of `vpx apps/factory/scripts/logs.ts <run-id>`, or for the page on the website.

## Evidence

Put the exact commands you ran in `reproduction.steps`. Put the lines of output that show the problem in `reproduction.evidence`. Give a short excerpt, not the whole log.

## Root cause

Point at `path:line` in the clone. If the behavior worked before, find the commit that changed it with `git log -p -- <path>` or `git blame`, and name that commit.

## Feature requests

Recommend `accept`, `decline` or `discuss` in `feature.recommendation`. Give your reasons in `feature.rationale`. The factory assigns the issue to its code owners unless the repository's config turns it off: `triage.assign_owners` is on by default, and then the users `CODEOWNERS` names for the files in `feature.paths`, who can push, decide. A repository can also ask that a writer's own feature request get labels only (`triage.comment_on_writer_features`). Either way, the recommendation is advice.

- **accept** a request that:
  - fits what the factory is for: agents that do the routine maintenance of an open source project, with no human in the loop, on Cloudflare (see `README.md`);
  - works for any repository. What an agent does on one repository belongs in that repository's skill, not in the factory;
  - keeps the rules in the `AGENTS.md` files: agents hold no credentials, the Workflow does every write, issue and pull request text stays untrusted, and only `mergeDecision()` merges;
  - is clear enough to build as it is described.
- **decline** a request that:
  - makes those rules weaker. For example, it gives an agent credentials or direct GitHub writes, merges agent changes under `.github/`, `.agents/` or `.vite-hooks/`, or merges pull requests from outside contributors;
  - is the custom setup of one organization;
  - is already possible, or does the same as an existing agent. Say how.
- **discuss** a request that fits, but needs a maintainer's decision first: a new agent or trigger, a change to what merges without a human, a new Cloudflare product or cost, or a trade-off between the rules.
- If the request is too vague to judge, such as a title with no body, use `needs-info`. Ask what it should do, for whom, and why. Do not invent the design.

Use `high` confidence when the criteria decide it clearly. Use `low` when it depends on intent that the issue does not state.

### The next label

When you **accept** a request, say in `feature.suggestion` which label a writer can add to have the factory build it. Say why in `feature.suggestionReason`, in one sentence:

- `implement` when the change is one task in one area: one agent, one command, one document, or one behavior fixed, in one part of the repository. When a writer adds `implement: run`, the factory builds the issue as it is, as one task without a plan.
- `plan` when it covers several areas, leaves design questions open, or needs more than one pull request: a new agent, a change to what merges without a human, or anything whose shape a maintainer should approve first. When a writer adds `plan: run`, the factory plans it into a board.
- `none` when you do not accept it, and for anything that is not a feature request. Then leave `feature.suggestionReason` empty.

A direction issue is a broad request for where the project should go. If it is filed without a label, it is a feature request like any other. Judge it, and suggest `plan`, because it is more than one task. If you suggest `implement` for files in several areas, the factory suggests `plan` instead. So list the files honestly.

You only suggest the label. Only a writer can add it. Never put `plan:` or `implement:` labels in `labels`. The factory ignores them there, and the comment tells the writer which one to add.

In `feature.paths`, list the files the change would add or change, the most central first. Find them in the code. Do not guess. For example, a new agent touches `apps/factory/src/<agent>/`, `apps/factory/src/index.ts`, `apps/factory/cloudflare.config.ts` and `apps/website/src/agents.ts`.

## Labels

Choose from the repository's labels:

- `bug` for bugs;
- `enhancement` for features;
- `documentation` for docs;
- `question` for questions;
- `duplicate` for duplicates;
- `good first issue` for a small bug or docs fix that is well understood and needs no Cloudflare setup.

Never choose `wontfix`, `invalid`, or `help wanted`. Maintainers decide those. Never choose a `plan:` or `implement:` label either. Only a writer adds those, and the factory ignores them from you.

This repository has no priority labels and no area labels: its `.agents/environment.json` sets no `labels.priority_prefix` and no `labels.area_prefix`. A repository that sets them has the prompt name them. Then put exactly one priority label in `labels`, and each area the issue concerns. The factory applies one priority, unless the issue has one already, and at most three areas, all from labels the repository already has. The `triage:` labels are the factory's own. Never choose one.

## Re-runs

The factory triages an issue when it is opened or reopened. Here it triages it again only on a writer's `/triage` comment, or on the author's reply while the issue is labeled `triage: needs info`. These are the defaults of `triage.rerun` in `.agents/environment.json`. A repository can name its own commands there, turn off the author's reply, or set `any_comment` to re-run on any person's comment on an open issue. After three runs in a row fail on an issue, such a comment starts no more runs, until a run ends without failing.

When a comment started the run, the prompt says whose comment it was. Judge that comment first. If it adds nothing that could change the triage, such as thanks or a +1, set `newInformation` to false. The factory then keeps its earlier report and posts nothing. Otherwise set it to true. Set it to true on every other run.

## A confirmed bug

You do not fix bugs. When you reproduce a bug and are confident about its cause, the factory hands your investigation to the plan agent. The plan agent writes a one-task board for the fix, and the build agent builds it. So make your investigation a good brief: the summary, the commands and output in `reproduction`, and the cause with `path:line` in `rootCause`.

In `bug.files`, list the files the fix would change, the most central first. Include the file of the regression test. Find them in the code. Do not guess.

Usually a writer reads the board that the plan agent writes, and adds `plan: approved` to have it built. Where the repository's config opts in to building such a bug (`triage.fast_path`), the hand-off approves the board itself: the build starts with no writer in between, and a person still merges the pull request.

A bug that someone is assigned to is theirs to fix. The factory hands it to no one, and its comment says the fix stays with the assignees. Investigate it as fully as any other bug, so they can use your findings.
