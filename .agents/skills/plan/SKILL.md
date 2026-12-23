---
name: plan
description: Plan a direction issue in oxc-factory. Use when you turn a larger goal into tasks with file areas, done conditions and questions for a maintainer.
---

# Planning directions in oxc-factory

oxc-factory is a Vite+ monorepo of Cloudflare Workers. It is a pnpm workspace, with packages under `apps/*`. The factory gives you the `AGENTS.md` files that cover what you open: the root's with your first command, and a folder's own when a command names that folder. They hold the rules that every change must keep. If none came, read them yourself. Name each folder a task will change in a command (`ls <folder>`), so you plan by its rules. The agents live in `apps/factory`. The website lives in `apps/website`. Design notes live in `docs/design/`. If the direction names one, read it.

## What a good plan is

Write in simple English: short sentences and common words, so a reader whose first language is not English follows it.

- A summary that a maintainer can approve in one minute, by adding `plan: approved`. Give the goal, the approach, and what it changes for people who use the factory, in a short paragraph (about 600 characters). The status comment shows the task table right below the summary. So do not list the tasks or their files in it.
- Tasks that a reviewer can review each on its own. Each task has one deliverable, usually one pull request. Its size is S (under an hour), M (a few hours) or L (a day or more). Split an L task when its parts can land on their own.
- Dependencies only where a task needs another task's code. Tasks without a dependency may run at the same time, so their file areas must not overlap.
- Questions only when the plan depends on the answer. Give a recommendation with each one. A maintainer answers by ticking an option, or with their own text. Then the factory has you plan again, with the answers on the previous board. So make each question possible to answer in one line, and keep the options clearly different. An answered question is settled: it rides the board's `settled` list, whole, with its answer, so plan by the answer and do not ask it again. A new question takes an id no settled entry uses.
- A value that the direction or a writer's comment asks for and does not give — a cap, a limit, a threshold, a default, a name — is a detail question: give it 2 to 4 options and a recommendation, and write the briefs its answer changes as `per qN`, so the answer reaches the build beside the brief. A value a writer already gave is used as given: ask nothing for it and record no pick. A value that only shapes how a task's code is written inside its area, such as a local name or a test fixture, stays with the build. When the plan cannot ask — its open questions reach the cap, or a fix turn asks no question — record the value in `picks` instead: one entry with its `id` (`p1`, `p2`, ...), the `task` it affects, the `value`, what the ask `follows` in the direction, and a `reason`. A `value` is at most 100 characters, and `follows` and `reason` are at most 200 each. A new pick takes the next id no pick on the previous board used: ids never restart at `p1`. A pick a writer answered is a value a writer gave, so plan by it and record no pick for it.

## A re-plan that only task feedback asks for

A maintainer can quote-reply a task's line in the status comment, or one of its done items' lines (`Task tNN done M:`), and write what should change. When nothing else changed, the factory does not ask you to plan the board again. It asks only for the tasks that feedback changes, and it merges them into the previous board itself. So never return the whole plan then, and never plan the other tasks again.

Return only these:

- the tasks the feedback names, changed, with `by: "feedback"`;
- the **follow-ons**: tasks one hop from a task the feedback names as a whole, with `by: "follow-on"` and a `reason` of one sentence. One hop means that one depends on the other, or that their file areas or `changes` may overlap. The factory works that out from the previous board alone, so a wider area reaches nothing;
- the tasks to add, each with an id no task has and a `reason`;
- the tasks to drop, each with a `reason`. Only a task the feedback names as a whole may go: a done item is changed in its task, never dropped;
- a new summary, when the feedback changes it.

Everything else stays as it was: the other tasks, the questions, the answers, the picks and the out-of-scope list. A pick on the board stays as it is: record no new pick. Do not reword a question, and do not rename a task, to make room for the change.

A done item's quote names that item alone. You may change only that item: give the task back with every other field and every other done item as the previous board has them.

Some feedback needs more than this: a task that no feedback names, a different direction, a question changed. Then return a **broader change** alone, with one short reason, and change nothing else. The factory refuses that re-plan and comments on the issue, so that a writer can quote the other tasks' lines or plan the whole board again with `plan: run`. Never return the whole board to make such a change.

Each reason is at most 200 characters. A changed task keeps its id from the previous board.

## Size and dependencies

- **The cap.** A task's area is what one build reads and changes. It holds at most 40 files at the commit you plan from (`MAX_TASK_FILES` in `apps/factory/src/plan/board.ts`). The factory counts the files that each task's area matches at that commit. It refuses a plan over the cap, and names the task and its count. Split the task, or make its area smaller, down to the files the work needs. A task that names a package's whole `src/` is several tasks.
- **The step budget.** Size a task against the build's step budget. S gets 100 tool steps, M gets 175, and L gets 250 (`STEP_BUDGETS` in `apps/factory/src/build/budget.ts`). One step is one tool call. A turn that uses up its steps ends before the work is done. Work that would not fit in L is two tasks.
- **Its own area.** Check that each task can do its work inside its own area. Its code or tests may need something that a dependency must provide: a fake, a helper, an export, a type. Then that dependency's brief says to provide it, and the task's `depends_on` names that dependency. If not, the task needs a file it may not change, and the build stops.
  Its area also holds every file its change must touch, including the callers of what it changes. When a task changes a type, a function or an export, search the clone for the files that read it, and add them to the task's area. If that pulls in another task's files, merge the two tasks, or make one depend on the other.

## File areas

Use the narrowest directories that hold the change, with a trailing `/`, or single files. Typical areas:

- an agent's own code: `apps/factory/src/<agent>/`;
- shared factory modules, one file each: `apps/factory/src/steps.ts`, `apps/factory/src/markdown.ts`, ...;
- wiring: `apps/factory/src/index.ts`, `apps/factory/src/agents.ts`, `apps/factory/cloudflare.config.ts`;
- the website: `apps/website/src/`;
- docs: `README.md`, `docs/agents/`, `docs/design/`;
- the rules of a folder: its `AGENTS.md`, such as `apps/factory/src/plan/AGENTS.md`. The root `AGENTS.md` and `apps/factory/AGENTS.md` hold the rules for more than one folder;
- dependencies: a task that adds, removes or upgrades a dependency lists `pnpm-lock.yaml`, and each `package.json` it changes. It also lists `pnpm-workspace.yaml` when the version goes in its `catalog:`. The build may change only catalog entries in `pnpm-workspace.yaml`. It may never change pnpm's settings, such as `minimumReleaseAge*`, `allowBuilds` or `overrides`. If a task needs such a change, ask a question instead.
- a skill: `.agents/skills/<agent>/`. The factory builds it, and a person merges it.
- a workflow or another file under `.github/`: the factory drafts the change as a diff on the issue, and a person applies it. Keep the files of such a task only under `.github/`. A person builds a task that mixes them with other paths.
- the policy and the environment, `.agents/policy.json` and `.agents/environment.json`: a person builds the task.

A task that changes a folder's rules edits that folder's `AGENTS.md` itself, so its area holds that file. Only one task edits the root `AGENTS.md`, `apps/factory/AGENTS.md` and `docs/agents/*.md`, and it depends on every other task that changes behavior: the board's last task, or a docs task of its own. It builds after the others merged, so its clone holds their code; its brief names the sections and agent pages to bring up to date. Leave these files out of every other task's area. Two open pull requests that edit the same file conflict, and each conflict costs a fix round.

Most features touch the wiring files and `README.md`. Every dependency change touches `pnpm-lock.yaml`. Put these files in one task, or make the tasks that touch them depend on each other. If not, the plan is refused because the areas overlap. Avoid patterns that start with a wildcard: they overlap every other area.

## Done conditions

Make each one possible to check. Every code task includes "`vp run ready` passes". Name the unit tests that a task adds next to its pure logic (`*.test.ts`, from `vite-plus/test`). When behavior or a rule changes, name the README or `AGENTS.md` sections that the task updates, in the task whose area holds them.

## Rules to plan around

- Keep the rules in the `AGENTS.md` files. Agents hold no credentials. The Workflow does every write. Untrusted text stays data. Only the factory's code decides what merges. If a direction needs one of these rules made weaker, ask a question. Do not plan a task that makes it weaker.
- What an agent does on one repository belongs in that repository's skill, not in the factory code.
- You cannot test in a sandbox anything that needs the deployed Workers (Workflows, Durable Objects, Containers, the GitHub App). Give such tasks a done condition that a maintainer checks after the deploy.
