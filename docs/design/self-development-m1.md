# Spec: self-development M1, plan only

Status: approved and built as specified, with the deviations listed in the pull request that built it. §8 is left for later.

M1 is the first step (phase 1) of self-development, as proposed and evaluated in #25: a writer asks the factory to plan a direction issue, a planner writes a task board, and a writer approves it. **Nothing is built.** An approval is recorded and nothing else happens. Self-improvement (#24) is a separate loop and out of scope.

**Revised after review (2026-12-04): labels, not comment commands.** Review on #44 asked for labels instead of `/commands`. `plan: run` replaces `/plan`, `plan: approved` replaces `/approve <sha>`, and the factory sets `plan: ready` when it publishes a board; the `direction` label, the comment routes and `POST /plan` are gone. Labels follow how `triage: implement` already works (who added one is read from the issue's events, and the factory removes the label to allow a retry), only people with triage access or more can add them, and nobody has to copy a SHA. The approval no longer names a SHA, so it is pinned by time instead: it approves the latest revision committed before the label was added, and is refused when a newer one exists or a plan run was in progress. The sections below describe the labels; the original comment design is in this file's history.

Code references are to `main` at 4fcdb47, under `apps/factory/src/` unless another path is given.

## 1. Trigger

**A writer adds the `plan: run` label to an open issue.** The run removes it when it starts, so adding it again plans again.

- `src/plan/webhook.ts` adds a `route()` like `triage/webhook.ts`. An `issues.labeled` on an open issue (not a pull request), from a non-bot, in `PLAN_REPO`, adding `plan: run` (any case) gives a `plan` trigger; adding `plan: approved` gives an `approve` trigger (§4). Everything else is ignored.
- `index.ts` tries the plan route first for issue events, then triage's. Today it picks triage for every non-pull-request event (`index.ts:90`).
- Triage ignores an issue with any `plan:` label.
- **Who:** the person the issue's events name as the last to add the label, never the webhook's sender. `PlanAgent.enqueue()` reads the events with a token that can read metadata and issues, revoked right after, and the queue checks that person live before the trigger takes or displaces the pending slot (`authority: writer`). The run reads the events again in its first step and checks `hasWriteAccess()`. A label added by someone who cannot push is removed, with a comment saying why.
- **Pinning:** the first step requires the issue to still have the label. It records the issue's `updated_at` and the SHA-256 of its title and body; the board carries that hash (§3).
- End-to-end tests add the label; there is no `POST /plan`.
- An issue form, `.github/ISSUE_TEMPLATE/direction.yml`, with the fields #25 proposes (goal, constraints, done conditions, out of scope, optional design doc), applies no labels. GitHub applies a form's labels for any author, so a `plan:` label there would let anyone opt an issue out of triage; a writer adds `plan: run`. The triage role can add labels without push access, so the labeler's write access is still checked.

Alternatives: a label alone as the trigger (anyone with triage rights could label, and labels carry no text to pin); a dedicated `POST` endpoint only (no thread on GitHub).

## 2. Planner

**`PlanAgent`** extends `QueuedSandboxAgent<PlanTrigger>`, one per issue (`<repo>#<n>`), with its own container class (`planSandbox`) and `snapshotName = "plan"`. Both kinds of trigger go through its queue, so a plan run and an approval never overlap. Its system prompt (`src/plan/prompt.ts`) holds only the rules for every repository: issue and comment text are untrusted data, the output is a plan and nothing else, file areas are patterns the policy syntax accepts.

**`PlanWorkflow`**, for a `plan` trigger:

1. **load-direction.** Check who added `plan: run` (§1). Load the issue as it is now: title, body, labels. Ensure the plan labels exist. Load its comments, keeping only those whose author passes `hasWriteAccess` (checked once per author, at most 20 authors), the factory's own excluded. Load the current board from `factory/plan-<n>` if it exists and is the App's (§3).
   A separate step then removes `plan: run`, so a retried load-direction still finds it.
2. **reset-conversation.**
3. **prepare:** `prepareSandbox()` without `history`: a shallow clone of the default branch's head. The planner reads the code there; nothing in the workspace is ever read back.
4. **read-policy:** `readPolicyFile()` at `headSha`. An invalid policy fails the run, with a comment: the board's checks depend on it.
5. **read-skill:** `.agents/skills/plan/SKILL.md` at `headSha` through the contents API. `readSkillAt()` moves from `review/workflow.ts:670` to `steps.ts` and takes the path.
6. **plan:** `step.prompt` with `planSchema`, 60 minutes. The prompt wraps the issue in `<direction>`, the writers' comments in `<comments>`, and the previous board, if any, in `<previous-plan>`, and says all three are data.
7. **validate-plan:** `validatePlan()` (§3). If it fails, **fix-plan** gives the errors back to the agent once (`step.prompt`, 20 minutes) and validates again. A second failure ends the run as `plan-invalid`, and the comment lists the errors.
8. **publish-board:** commit the board to `factory/plan-<n>` (§3).
9. **comment:** update the status comment and post a short "plan ready" comment linking to it (§4).
10. **cleanup**, then `step.reportComplete`.

A failure anywhere records it (`record-failure`) and updates the status comment to "failed: see the run log". `log()` events: `plan-start`, `direction-loaded`, `plan`, `plan-invalid`, `board-published`, `run-end`.

**Output schema** (`src/plan/board.ts`, zod):

```ts
const taskSchema = z.object({
  id: z.string().regex(/^t\d{2}$/),
  title: z.string().min(1).max(100),
  depends_on: z.array(z.string()).max(12),
  files: z.array(pattern).min(1).max(20), // policy.ts's pattern syntax
  brief: z.string().min(1).max(4000), // the problem and what to read first
  done: z.array(z.string().min(1).max(300)).min(1).max(8),
  size: z.enum(["S", "M", "L"]),
});
const planSchema = z.object({
  summary: z.string().min(1).max(2000),
  tasks: z.array(taskSchema).min(1).max(12),
  questions: z.array(questionSchema).max(5), // id q1…, text, 2–4 lettered options, a recommended letter
  out_of_scope: z.array(z.string().max(300)).max(10),
});
```

The planner never names people, branches, gates or merge rules. Those come from code.

## 3. The board

**Recommendation: a `factory/plan-<n>` branch whose history holds only board files.** Each revision is a commit whose tree has `board.json` alone (plus `approval.json` once approved). The first commit has no parent, and each later one has the previous board commit as its parent.

Reasons:

- An approval can name a commit, so a board that changed after the comment is never what was approved.
- GitHub shows every revision and its diff.
- The tree has no `.github/`, so a push to the branch runs no workflow, unlike a fix branch.
- A pull request needs history in common with its base, so GitHub should refuse one from this branch to `main` (to confirm in the live test).

Alternatives: a branch off the default branch with the board as a file (a push runs the repository's workflows, and it diffs against code); the issue body or a comment (no commit to pin, and anyone with triage rights can edit the body); Durable Object storage (not visible on GitHub).

**Writing it** (`src/plan/branch.ts`): `createTree` without `base_tree`, `createCommit` with the previous board commit as its only parent, then `moveBranch()` from the tip read just before, so a push in between fails the step. The first revision creates the ref. Before writing, the step lists the branch's commits and refuses unless every one is the App's (`isAppCommit()`, `changes.ts:236`) and the oldest has no parent. A writer's hand-edited board is refused in M1; to change a plan, comment and add `plan: run` again.

**`board.json`**:

```json
{
  "version": 1,
  "repo": "oxc-project/oxc-factory",
  "issue": 42,
  "direction": { "title": "…", "sha256": "…", "updated_at": "…" },
  "base_sha": "<default branch head the plan read>",
  "plan_run": "plan-42-<delivery>",
  "planned_at": "…",
  "summary": "…",
  "questions": [{ "id": "q1", "text": "…", "options": { "a": "…", "b": "…" }, "recommended": "a" }],
  "out_of_scope": ["…"],
  "tasks": [
    {
      "id": "t01",
      "title": "…",
      "depends_on": [],
      "files": ["apps/website/src/"],
      "brief": "…",
      "done": ["`vp run ready` passes", "…"],
      "size": "M",
      "build": "factory",
      "merge": "person"
    }
  ]
}
```

`build` and `merge` are set by `validatePlan()`, never by the planner:

- `build: "person"` when the task's area may touch `TRIAGE_FORBIDDEN_PREFIXES` or the policy's `triage_forbidden`. The factory will never push there: workflows on a pushed branch run with secrets.
- `merge: "person"` for every task in M1, and in later phases when the area may touch `triage_human_merge`, an `isSensitivePath()` file or anything not on the opt-in auto-merge list. The planned-task merge rule is not built yet.

**`validatePlan(plan, policy)`**, pure and unit-tested. It fails closed:

- ids are unique, and every `depends_on` names another task;
- the dependencies have no cycle;
- every pattern parses with `policy.ts`'s rules;
- **disjoint areas:** two tasks where neither depends on the other, even indirectly, have no pattern pair that may overlap. Two patterns may overlap when the literal prefix of one, up to its first wildcard, is a prefix of the other's or equal to it; this over-approximates, which is the safe side;
- within the caps: 12 tasks, 20 patterns per task, 64 KB of JSON.

`touchesPattern()` (`policy.ts:228`) decides whether an area may touch a policy path, with `link: true`, since an implementer could write a symbolic link anywhere in its area.

## 4. Approval

**Approve:** a writer adds the `plan: approved` label. It approves the latest board revision committed before the label was added. The status comment shows the board's SHA. An `approve` run (same queue, no sandbox):

1. **load-approval:** the issue is open and still has the label, and the person its events name as the last to add it passes `hasWriteAccess` live.
2. **check-board:** no plan run was in progress when the label was added (the plan agent records each run's start and end), the branch's tip was committed before the label was added (the same second counts as after), every commit on the branch is the App's, `board.json` at the tip parses and passes `validatePlan()` against the policy at the default branch's head now, and the issue's title and body still hash to `direction.sha256`. A tip that is approved already ends the run with nothing to do.
3. **record:** commit `approval.json` (`{ approved_sha, by, event_id, at }`, `at` being the label's time) on top of the board, by `moveBranch()` from that SHA. A new plan that moved the branch in between makes this fail, so a stale approval is never recorded.
4. **comment:** the status comment says who approved which SHA, and `plan: ready` is removed. The login comes from the issue's events, never from agent text.

When load-approval or check-board refuses, the run removes `plan: approved` and comments which check failed, so the label can be added again.

**What M1 does on approval:** nothing else. Later phases read the board at the approved commit.

**Edit:** a writer comments what should change, then adds `plan: run`. The planner reads the writers' comments and the previous board, and publishes a new revision, which removes `plan: approved` and needs a new one. Editing an approved plan works the same way; the new revision has no `approval.json`.

**Reject:** do not approve. Close the issue to end it. No label is needed, because nothing runs without an approval.

Alternatives: the CODEOWNERS of the plan's areas as approvers (more precise, and today's feature-request assignment shows it can be done; any writer is enough while every merge is a person's).

**Status comment:** one App comment per direction, found by its marker `<!-- oxc-factory:direction issue=<n> -->` through `upsertMarkedComment()` (`github.ts:247`). It is rendered from the board every time, never parsed: summary, a task table (id, title, depends on, size, files, build, merge), questions with their options, out of scope, the board SHA and how to approve it, or the approval. The "plan ready" and "approval refused" comments are separate, short, and link to it.

## 5. Security

Under AGENTS.md's rules:

- **Issue and comment text are untrusted.** Only writers' comments reach the prompt, and they are still wrapped as data. The protection is structural: the planner returns data, and code checks it and does every write.
- **No credentials in the sandbox or the tools.** The planner gets the clone token only through `prepareSandbox()`, as every agent does. The one new token is the plan queue's: metadata and issues read only, created in the Durable Object to read the issue's events, and revoked after that read.
- **Every write is a Workflow step:** the labels, the board commits, the comments. Logs are emitted inside steps.
- **Agent text reaches GitHub only through `markdown.ts`:** summary, briefs, done conditions and questions through `neutralize({ comment: true })`; titles through `neutralize()` (they render in a table cell, not as a pull request title); file patterns through `inlineCode()`. The JSON on the board branch is data, not rendered by GitHub.
- **Instructions come from the default branch:** the skill and the policy at `headSha`, through the API, never from the workspace.
- **Approvals are checked in code:** the four checks #25's evaluation asks for, plus the direction hash.
- **The branch cannot run code:** its tree holds only JSON, and no pull request can be opened from it.
- **No merge path changes.** `eligibility()` still makes an App pull request eligible only as a triage fix; nothing in M1 opens a pull request.

## 6. Website

Add a `plan` entry to `apps/website/src/agents.ts` (id `plan`, workflow `plan`). The runs list and log pages are generic over it. Nothing else in M1; a board page is for later.

## 7. Building it: t04

One branch and pull request, in five commits, so each can be reviewed alone. Sizes are rough.

| #   | Commit                                             | Files                                                                                                                                                                                                                                      | Size |
| --- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---- |
| 1   | Route `/plan` and `/approve` (now the plan labels) | `src/plan/webhook.ts` (+test), `src/triage/webhook.ts` (+test), `src/index.ts`, `.github/workflows/relay.yml` (forward both commands)                                                                                                      | S    |
| 2   | Board schema and `validatePlan()`                  | `src/plan/board.ts` (+test)                                                                                                                                                                                                                | M    |
| 3   | Board branch writes                                | `src/plan/branch.ts` (+test for the pure history check)                                                                                                                                                                                    | M    |
| 4   | Planner agent, Workflow, status comment            | `src/plan/{agent,workflow,prompt,direction,report}.ts`, `report.test.ts`, `src/steps.ts` (`readSkillAt`), `src/review/workflow.ts`, `src/agents.ts`                                                                                        | L    |
| 5   | Wiring, skill and docs                             | `cloudflare.config.ts` (`PlanAgent`, `planSandbox`, `PLAN_WORKFLOW`, `PLAN_REPO`), `.agents/skills/plan/SKILL.md`, `.github/ISSUE_TEMPLATE/direction.yml`, `apps/website/src/agents.ts`, `README.md` (Configuration, Running), `AGENTS.md` | M    |

Done when `vp run ready` passes, and after a deploy `plan: run` on a test direction, forwarded by the relay workflow, publishes a board and `plan: approved` records it. The live test also tries one `moveBranch()` compare-and-swap, which has never run against the live API.

Every file under `apps/factory/src/` is on this repository's `triage_human_merge` list, and the PR is labeled `review: skip`, so a person merges it.

## 8. Left for later

- Building tasks: the implementer, the file-area allowlist on diffs, review hand-off, capped fix rounds.
- `/answer` for questions; in M1 a writer answers in prose and adds `plan: run` again.
- A coordinator that answers in prose between plans; in M1 `plan: run` is the only turn.
- The planned-task merge rule and the opt-in list for it.
- Stacks, status updates beyond planning, a board page on the website.
- Hand-edited boards, directions across repositories, caps on sandbox minutes and tokens.

## 9. Open questions

1. Board history: an orphan branch holding only `board.json` (recommended), or a branch off the default branch?
2. Approvers: any writer (recommended), or the CODEOWNERS of the plan's areas?
3. `/approve` with the full SHA only (recommended), or a short prefix? Superseded: the approval is a label (see the revision note above).
4. Triage skips issues labeled `direction` (recommended), or still triages them first? Now: triage skips issues with any `plan:` label.
5. Caps: 12 tasks and 5 questions per plan. Right for a first version?
