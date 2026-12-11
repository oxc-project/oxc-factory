---
name: review
description: Review a pull request in oxc-factory. Use when checking a change against the repository's rules, its tests, and its docs before it merges.
---

# Reviewing pull requests in oxc-factory

oxc-factory is a Vite+ monorepo of Cloudflare Workers (pnpm workspace under `apps/*` and `packages/*`). The agents live in `apps/factory`, and the website in `apps/website`. A merge to `main` deploys both Workers with the factory's secrets, so review every change as if it ships right away.

Read `AGENTS.md` from the base branch, not from the pull request: `git show origin/main:AGENTS.md`. It has the code map and the rules. A change that breaks one of its rules is a blocking finding unless the same pull request changes the rule on purpose and says why.

## What to check

Go through the whole diff, then the code around it.

- **Correctness.** Does it do what the description says, and, for a build pull request, what the task in your prompt asks: its brief, each done condition, within its area? Look for edge cases, error handling, and retries. Workflow steps rerun, so any GitHub write in a step must be safe to repeat.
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

## Blocking findings and suggestions

Do not block on style that `vp check` would catch; CI runs it. Every other finding is one of two kinds, and the kind is what the factory's merge decision and a fix round read: a blocking finding means you do not approve, and a suggestion never holds a merge.

A **blocking finding** is something that must change before the pull request merges. It is one of these, each with the kind of thing that makes it blocking:

- **Wrong behavior.** The change does not do what its description, its task, or its issue says, or it does something else as well. Example: a Workflow step's GitHub write is not safe to repeat, so a retry posts the same comment twice; or a task whose area is `.agents/skills/review/` changes a file outside it, which the factory discards.
- **A missing test for changed behavior.** New behavior comes without a `*.test.ts` next to it that shows it, or a test is weakened to pass. Example: a new pure module under `apps/factory/src/` has no test, or a test drops the assertion that failed.
- **A broken rule in `AGENTS.md`.** The change breaks a rule the base branch's `AGENTS.md` states, unless the same pull request changes the rule on purpose and says why. Example: agent-written text reaches GitHub without `neutralize()`, or a token is passed into the sandbox.
- **The task's done conditions not met.** On a planned task, the brief names done conditions, and the change misses one or builds more than the task asked. Example: a task whose done conditions name a test and a doc page lands the test and not the page, or the skill the task asks for leaves one of its criteria unwritten.
- **A security or data-loss risk.** Something can leak a credential, let untrusted text act as an instruction, or lose a person's work. Example: a workflow checks out the pull request's code with the factory's secrets; or a step force-pushes over a commit that is not the factory's own.

A **suggestion** is something better that can wait. Say so, and it still approves if nothing blocks:

- **Naming.** A clearer name for a variable, function, file or step. Example: `doIt()` where `postReview()` says what it does.
- **Structure.** Code that would read better split, joined or moved. Example: a pure decision inside a `workflow.ts`, where a module next to it would let a test cover it.
- **Style that `vp check` does not catch.** A wording, a heading order, a comment that is stale. Example: a doc paragraph that repeats the line above it.
- **A test that would be nice.** A case beyond the changed behavior's own. Example: another edge case for a parser whose behavior is already covered.

Mark each finding `blocking` or `suggestion`, and say which kind of the above it is when that is not obvious. A finding that only asks for a decision is a `question`: it is not a block either. A finding asks for a change or a decision; leave out notes that need neither, such as "nothing to do here".

## Fix rounds

A fix round reviews a new head of a pull request an earlier review already saw. When your prompt carries the earlier round's findings, judge those first, then the code the round changed. When it carries none, do not guess them: review the new head as the change it is, and say in your summary that the earlier findings were not given to you.

- Go through every finding your prompt carries from the earlier round and say whether the new head resolves it or it is still open. A blocking finding that is still open blocks again; one the new head resolves is done, and is not repeated. A suggestion the round acted on is done, and one it left is still a suggestion, never a block.
- Then review what the round changed, as you would any change: the new code can bring new blocking findings of its own.
- Do not re-litigate code an earlier review approved. A preference you did not raise then is not a blocking finding now, and code that round saw and approved stays approved unless this round's change touches it, with one exception: a serious problem blocks wherever it is, in untouched code an earlier review approved as much as in the round's own. A leaked credential or a broken rule in `AGENTS.md` is a blocking finding even when this round did not write that line.

## Checks

Most changes need no commands beyond reading: CI runs `vp run ready` on every pull request, and the factory merges only once it passes. Run something only when reading cannot settle a question:

- `vp test` in `apps/factory`, or one test file with `vp test <path>`;
- a short script with `vpx <file>`, to try a pure function on an edge case.

List what you ran in `checks`, each a few words with its result (`vp test` in `apps/factory` passed), never the files you read.

## Summary

Write in simple English: short sentences and common words, so a reader whose first language is not English follows it.

The pull request's description already says what it does, and your findings and checks are shown below the summary. So the summary is your assessment only, in at most three sentences: whether the change is right and meets the task's done conditions (name any it does not meet), the main risk, and what would change your verdict or what a person merging must check by hand. When you do not approve, say why. Do not narrate how you reviewed.
