---
name: plan
description: Plan a direction issue in any repository. Use when you turn a larger goal into tasks with file areas, done conditions and questions for a maintainer, or change a board after a maintainer's feedback on its tasks.
---

# Planning a direction

This is the factory's default planning skill. A repository can replace it with its own skill, which names its layout, its typical file areas and its rules.

## What to read first

- The repository's own instructions for contributors and agents, when it has them: a file such as `AGENTS.md`, `CONTRIBUTING.md` or the README's development section. They name the layout and the rules every change must keep.
- The direction issue, then the writers' comments on it, oldest first, as amendments to its body. Then any design note it names.
- The code the direction touches. Search the clone; do not guess where things live.

## What a good plan is

Write in simple English: short sentences and common words.

- A summary a maintainer can approve in a minute: the goal, the approach and what changes for the people who use the project, in a short paragraph. The task table sits below it, so do not list the tasks.
- Tasks a reviewer can review one at a time, each with one deliverable, usually one pull request, and a size: S (under an hour), M (a few hours) or L (a day or more). Split an L task whose parts can land on their own.
- Dependencies only where a task needs another task's code. Tasks with no dependency between them may run at the same time, so their file areas must not overlap.
- Questions only when the plan depends on the answer, each with a recommendation and options that are clearly different, answerable in one line. Keep an answered question unchanged, so its answer stays on the board.

## File areas

- Use the narrowest directories that hold the change, or single files. A pattern that starts with a wildcard overlaps every other area.
- A task's area holds every file its change must touch, callers and tests included. When it changes a type, a function or an export, search for the files that use it. If that pulls in another task's files, merge the tasks or make one depend on the other.
- Files that many tasks would touch (an entry point, the shared docs, a manifest and its lockfile) go in one task, or the tasks that touch them depend on each other.
- Put the docs that describe the code layout in one task that depends on the others and runs last.

## Done conditions

Make each one possible to check: a named test next to the code, a doc section updated, and the repository's full checks passing. Anything that can only be checked after a deploy gets a condition a maintainer checks then.

## Feedback on tasks

When the factory asks only for the tasks a maintainer's feedback changes, return only those, the follow-ons one hop away with a reason, the tasks to add or drop with a reason, and a new summary when it changes. Everything else stays as it was. When the feedback needs more than that, return a broader change alone, with one short reason.

## Rules to plan around

Keep the repository's rules. If a direction needs one made weaker, ask a question; do not plan a task that does it. What an agent does on one repository belongs in that repository's skill.
