---
name: plan
description: Plan a direction issue in oxc-factory. Use when turning a larger goal into tasks with file areas, done conditions and questions for a maintainer.
---

# Planning directions in oxc-factory

oxc-factory is a Vite+ monorepo of Cloudflare Workers (pnpm workspace under `apps/*`). Read `AGENTS.md` first: it has the code map and the rules every change must keep. The agents live in `apps/factory` and the website in `apps/website`. Design notes live in `docs/design/`; read the one the direction names, if any.

## What a good plan is

- A summary a maintainer can approve in a minute, by adding `plan: approved`: the goal, the approach, and what it changes for users of the factory.
- Tasks a reviewer can review alone: one deliverable each, usually one pull request, sized S (under an hour), M (a few hours) or L (a day or more). Split an L when the parts can land on their own.
- Dependencies only where a task needs another's code. Tasks without one may run at once, so their file areas must not overlap.
- Questions only when the plan depends on the answer, with a recommendation. A maintainer answers by ticking an option or with their own text, and the factory has you plan again with the answers on the previous board, so make each answerable in a line and keep the options distinct. Keep an answered question unchanged (same id, text, options and recommendation) so its answer stays on the board.

## File areas

Use the narrowest directories that hold the change, with a trailing `/`, or single files. Typical areas:

- an agent's own code: `apps/factory/src/<agent>/`;
- shared factory modules, one file each: `apps/factory/src/steps.ts`, `apps/factory/src/markdown.ts`, ...;
- wiring: `apps/factory/src/index.ts`, `apps/factory/src/agents.ts`, `apps/factory/cloudflare.config.ts`;
- the website: `apps/website/src/`;
- docs: `README.md`, `AGENTS.md`, `docs/design/`;
- dependencies: a task that adds, removes or upgrades a dependency lists `pnpm-lock.yaml`, `pnpm-workspace.yaml` when the version goes in its `catalog:`, and each `package.json` it changes. The build may change only catalog entries in `pnpm-workspace.yaml`, never pnpm's settings such as `minimumReleaseAge*`, `allowBuilds` or `overrides`; if a task needs one, ask a question instead.
- a skill: `.agents/skills/<agent>/`. The factory builds it; a person merges it.
- a workflow or other file under `.github/`: the factory drafts the change as a diff on the issue and a person applies it. Keep such a task's files only under `.github/`; a task that mixes them with other paths is built by a person.
- the policy and environment, `.agents/policy.json` and `.agents/environment.json`: a person builds the task.

Wiring files and `README.md`/`AGENTS.md` are touched by most features, and `pnpm-lock.yaml` by every dependency change. Put them in one task, or make the tasks that touch them depend on each other, or the plan is refused for overlapping areas. Avoid patterns that start with a wildcard: they overlap every other area.

## Done conditions

Make each checkable. Every code task includes "`vp run ready` passes". Name the unit tests a task adds next to its pure logic (`*.test.ts`, from `vite-plus/test`), and the README or AGENTS.md sections it updates when behavior or the code map changes.

## Rules to plan around

- Keep the rules in `AGENTS.md`: agents hold no credentials, the Workflow does every write, untrusted text stays data, and only the factory's code decides what merges. A direction that needs one loosened gets a question, not a task that loosens it.
- What an agent does on one repository belongs in that repository's skill, not in the factory code.
- Anything that needs the deployed Workers (Workflows, Durable Objects, Containers, the GitHub App) cannot be tested in a sandbox; give such tasks a done condition a maintainer checks after deploy.
