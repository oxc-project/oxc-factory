# M3 direction issue drafts

Not for `main`: drafts of the two direction issues filed together from `docs/design/self-development-m3.md` §9 (directions 1 and 2, §10 H). Each is filed as an issue body as written, then a writer adds `plan: run`. Direction 3 (budgets and the coordinator) is drafted after #155 lands.

---

## Direction 1

**Title:** Conflict rounds of their own, and a person's pull request closes out its task

### Goal

A board's pull request that conflicts after a sibling merges is rebuilt at once, without spending the task's review rounds, and a person task closes out when the writer merges the pull request that builds it, without a tick.

Two things slowed the boards built since M2 (`docs/design/self-development-m3.md` §0):

- **Conflict rounds spend review rounds, and start late.** `nextActions()` (`apps/factory/src/plan/schedule.ts`) takes a conflict's round from the same `MAX_FIX_ROUNDS` as a review's (`fix_rounds` in `status.json`, `plan/status.ts`), so a task that used its rounds on findings falls to `needs-person` when `main` moves (#149, #123 t04). And a sibling's conflict is read only when some trigger advances the board: #144 conflicted after #143 merged and waited until a writer added `plan: approved` again.
- **A person task needs a tick after its pull request merges.** `closedOutFact()` (`plan/advance.ts`) counts only a writer's tick on the status comment that showed the status; the pull request the person merged says nothing to the board, and one tick did not save in GitHub's UI.

What it should do:

- **A cap for conflicts.** `MAX_CONFLICT_ROUNDS = 3` in `plan/schedule.ts`, counted in a new per-task `conflict_rounds` in `status.json`. A round with `fix_cause: "conflict"` spends only it; review and writer rounds spend `fix_rounds` as today. `parseStatus()` reads a status written before the field as 0, and `carryStatus()` keeps it as it keeps `fix_rounds`. The `needs-person` reason names which cap ran out.
- **Siblings read on a merge.** The advance that records a merged task (from `routeBuildClosed()`, or review's `hand-back-merge`) reads `mergeable` on every other open pull request of the board in the same run; a `null` `mergeable` is read again a few times within the step, then left to the next advance. A conflict it finds starts a conflict round in that advance, within `MAX_RUNNING_TASKS`.
- **A pull request that names its task.** A line `Builds #<n> t<NN>` in a merged pull request's body closes out task `tNN` of issue `#n`'s board. `routeBuildClosed()` routes a merged pull request into the default branch whose body has the line (a new `personBuildLine()` parser, one line, exact shape) as an `advance` with a new reason. The advance re-reads the pull request live: merged into the default branch, the body still naming the task, merged by someone who passes `hasWriteAccess`, and the task `person-builds` or `drafted` with every dependency merged. Then the task is `merged` with that pull request as its `pr`, and the status comment links it. The tick stays, for work with no single pull request.
- **The relay forwards it.** `.github/workflows/relay.yml` forwards `pull_request.closed` only for `factory/build-` heads today; it also forwards a closed pull request that GitHub reports merged. This is under `.github/`, so the build posts it as a draft and a writer applies it.

### Constraints

- A pull request body is untrusted text: the line only names a task. Every fact is read live in the advance (merged, base, merger's write access, the task's state and dependencies), never from the payload. A pull request merged by someone who cannot push closes nothing.
- `status.json` is written only through `writeStatus()`, and `parseStatus()` keeps failing closed on a field it does not know or a count over its cap.
- The relay's `if` may only skip events every `route()` ignores; `src/relay.test.ts` must pass with the new event shape added.
- Use the Workers-runtime tests (`docs/workers-tests.md`) for the advance that reads siblings after a merge and for the close-out by a pull request. Builds may not change pnpm's settings. A person merges every planned task outside the policy's list.

### Questions for the plan

- **Where the sibling read lives.** In the advance step that already reads the board's pull requests (`pullFacts()`), or a step of its own after it? Recommended: the same read, retried for `null` `mergeable`, so `nextActions()` stays one pure call over one set of facts.

### Done when

- A conflict round spends `conflict_rounds`, never `fix_rounds`, and a task whose conflict rounds run out goes to `needs-person` naming that cap, with `schedule.ts` and `status.ts` tests.
- An advance after a merge starts a conflict round for a sibling that conflicts, with a Workers-runtime test.
- A merged pull request with `Builds #<n> tNN`, merged by a writer, closes out a `person-builds` task; one merged by someone who cannot push, or naming a task whose dependencies are not merged, closes nothing; with tests.
- The relay change is drafted on the issue and `relay.test.ts` covers the event.
- `docs/agents/plan.md` describes both. `vp run ready` passes.

### Out of scope

- Stacking dependents on unmerged branches (`self-development-m3.md` §3: not in M3).
- Rebasing conflicts with the rebase queue instead of rebuilding.
- Raising `MAX_FIX_ROUNDS`, and anything in `review/` (#155, #169).
- Closing the direction issue (#173).

### Design doc

`docs/design/self-development-m3.md` §2 and §6.

---

## Direction 2

**Title:** A policy deny-list for planned-task auto-merge, before widening it to factory code

### Goal

The repository's policy can list paths a planned task never auto-merges even when `auto_merge["planned-task"]` covers them, and the merge gate refuses a change that reaches a denied module through a new import, so the list can later widen to the website and then the factory's own code, step by step, as #155's numbers allow.

Today a person merges every planned task outside `README.md`, `AGENTS.md`, `docs/**/*.md` and the test files (#151, #167), and that merge is the board's longest wait: approved pull requests waited 8–9 hours (#115, #116, #118) and 2–4 hours (#157, #158) (`docs/design/self-development-m3.md` §0). Widening the allow list to `apps/factory/src/**` today would also let the merge gate, the floors and the token code merge on the review agent's word, since the policy has no way to subtract (`policy.ts` refuses `!` in a pattern).

What it should do:

- **`auto_merge_except`.** A new optional policy key, `auto_merge_except: { "planned-task": [patterns] }`, with the same pattern syntax and caps as `auto_merge` (`apps/factory/src/policy.ts`), defaulting to empty. It only narrows: a path it matches never auto-merges as a planned task, whatever `auto_merge` says. `policyRefusal()` (`apps/factory/src/review/report.ts`) reads it beside the allow list, in merge-decision and again in the merge step at the base branch's newest commit, and the not-merged comment names the denied path through `inlineCode()`.
- **New imports of a denied module.** `importsDenied()` (a new pure module under `apps/factory/src/review/`) refuses a planned task whose diff adds, in a file the allow list admits, an `import` or `export … from` of a module the deny-list matches, resolved relative to the file. It reads only the added lines of the changed files at the reviewed head, through the API the merge step already uses; a dynamic `import()`, a line it cannot parse, or a file it cannot read refuses the merge. The not-merged comment says which file imports which denied module.
- **The docs.** `docs/agents/policy.md` documents the key and the import check; `docs/agents/review.md` the merge rule.
- **The first widening, drafted.** This repository's `.agents/policy.json` gets the deny-list from `self-development-m3.md` §1's table and adds `apps/website/src/**` to `auto_merge["planned-task"]` with `apps/website/src/server/**` denied. `.agents/` is behind the floor, so the build posts this as a draft for a writer to apply; widening to `apps/factory/src/**` waits for #155 t05's numbers (§1's thresholds) and is a separate policy change.

### Constraints

- Every change here is to the merge gate (`review/report.ts`, `review/workflow.ts`, `policy.ts`), so a person merges every pull request of this board, whatever its paths. The task areas should not overlap #155's or #169's in `review/`.
- `auto_merge_except` can only remove a path from auto-merge: it adds no allowed path, lifts no floor (`TRIAGE_FORBIDDEN_PREFIXES`, `isSensitivePath`), and an invalid one makes the whole policy `policy-invalid`, which merges no planned task, as today.
- `importsDenied()` fails closed: anything it does not understand refuses the merge. It is a check on top of the deny-list, not a replacement for a person reading the gate.
- `protected.test.ts` pins this repository's bump-deps bar; keep it passing. Builds may not change pnpm's settings.

### Questions for the plan

- **Where the import check reads files.** The compared files' patches from merge-decision's compare, or each changed file's content at the head through the contents API? Recommended: each file's content at the reviewed head, since a compare patch can be cut short, and a file over the contents API's size refuses.

### Done when

- A path `auto_merge["planned-task"]` allows and `auto_merge_except["planned-task"]` lists does not merge, in merge-decision and in the merge step, with `report.test.ts` and `policy.test.ts` tests; a policy without the key behaves as before.
- A planned task that adds an import of a denied module from an allowed file does not merge, nor one with a dynamic import or an unreadable file, with tests.
- The policy change for the website step is drafted on the issue.
- `docs/agents/policy.md`, `docs/agents/review.md` and `AGENTS.md`'s review rules describe both. `vp run ready` passes.

### Out of scope

- Listing `apps/factory/src/**` in `auto_merge["planned-task"]` (waits for #155 t05's numbers, `self-development-m3.md` §1).
- The scheduler, conflict rounds and person close-outs (the other M3 direction, in `plan/`).
- The review prompt, the re-review and finding threads (#155, #169).

### Design doc

`docs/design/self-development-m3.md` §1.
