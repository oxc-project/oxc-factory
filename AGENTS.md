# Working on oxc-factory

oxc-factory is an autonomous software factory: Cloudflare Workers that run maintenance agents against GitHub repositories. Read `README.md` for what it does. This file covers working on the code.

## Commands

- Run `vp run ready` before you finish. It generates Worker types, runs `vp check` (format, lint, types), runs every app's `test` script, and builds every app. CI runs the same command, and it is the required `ci` check.
- Unit tests live next to the code as `*.test.ts`, import from `vite-plus/test`, and cover pure modules only. `apps/factory/vite.config.ts` leaves the Workers plugin out in test mode, so they run in Node.
- Run `cf` as `vpx cf <command>`; it is a local dev dependency.
- `.github/workflows/deploy.yml` deploys on push to `main`, uploading the code and the Worker secrets together.
- To test an agent end to end after a deploy, follow the steps in the README's "Running and inspecting" section:
  - start a bump-deps run with `vpx cf workflows instances create bump-deps --body ...`, a triage run with `POST /triage` (or a `/triage` comment on an issue), a review run with a `/review` comment on a pull request, or a plan run by adding `plan: run` to an issue (then `plan: approved` to approve its board);
  - watch it with `vpx cf workflows instances get <id> --workflow-name <bump-deps|triage|review|plan>`;
  - read its log with `vpx apps/factory/scripts/logs.ts <id>`.

## Code map

- `apps/factory`, the agents, deployed as the `factory` Worker:
  - `src/index.ts`: the Worker entry. It handles the cron, `POST /run`, `POST /triage`, and `POST /webhook`, which it routes to plan (`plan: run` and `plan: approved` added to an issue, a tick in a plan's status comment, a quote-reply of a plan's question), triage (other issue events) or review (pull requests).
  - `src/agents.ts`: each agent's Durable Object, by repository, issue or pull request.
  - `src/sandbox-agent.ts`: `SandboxAgent`, the Think agent base class whose Durable Object owns a sandbox Container.
    - The sandbox bootstrap and snapshots.
    - The model tools: `run_command`, `write_file`, `fetch_url`.
  - `src/tools.ts`: the pure helpers behind the sandbox and the tools: workspace paths, the fetch allowlist, truncation, `git diff --raw` parsing.
  - `src/steps.ts`: what the Workflows share: step retry settings, `prepareSandbox()`, the prepare step, which creates and revokes the clone token, `readChanges()`, which fails a step without retries on a change the factory does not commit (a submodule), and `readSkillAt()`, which reads a skill through the API for the agents that must not read it from their sandbox (review, plan).
  - `src/run-queue.ts`: `QueuedSandboxAgent`, the base of the triage, review and plan agents. It queues runs: one active, at most one pending, kept and retried when its start fails.
  - `src/run-queue-decision.ts`: `decide()`, the queue's pure decision: what a new trigger does, and when a command's author must be checked before it may take or replace the pending trigger.
  - `src/snapshots.ts`: `SnapshotRegistry`, where each agent class keeps its sandbox snapshots.
  - `src/environment.ts`: a repository's `.agents/environment.json`: its schema, the environment snapshot's key, and when to restore or build it.
  - `src/sandbox-start.ts`: what `prepare()` starts the sandbox from, and when it saves a snapshot.
  - `src/sandbox-generation.ts`: the generation each `prepare()` call (and the cleanup step) claims, which makes an earlier, still running call stale, and `DestroyTracker`, the container destroys in flight.
  - `src/github.ts`: the GitHub App client and shared GitHub helpers.
  - `src/branches.ts`: the branches bump-deps and triage push to (fixes and features), by which the review agent tells the factory's own pull requests apart.
  - `src/codeowners.ts`: CODEOWNERS parsing and matching, for assigning feature requests.
  - `src/webhook.ts`: webhook signature verification, delivery ids, labels and bots, shared by the agents' `route()`s.
  - `src/markdown.ts`: the only path for agent text to GitHub: `neutralize()` and `agentMarkdown()` for prose, `neutralizeTitle()` and `neutralizeAfterKeyword()` for pull request titles, `inlineCode()` and `fence()` for paths and code, `blobLink()` for links to repository files, and `absolutize()`, which makes relative repository links absolute.
  - `src/changes.ts`: the change pipeline, which turns sandbox changes into a commit on the cloned `headSha` through the Git Data API (modes and symbolic links kept), a branch and a pull request. bump-deps and triage use it.
  - `src/protected.ts`: the paths the factory refuses to commit or merge on every repository (the floor), and `bumpDepsForbidden()`/`triageForbidden()`, which add a repository's policy to it.
  - `src/policy.ts`: a repository's `.agents/policy.json`: its schema, size cap and path patterns (`touchesPattern`).
  - `src/manifests.ts`: the changes bump-deps may make to `package.json`, `pnpm-workspace.yaml` and `pnpm-lock.yaml`: registry versions only.
  - `src/log.ts`: structured logs.
  - `src/bump-deps/`, the dependency-upgrade agent:
    - `workflow.ts`: `BumpDepsWorkflow`, the run.
      - Steps: reset-conversation → prepare → read-policy → read-skill → upgrade (the agent's turn, `step.prompt`) → verify → pull-request → auto-merge (only when `auto_merge["bump-deps"]` lists every path), or close-stale-pr when nothing changed → cleanup.
    - `agent.ts`: `BumpAgent`, one per target repository.
    - `prompt.ts`: the system prompt and `SKILL_PATH`.
    - `report.ts`: the report schema and the PR body.
  - `src/triage/`, the issue-triage agent:
    - `webhook.ts`: `route()`, which decides what starts a run.
    - `agent.ts`: `TriageAgent`, one per issue.
    - `workflow.ts`: `TriageWorkflow`, the run.
      - Steps: load-issue → reset-conversation → prepare → read-skill → investigate (`step.prompt`) → record-investigation → for confirmed bugs, read-policy → (unless the policy is invalid, which skips the fix) reset-workspace → fix (`step.prompt`) → verify → pull-request → request-review, or close-stale-pr when the default branch already has the fix; for feature requests, find-owners → assign → then comment → labels → cleanup, or mark-failed → cleanup.
      - An assignee's `triage: implement` label (checked in load-issue) runs: load-issue → reset-conversation → prepare → read-skill → read-policy → implement (`step.prompt`) → verify → pull-request (`factory/feature-<n>`) → request-approver-review → request-review → record-feature → comment → labels → cleanup.
    - `issue.ts`: loading the issue and setting its state label.
    - `labels.ts`, `report.ts`, `context.ts`, `prompt.ts`: state labels, output schemas and rendering, the issue as the prompt shows it, and the system prompt.
  - `src/review/`, the pull-request review agent:
    - `webhook.ts`: `route()`, which decides what starts a run.
    - `agent.ts`: `ReviewAgent`, one per pull request.
    - `workflow.ts`: `ReviewWorkflow`, the run.
      - Steps: load-pr → reset-conversation → prepare (checks out the pull request's head) → read-skill (from the base commit, through the API) → review (`step.prompt`) → record-review → compare (a failure leaves the list incomplete) → merge-decision → post-review → cleanup → if `mergeDecision()` allows, merge-check-N and merge-wait-N until the required checks pass (every check, without required ones) → merge, or report-not-merged when it cannot → finish.
    - `pr.ts`: loading the pull request, deciding who may have it merged (`Eligibility`), and reading the checks a merge waits for (`loadCheckGate()`).
    - `merge.ts`: the merge gate's pure logic: the compared files, `stopReason()`, `mergeReadiness()`.
    - `report.ts`, `prompt.ts`: the output schema, `mergeDecision()`, review rendering, and the prompts.
  - `src/plan/`, the plan agent (self-development M1, `docs/design/self-development-m1.md`, and M2's answers, `docs/design/self-development-m2.md` §7a):
    - `webhook.ts`: the plan labels (`PLAN_LABELS`), `route()` for `plan: run` and `plan: approved` added to an issue, `routeAnswer()` for a tick in the status comment (`issue_comment.edited`) and a quote-reply of a question (`issue_comment.created`), and `isPlanLabel()`, by which triage's route skips plan issues.
    - `answers.ts`: answering questions: the status comment's boxes and revision marker, `tickChanges()`, `quoteAnswers()`, `resolveAnswers()` (what is recorded, and the notes for what is ignored), and `carryAnswers()` across a re-plan.
    - `agent.ts`: `PlanAgent`, one per direction issue; its queue runs both kinds of trigger. It records when plan runs start and end, and `planningAt()` asks the Workflows API whether a run that recorded no end (a terminated one) still runs.
    - `planning.ts`: `inProgressAt()`, whether a plan run was in progress when `plan: approved` was added, `runEnded()`, and `committedBefore()`.
    - `workflow.ts`: `PlanWorkflow`, the run.
      - A plan run: load-direction → remove-run-label → plan-started → reset-conversation → prepare → read-policy → read-skill (through the API) → plan (`step.prompt`) → validate-plan → (fix-plan → validate-fixed-plan) → publish-board → status → labels (`plan: ready` on, `plan: approved` off) → comment → plan-ended → cleanup.
      - An approval: load-approval → check-board → record → status → labels (`plan: ready` off) → comment. No sandbox.
      - An answer run: load-answers → (answer-notes) → either status (the comment rendered from the board again) when nothing is recorded, or plan-started → record-answers (a revision with `replan: true`) → status-answers → the plan run's steps from reset-conversation on.
      - A refused label: find-status → comment → remove-label → record-end.
    - `board.ts`: the planner's output schema, `validatePlan()` (shape, caps, dependencies, patterns, disjoint areas, `build` and `merge`), `checkBoard()` for an approval, `board.json`'s shape, `parseApproval()`, and `checkApprovedBoard()`, which the scheduler and builder will run on what `readApprovedBoard()` reads: the board passes `checkBoard()` against the policy now and waits for no re-plan, `approval.json` approves the commit whose board it is, and `status.json`, once there is one, passes `parseStatus()`.
    - `branch.ts`: the orphan board branch `factory/plan-<n>`: `boardHistoryProblem()` (up to `MAX_REVISIONS`, 500 inclusive, since the scheduler commits every status change), reading it, and `writeRevision()` by compare-and-swap. For M2 (not wired in yet): `readApprovedBoard()` reads an approved board and refuses one whose `board.json` or `approval.json` changed since the approval, or whose tip holds anything but them and `status.json` (`approvedTreeProblem()`), and `writeStatus()` commits a `status.json` that passes `checkApprovedBoard()` with the read's own `board.json` and `approval.json`, keeping those blobs; `statusText()` sorts keys, so a retry writes the same blob.
    - `status.ts`, `schedule.ts`: M2's build status and scheduler decision (§3, §5 of the M2 spec), pure and not wired in yet. `status.ts` is `status.json`'s shape, `parseStatus()` (checks it against its board, failing closed), `initialStatus()`, `carryStatus()` (a re-plan keeps only merged tasks whose work is unchanged, and adds a budget when it is spent) and `replanRefusal()`. `schedule.ts` holds the caps (`MAX_RUNNING_TASKS`, `MAX_RETRIES`, `MAX_FIX_ROUNDS`, the step limits, `BOARD_BUDGET_MS`) and `nextActions()`, which turns the board, its status and what the scheduler read live (`BoardFacts`) into the new status, the builds and fix rounds to start, and the notices and labels. A person's task is merged only when a writer closes it out (`closedOut`, honored against the status passed in, whose comment showed the box), never by a resume, and each resume applies once (`handled_resume`). Of a stop and a resume read together, the later by issue event id wins; a stop whose event is unknown wins.
    - `direction.ts`: who last added a label, from the issue's events (`lastLabeled()`, `labelProblem()`, `checkLabeler()`), the issue, its writers' comments, and the direction's hash.
    - `report.ts`, `prompt.ts`: the status comment and run comments, and the prompts.
  - `cloudflare.config.ts`: bindings, secrets, cron, containers.
- `apps/website`, a TanStack Start app deployed as the `oxc-factory` Worker:
  - `src/routes/`: the pages.
  - `src/agents.ts`: the agent registry.
  - `src/server/`: Cloudflare API calls and server functions.
  - `src/run-view.ts`: the serializable view models.
- `.github/workflows/relay.yml`: forwards the repository's issue and pull request events to `POST /webhook`, signed like an App webhook delivery, with an Access service token when one is set.
- `.github/ISSUE_TEMPLATE/direction.yml`: the issue form for a direction. It applies no labels: GitHub applies a form's labels for any author, so a `plan:` label there would let anyone opt an issue out of triage. A writer adds `plan: run`.
- `.agents/skills/{bump-deps,triage,review,plan}/SKILL.md`: the skills the agents follow on this repository. Changing them changes what the agents do here.

## Rules

### Security

- Credentials stay in Workflow steps. Never pass a token to the sandbox or to the agent's tools, and never return one from a step, because step results are persisted. There are two exceptions, each a read-only token scoped to the one repository, created by `createScopedToken()` in `src/github.ts` and revoked right after its one use:
  - The clone token. It is contents:read only, it is created and revoked inside the prepare step (`prepareSandbox()` in `src/steps.ts`), and it reaches git only through `GIT_CONFIG_*` env vars. Nothing else uses it: the prepare step reads the environment file with the App's own client, as other steps read the policy and the skill.
  - The queue's write-access token. It is metadata:read only, and `QueuedSandboxAgent` creates it in its Durable Object, outside any step, to check live whether a `/triage` or `/review` command's author, or the sender of a `plan: run` or `plan: approved` label, can push before the trigger takes or displaces the pending slot. It never reaches the sandbox, the tools, storage or a step result.

### Workflows

- Emit Workflow logs inside `step.do` callbacks. Code outside steps reruns on every replay, so logs there would be duplicated. `step.prompt` is not a `step.do`: log its result in the next step. A run's catch block logs its failure in a record-failure step.
- Every run starts with a fresh conversation (a reset-conversation step): earlier runs are on GitHub, not in the agent's memory.
- A trigger that is not trusted never displaces a pending one (`decide()`): an outsider's command must not replace a maintainer's queued run, and is dropped rather than queued, so it cannot keep out a reply that deserves a run. Permissions are checked live, never taken from the webhook payload, and the run checks them again. A failed check fails the delivery; it never counts as yes.
- Log through `log(event, fields)` in `src/log.ts`, so the website and `scripts/logs.ts` can show the event name and its fields.
- What an agent does on a repository belongs in that repository's skill, not in the factory code. Each agent's `prompt.ts` holds only rules that apply to every repository.

### bump-deps

- Under `.github/`, the factory commits only re-pinned `uses:` lines whose `# <tag>` resolves to the pinned SHA in the action's repository (`src/protected.ts`, enforced in the pull-request step). Do not loosen it: those workflows run with deploy secrets after auto-merge.
- bump-deps never commits under `.agents/` or `.vite-hooks/`, nor, at any depth, `.npmrc`, `.pnpmfile.*`, a patch file or a `package.yaml`, `package.yml` or `package.json5` project manifest (pnpm reads these in place of `package.json`, and a frozen install runs a new project's lifecycle scripts), nor a file the root manifests' `patchedDependencies` name: that floor is in `src/protected.ts` for every repository. On top of it, it never commits what the repository's `.agents/policy.json` forbids (`bumpDepsForbidden(policy)`): its forbidden lists, and, with `tests_and_build_configs_run_at_deploy`, every `vite.config.*`, `vitest.config.*`, `vitest.workspace.*`, `cloudflare.config.*`, `wrangler.*`, `postcss.config.*`, `.postcssrc`, `.postcssrc.*` or `tailwind.config.*` file and test file. This repository's policy forbids `apps/factory/src/` and sets that flag: its pull request can merge without review, every module bundled into the factory Worker runs beside the merge gate, and the deploy runs the tests in the same checkout before it builds, so a bump that needs any of these fails and waits for a human. `protected.test.ts` pins this repository's effective bar to the one that was hard-coded before the policy file; keep it passing. Do not narrow this back to a list of files. The forbidden-path checks also match a prefix's bare name and its parent directories, since a file or symbolic link written there replaces the whole directory, and, for a symbolic link only, a policy pattern's possible parents up to its first `**` (`touchesPattern`), since a link there can make a match where none was. A regular file cannot, so `package.json` never matches `*/src/`; a file that replaces a tracked directory also deletes its files, which match themselves.
- A repository's policy (`.agents/policy.json`, see `docs/agents/policy.md`) only adds to the floor; nothing in it can lift a floor rule, and the floor stays in code. It is read in the read-policy step through the GitHub API at `headSha`, never from the workspace or a pull request (`readPolicy()` in `src/steps.ts`). A missing file means the floor alone. An invalid one, anything there that is not a file, or an `.agents` that is not a directory (a symbolic link or submodule, which the contents API does not follow), is `policy-invalid`, never a missing file: it fails a bump-deps run without retries (`readPolicy()`), and a triage run skips the fix but still posts the investigation (`readPolicyFile()`, a `not-attempted` fix, with `policyInvalid` in its `run-end` log). A read error is retried, never treated as a missing file. Repository-specific paths belong in the policy and the skill, never in `prompt.ts` or `protected.ts`.
- In `package.json`, `pnpm-workspace.yaml` and `pnpm-lock.yaml`, bump-deps changes only registry versions (`checkManifestChange` in `src/manifests.ts`): no `link:`, `file:`, `workspace:`, git or URL specifier, no new or deleted manifest or lockfile importer, no change to `scripts`, workspace `packages`, `patchedDependencies` or any other setting, no entry that installs a different package than before (an `npm:` alias of another package added, dropped or retargeted, in a manifest or a lockfile importer, or a snapshot dependency aliased to a package the old lockfile never aliased it to), no new lockfile line or changed package resolution other than a registry integrity, no unknown top-level key in a changed lockfile, and a changed lockfile or pnpm-workspace.yaml only in the canonical form `readYaml` accepts, checked before parsing: no BOM, no line break but `\n` or `\r\n`, no tab or other control character, and no YAML directive, merge key, anchor, alias or tag. pnpm 12 parses with saphyr, which reads a lone `\r` and merge keys differently from the `yaml` package. bump-deps decodes these files with `decodeManifest`, which keeps a BOM in the two YAML files so the check can see it, and drops one from `package.json`, as `JSON.parse` would refuse it. The workflow compares each file with its content at `headSha`, read from GitHub. Both rules are enforced in verify and again in the pull-request step.
- Changes are listed against `headSha` (`changedFiles(headSha)`), never the sandbox's HEAD, and the pin check reads the old file from GitHub at `headSha` (`fileAt`), never from the sandbox, whose Git history the agent can rewrite. The commit's parent is `headSha` (`commitChanges` in `src/changes.ts`), so it never reverts newer commits on `main`.
- The factory moves its branch and updates or closes a pull request from it only when it is the App's own (`openOrUpdatePullRequest`, `choosePullRequest` in `src/changes.ts`). Someone else's open pull request from the branch ends the run as `human-pr` before the branch moves: taking it over would put the App's commit on their pull request and retitle it. The branch moves only by compare-and-swap (`moveBranch`, GraphQL `updateRefs` with `beforeOid`), from the tip read just before, so no push is ever overwritten. One pull request opened while the branch moved is found by a second check, and the move is undone the same way (`restoreBranch`, `restorePlan`), as is a move followed by an error: the branch goes back to the tip read before the move, or is deleted if the move created it, which closes a pull request whose head it is, but only while it still points at the App's commit, so a push made since is kept. The restore is best effort: a branch someone pushed to or deleted since, or a failed restore, leaves the App's commit on their pull request; the `restore` field of bump-deps' `run-end` log and triage's `fix-branch-has-other-pr` log records which (`left-moved`, `left-gone`, `failed: <error>`).

### triage

- Issue text is untrusted. The prompt wraps it in `<issue>` and says so, but the real protection is structural:
  - the agent holds no credentials;
  - the Workflow does every write;
  - the fix merges only through the review agent, under `mergeDecision()`.
    Keep it that way.
- A triage fix never touches `.github/`, `.agents/` or `.vite-hooks/` (`TRIAGE_FORBIDDEN_PREFIXES` in `src/protected.ts`), nor the repository policy's `triage_forbidden` paths (`triageForbidden(policy)`), checked in verify and again in pull-request. Workflows pushed to a branch run with the repository's secrets before review.
- A fix outside `auto_merge["triage-fix"]` still runs, verifies and opens its pull request, but the review agent never merges it (`policyRefusal()`). This repository allows only `README.md` and Markdown under `docs/`; changes to code, tests and build configs still require a person to merge.
- The fix starts from `headSha`: reset-workspace checks it out detached (`resetWorkspace(headSha)`), whatever the investigation checked out or bisected, and the fix is listed (`changedFiles(headSha)`) and committed (`commitChanges`) against it, never against the sandbox's HEAD.
- bump-deps checks `factory/bump-deps` the same way (`branchState`) before it moves the branch or closes its stale pull request, and ends as `human-pr` when someone else committed to it.
- The pull-request step force-updates `factory/triage-<n>`, so it first refuses when the branch holds a commit the App did not make (`branchState` in `src/changes.ts`), whether or not a pull request is open for it. A commit is the App's only when the App authored it and GitHub committed and signed it (`isAppCommit`); commits GitHub does not list, and a branch with no history in common with the default branch, count as someone else's. A two-parent merge GitHub committed and signed whose second parent is on the default branch (the "Update branch" button) does not, but only once four compares prove it holds nothing of its own (`contentFreeMerges`): no path changed on both sides, and every path taken from the side that changed it. The conflict editor makes the same kind of commit with whatever its resolution holds, so a merge that cannot be proven counts as someone else's. Commits a merged pull request from the branch took (its head when it merged) do not, because a squash merge leaves them off the default branch for good. The update is a compare-and-swap from the commit it checked (`moveBranch`), so a push in between fails the step instead of being dropped. It also refuses when someone else has a pull request open from the branch: taking it over would merge the App's fix under their authorship. It moves the branch and opens the pull request through `openOrUpdatePullRequest`, like bump-deps, so one opened while the branch moves undoes the move (`restoreBranch`). close-stale-pr closes only the App's own pull request, at the tip it checked, under the same conditions, and only when the default branch already has the fix; an empty diff is a plain discard.
- Agent text reaches GitHub only through `src/markdown.ts`, for every agent: prose through `neutralize()` (or `agentMarkdown()`), pull request titles through `neutralizeTitle()` (or `neutralizeAfterKeyword()` for a title's subject), paths and code through `inlineCode()` or `fence()`, and links to files through `blobLink()`. So it cannot mention people, forge the factory's comment markers, close issues with a closing keyword (every `close`, `fix` or `resolve` form gets a zero-width space, whatever reference follows it, in code too; the exceptions are a keyword inside a URL or path, such as `fix.rs`, or ending one before `)`, `&name=` or a safe `>`, such as `src/fix)`, or at the end of text that the caller follows with its own text (`{ ownTextAfter: true }`), and, in comments and reviews only (`{ comment: true }`), one ending a URL or path at the end of the text or before an inline code span's closing backtick, one in a fenced code block when `neutralize()` is sure where every fence is, and every one in `inlineCode()`; only `neutralizeTitle()` keeps a title's leading conventional-commit `fix` type, when the word after it is plain letters, digits and hyphens, with at most an inner apostrophe and one trailing `,` `.` `;` or `:`), or break out of a code span or a link. The factory's own `Fixes #<issue>` line is the only closing keyword it writes.
- The factory decides the state label (`finalState`). Classification labels are applied only if the repository already has them, and never `triage:` ones.
- A feature request is assigned only to users that CODEOWNERS names, at the commit the agent read, for the files the agent lists, who pass `hasWriteAccess` live (find-owners). The agent names files, never people: never take an assignee from agent or issue text.
- Who may rerun triage is checked in `load-issue` against live data (`hasWriteAccess`), not from the webhook payload: webhooks report private organization members as contributors.
- A feature request is implemented only when `checkApprover()` confirms against live data that the issue still has `triage: implement`, that the issue's events show the last person to add it is the one the webhook named, and that they are a current assignee who passes `hasWriteAccess`. Their guidance is only what they wrote on the issue (`approverGuidance()`), wrapped in `<approval>`; it is the design, but it does not change the agent's rules. The labels step removes `triage: implement`, so adding it again retries; `staleStateLabels()` must keep it, as it keeps `triage: skip`. The implementation goes to `factory/feature-<n>`, which review's `eligibility()` never merges: a feature is larger than a fix and the factory deploys what merges, so its code owner merges it. Keep feature branches out of `mergeDecision()`.
- `step.reportComplete` comes after the cleanup step, so the issue's next queued run never meets this run's sandbox.
- The relay workflow runs with secrets on events anyone can cause, `pull_request_target` from forks included. It never checks out code and never puts event text into a command: the payload reaches curl as a file, and secrets stay off command lines. Its `if` may only skip events every `route()` (plan's, triage's and review's) always ignores; they decide. A new command or label an agent routes on needs a clause there too.

### review

- A merge to `main` deploys with secrets, so the factory, not the agent, decides what merges: `mergeDecision()` in `src/review/report.ts`. It merges only:
  - an approval with no blocking finding;
  - of a pull request whose author can push (checked live with `hasWriteAccess`) from a branch only they or the repository's writers can push to (`headControlledByAuthor`), or of a triage fix opened by the App from `factory/triage-<n>` with only its own commits;
  - whose changed paths are all known: they come from comparing the base commit with the reviewed head, and a list at the compare API's cap, or a comparison that fails, never merges;
  - that changes nothing under `TRIAGE_FORBIDDEN_PREFIXES`;
  - and, for a triage fix, no `isSensitivePath` file and no path the base commit's `.agents/policy.json` forbids a triage fix (`triage_forbidden`), and every path within its `auto_merge["triage-fix"]`, none a symbolic link (`policyRefusal()`: read in merge-decision with `readPolicyFile` at `prepared.baseSha`, and again in the merge step at the base branch's newest commit, with each path's mode read from the Git trees at the head and that base commit, since the file list has no modes; every path counts as a possible symbolic link when a tree is too large to list, which merges no triage fix); an invalid or unread policy merges no triage fix, and neither does a file list whose length differs from the pull request's `changed_files` (the compared files in merge-decision, `pulls.listFiles` in the merge step) or reaches `pulls.listFiles`' 3000-file cap (`LIST_FILES_LIMIT`).
    Do not loosen these, and keep outside contributors' pull requests out of them.
- Pull request text, code and changed files are untrusted. The prompt wraps the title and body in `<pull_request>`, but the protection is structural: the agent holds no credentials, the Workflow does every write, and the gates above hold whatever the verdict.
- The skill is read from the base commit through the GitHub API (`readSkillAt(github, repo, baseSha)`), never from the pull request or the sandbox, where the pull request's own code has run (`vp install`), so a pull request cannot instruct its own reviewer.
- The sandbox holds exactly the head that load-pr read: prepare fails as superseded if `refs/pull/N/head` moved. The merge is pinned to that commit (`pulls.merge` with `sha`), and every merge check, the merge step included, stops on a push, a close, a base branch change, a draft or `review: skip` (`stopReason()`). A base branch change starts no run, so it ends as not merged, with a comment, and `mergeDecision()` refuses one seen before the review is posted.
- The merge decision is its own step, before post-review, so a retried post-review posts, and the run acts on, the one decision recorded there.
- The merge waits for the required checks only: `unstable` (an optional check failing) merges, but only when the base branch requires status checks, read live in every merge check from its branch protection and rulesets (`loadCheckGate()`, where a 403 or 404 reads as none). Without them, `unstable` also means a check pending or failing, so the merge waits until every check run and commit status on the reviewed commit has passed. It waits out a failed check in case it is re-run, waits `NO_CHECKS_GRACE_CHECKS` merge checks that read the checks for a first one when it sees none, and refuses a commit whose checks it cannot read (a 403 or 404), whatever its state, naming the Checks and Commit statuses read access the App lacks. It reads the checks only for the states that can merge (`needsCheckGate()`), and a rate-limited 403, or any 429, is not retried: that merge check waits, keeping the last state and check it read, and is not read as none. The not-merged comment names what GitHub last reported, or the check it waited for (`mergeReadiness()`, `waitedReason()`).
- The merge waits after the cleanup step, so no sandbox is held while checks run.
- GitHub lets no one approve their own pull request, so on the App's own the review is a COMMENT (`reviewEvent`); the merge decision does not depend on the review event.

### plan

- A plan run starts only from `plan: run`, and an approval only from `plan: approved`, added to an open issue by someone who passes `hasWriteAccess` live. As for `triage: implement`, the webhook's sender is the trigger's labeler: the queue checks them live before the trigger takes or displaces the pending slot, and the run (`checkLabeler()`) requires the issue to still have the label, its events (`lastLabeled()`) to name the sender as its last adder, and the sender to pass `hasWriteAccess`. Events that name someone else, or no one, are refused, never credited to an earlier adder. A label the run cannot act on is removed, with a comment saying why. The factory removes `plan: run` when a plan run starts, so adding it again plans again, and sets `plan: ready` when it publishes a board.
- Issue and comment text are untrusted. Only comments by people who pass `hasWriteAccess` (at most `MAX_AUTHORS` checked) reach the prompt, wrapped as data like the issue and the previous board. The planner returns data; the Workflow does every write (the labels, the board commits, the comments).
- The planner never decides who builds or merges a task. `validatePlan()` sets `build: "person"` when a task's area may touch `TRIAGE_FORBIDDEN_PREFIXES` or the policy's `triage_forbidden` (`areaTouches()`, over-approximating), and `merge: "person"` always, until a merge rule for planned tasks exists. `checkBoard()` refuses an approval when today's policy gives a different answer.
- The board branch holds only board files, on a linear history of the App's own commits from a root (`boardHistoryProblem()`), so a push to it runs no workflow and no pull request can merge it. It moves only by `moveBranch()` from the tip read just before; any commit that is not the App's (a hand edit) refuses both a new plan and an approval. Plan boards are never merged into the default branch.
- An approval approves the branch's tip, and only when that tip was committed before `plan: approved` was added (`committedBefore()`, the same second counting as after), no plan run was in progress when it was added (`planningAt()`; a run the Workflows API reports ended, terminated included, no longer counts), the board still passes `checkBoard()` against the policy at the default branch's head, and the issue's title and body still hash to the board's `direction.sha256`. Otherwise the factory removes the label and says why. A new board removes `plan: approved`. The approver's login comes from the issue's events, never from agent text. M1 does nothing else on approval: nothing is built from a board yet.
- The skill and the policy are read through the API at the default branch's head, never from the sandbox. An invalid policy refuses the plan.
- Triage skips issues with any `plan:` label (`isPlanLabel()`).
- Answers (`docs/design/self-development-m2.md` §7a) are recorded only from people who pass `hasWriteAccess` live: a tick's webhook sender (checked by the queue and again by the run, which also checks live that the edited comment is the App's status comment), and each quote-reply's author as GitHub lists the comment now. GitHub lets Moderate users, who cannot push, edit (and tick in) the App's comment: their ticks are ignored, and the next status render from the board undoes them (not at once when the queue drops their trigger). Which box was ticked comes only from comparing the event's `changes.body.from` with the new body, by question id and letter; nothing else in a tick or a quote is trusted, and the tick counts only when the comment showed the board's tip. An answer's text reaches the planner only inside the previous board, as data; it, and every note, reaches GitHub through `neutralize()` on one line, so it cannot add a box. An approval refuses a board with `replan: true`, and `checkBoard()` requires one well-formed answer per question. It also refuses unless every answer given before the label is on the board (`pendingAnswers()`): the live status comment shows the tip and ticks exactly the boxes the board's render ticks, whoever ticked them, and no writer's quote-reply after `answers_read_through` would change an answer. Each run checks quote-reply authors once each (`quoteReplies()`): only those who can push count toward `MAX_QUOTE_WRITERS`, so people who cannot push cannot use it up and block approval; `MAX_QUOTE_CHECKS` bounds the checks in all. `answers_read_through` stops before the first quote-reply whose author a cap left unchecked, and an approval refuses while one is. An approval of a status comment that shows no revision (a failed run's) says to add `plan: run`.
- Agent text reaches GitHub only through `src/markdown.ts`: table cells through `neutralize()` with pipes escaped, prose through `neutralize({ comment: true })`, patterns through `inlineCode()`, and validation errors in a `fence()`.

### Sandbox

- The sandbox uses the Cloudflare-managed `cloudflare/debian-trixie` image, and `prepare()` installs git, Vite+, and libatomic1 (which Vite+'s Node.js 26 needs) into it. The bootstrap ends with `vp node --version`, so a sandbox whose Node.js cannot start fails in prepare.
- Do not add a Dockerfile. Building one needs Docker, and `vp run ready` must keep working inside the agent's own sandbox, which has none.
- Every `prepare()` starts a fresh sandbox. A sandbox still running from an earlier run or attempt is destroyed, never reused: processes left in it could read the next clone's token.
- `prepare()` saves a Container snapshot only of a sandbox it started from the image, right after the bootstrap and before cloning, so the snapshot holds tools only and nothing else ever ran in it (`shouldSaveSnapshot()`). A snapshot over a week old is not restored; that run starts from the image and saves a new one. Its key hashes the image and `BOOTSTRAP_SCRIPT`. It is stored in `SnapshotRegistry` under the agent's `snapshotName`, so every Durable Object of that class (every issue, for triage) restores the same one.
  - Bump `SNAPSHOT_VERSION` to retire a snapshot for any other reason.
- A repository's environment (`.agents/environment.json`, see `docs/agents/environments.md`) is read in the prepare step through the GitHub API from the default branch's head, never from the workspace or a pull request.
  - `prepare()` builds its snapshot only in a sandbox it just started: bootstrap, fetch of that commit, the setup, then the snapshot, before any pull request, agent turn or fix runs. It destroys that sandbox and restores the snapshot, so nothing the setup left running survives into the run. The whole build runs within `ENVIRONMENT_BUILD_MS`, well under the prepare step's timeout, so a slow build still falls back in the same step.
  - The tools are bootstrapped and snapshotted without the repository's `env`; `env` applies from the setup on, and only when the environment is used.
  - Trust model: the setup comes from the default branch and runs as root, so it, or a dependency it installs, can change anything in the repository's snapshot, including git, libcurl and the CA store, `/etc/ld.so.preload`, `/etc/hosts` and PATH. Later runs restore that snapshot and fetch into it with the clone token: contents:read for that repository only, revoked when prepare ends. A compromised setup can therefore at most read that same repository during prepare. This is accepted, as for a Claude Code cloud environment's setup script. Do not widen the token's scope or lifetime, and do not let anything but the default branch define the setup.
  - The clone token reaches only `git` through `GIT_CONFIG_*`, never the setup. Token-carrying git runs as `/usr/bin/git` with `PATH=/usr/bin:/bin`, without hooks, global or system git config, or the repository's `env` (`TOKEN_GIT`, `TOKEN_GIT_ENV`), so files the setup writes outside the system (under `$VP_HOME/bin`, in `$HOME`) do not run with it. The build removes the local git config and hooks the setup added before snapshotting (`#cleanGitDir()`, with the same git and PATH).
  - `env` is non-secret, and `parseEnvironment()` refuses factory-set, `GIT_*`, `LD_*` and credential-like names. Do not loosen it.
  - The key hashes the tools snapshot's key, the repository, the setup, `env` and the cache key files' blob SHAs. The snapshot keeps the week's age limit, counted from its tools (`toolsCreatedAt`).
  - Any failure falls back to the tools snapshot and a fresh clone, logged, reading the file included. Every failed build is recorded by key: it is retried after an hour, then after a day once it failed twice (`buildRetryMs()`).
- Only `prepare()` starts the sandbox. Later steps must fail if it is gone, never start an empty one.
- `prepare()` is exclusive per Durable Object. A prepare step that times out leaves its RPC running while the retry runs, so each call claims a new generation in Durable Object storage before anything else. Every sandbox start, command, snapshot and destroy that `prepare()` makes checks it first and fails if a newer call claimed one, so a stale attempt never touches a newer attempt's container or the snapshot registry. Pass `attempt` to every sandbox operation in the prepare path. The cleanup step (`destroySandbox()`) claims a generation too, so a timed-out attempt cannot start a sandbox after cleanup.
  - A sandbox start waits for every container destroy in flight (`DestroyTracker`), bounded by `DESTROY_TIMEOUT_MS`; a destroy that does not settle in time fails the start.
  - `PREPARE_STEP`'s timeout stays under the clone token's one-hour lifetime, since an attempt past it cannot fetch. It is a realistic bound for a first environment build, not the sum of the prepare path's command limits.

### Website

- `src/routeTree.gen.ts` is generated by the build. Commit it; never edit it.
- Pages under `/agents/$agent` are generic over `src/agents.ts`, so a new agent needs only an entry there.
- Server functions must return plainly serializable types. Pass free-form values as JSON strings; see `src/run-view.ts`.
- Render times in UTC, so server and client markup match during hydration.

### Repository

- README.md's Configuration section lists every Actions secret and variable, Worker secret and binding, and what each becomes. When you add, rename or repurpose one, update that section, the binding's comment in `cloudflare.config.ts`, and the workflows that pass it, in the same change.
- Each value has one name, the same as an Actions secret and as a Worker secret, with a prefix for its owner: `AI_GATEWAY_*` (the AI Gateway), `CLOUDFLARE_*` (the account the Workers run in), `CF_ACCESS_*` (Cloudflare Access), `FACTORY_*` (the factory). Name a new value the same way, and never rename it on the way from Actions to the Worker. The one exception is the GitHub App's shared organization secrets, `CAPTAIN_ID` and `CAPTAIN_KEY`, which `deploy.yml` uploads as `FACTORY_APP_ID` and `FACTORY_APP_PRIVATE_KEY`.
- Pin GitHub Actions to full commit SHAs with a `# vX.Y.Z` comment. The organization rejects tag pins.
- Shared dependency versions live in the `catalog:` of `pnpm-workspace.yaml`. Packages refer to them as `"catalog:"`.
- Keep `README.md` for humans: what the factory is, its rules in brief, how to run, deploy and configure it. How each agent works, step by step, and the repository files that configure them go in `docs/agents/`. Update the agent's page there when you change what it does.
- Keep `README.md` about the project. Do not document one organization's custom setup there.

<!--VITE PLUS START-->

# Using Vite+, the Unified Toolchain for the Web

This project is using Vite+, a unified toolchain built on top of Vite, Rolldown, Vitest, tsdown, Oxlint, Oxfmt, and Vite Task. Vite+ wraps runtime management, package management, and frontend tooling in a single global CLI called `vp`. Vite+ is distinct from Vite, and it invokes Vite through `vp dev` and `vp build`. Run `vp help` to print a list of commands and `vp <command> --help` for information about a specific command.

Docs are local at `node_modules/vite-plus/docs` or online at https://viteplus.dev/guide/.

## Built-in Commands vs Scripts

`vp <name>` runs a built-in command. `vp run <name>` runs a `package.json` script or a `vite.config.ts` task. Scripts cannot overwrite built-ins, so `vp dev` and `vp run dev` may do different things. Check `package.json` and `vite.config.ts` first, and run `vp run <name>` when the project defines a script or task with that name.

## Running Scripts

Run TypeScript and JavaScript files with `vpx <file>`, for example `vpx ./scripts/seed.ts --dry-run`. It handles enums, decorators, JSX, and tsconfig `paths`, so do not add `tsx` or `ts-node` to run scripts. `vpx --watch <file>` reruns the file when a file it uses changes, in place of `tsx watch`. `vp node <file>` runs plain Node.js.

## Tool Versions

Run `vp toolchain` to show versions and relationships in the active Vite+
release. Add a tool name to select part of the graph. For example, run
`vp toolchain vite`. Use `--global` to ignore the local `vite-plus` package. Use
`vp why <package>` to show the package-manager dependency graph.

## Review Checklist

- [ ] Run `vp install` after pulling remote changes and before getting started.
- [ ] Run `vp check` and `vp test` to format, lint, type check and test changes.
- [ ] Check if there are `vite.config.ts` tasks or `package.json` scripts necessary for validation, run via `vp run <script>`.
- [ ] If setup, runtime, or package-manager behavior looks wrong, run `vp env doctor` and include its output when asking for help.

<!--VITE PLUS END-->
