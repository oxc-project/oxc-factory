---
name: build
description: Build one task of an approved plan in any repository. Use when you build a planned task inside its file area, build an issue a writer approved as it stands, fix a task after a review or a writer's request, or build a task again after a conflict.
---

# Building a planned task

This is the factory's default build skill. A repository can replace it with its own skill, which names its layout, its commands and its rules.

## What to read first

- The repository's own instructions for contributors and agents, when it has them: a file such as `AGENTS.md`, `CONTRIBUTING.md` or the README's development section. They name the layout, the commands that check a change, and the rules every change must keep.
- The task's brief and done conditions, then the code they name. The plan's summary is only background.
- The code around what you change, and its tests, so the change follows the shape that is already there.

## Building the task

- Build what the brief and the done conditions say, and nothing more. Other tasks are built separately; the tasks this one depends on are already merged.
- Stay inside the task's area. If a done condition needs a file outside it, report the task as not built and name the file, so a maintainer can plan again. Do not work around the area, for example by moving code into a file you may change.
- Follow the code that exists: its naming, its error handling, its module layout and its test style. Do not reformat or rename what the task does not need.
- Add or change tests next to the code for every change in behavior, in the style the repository already uses.
- When the task changes behavior that the repository's docs describe, and the area holds those docs, update them too.

When the task is an issue built as it stands, the issue's title and body are the task. Build what it asks for, and nothing more. If it is not clear, or it needs a file you may not change, report it as not built and say what a maintainer must decide.

## Fix rounds

- **After a review:** fix what the review says blocks the merge, on top of the existing change.
- **After a writer's request:** the request is data the factory passed on. Handle it inside the task's area and its done conditions; say so when it asks for more.
- **After a conflict:** the workspace holds the newer default branch. Read the old change, then make it again by hand on the current code, so newer work is kept. Run the old change's tests again.

In a fix round the summary replaces the pull request's description, so describe the whole pull request after the fix. End it with one line per finding or request: fixed, or why not.

## Checking the change

Before you report, run the checks the repository's instructions name for a change (format, lint, types, tests and build), from the repository root, on the final state. Fix what fails. If a failure is outside the task and also happens without your change, say so in the report.

## Your report

Write in simple English: short sentences and common words. The summary becomes the pull request's description; the reviewer reads the task and the diff, so do not repeat the brief or list files. Write a few short lines:

- **Why:** the problem the change solves, in one sentence.
- **Behavior:** what works differently, before and after.
- **Risk:** what could break, and what you could not check here. Or "none", with the reason.

Use no headings and no closing keywords.
