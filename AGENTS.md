# Working on oxc-factory

oxc-factory is an autonomous software factory: Cloudflare Workers that run maintenance agents on GitHub repositories. `README.md` says what it does. This file is about working on the code.

To add a skill or an agent, see [docs/adding-agents.md](docs/adding-agents.md).

## Commands

- Run `vp run ready` before you finish. It generates the Worker types, runs `vp check` (format, lint, types), runs every app's `test` script, and builds every app. CI runs it as the required `ci` check. `apps/factory`'s `test` script runs both test groups below.
- Unit tests sit next to the code as `*.test.ts`, import from `vite-plus/test`, and cover pure modules only. They run in Node: `apps/factory/vite.config.ts` leaves the Workers plugin out in test mode. A test of anything that meets the Workers runtime (a Workflow's steps and their wiring, a Durable Object, a binding, the Worker entry) belongs in the Workers-runtime group ([docs/workers-tests.md](docs/workers-tests.md)).
- The Workers-runtime tests run the production Worker in workerd, with GitHub, the model and the sandbox faked: `apps/factory/src/workers-test/`, on `apps/factory/vitest.workers.config.ts`.
  - Run both groups with `vp run factory#test`.
  - Run only this group with `cd apps/factory && vp test --config vitest.workers.config.ts --no-fsModuleCache`. The flag is required: with workerd's filesystem module cache on, the group fails on a machine the factory sandbox's size (7 of its 10 files error with `Worker exited unexpectedly during started state`).
  - It takes a couple of minutes.
- Run `cf` as `vpx cf <command>`. It is a local dev dependency.
- `.github/workflows/deploy.yml` deploys on push to `main`, uploading the code and the Worker secrets together. Its `ready` job runs `vp run ready` with no secrets. The `deploy` job holds the secrets, runs only after `ready`, from its own checkout with no dependency cache, and builds without running a test.
- To test an agent end to end after a deploy, follow the README's "Running and inspecting":
  - Start a run. bump-deps: `vpx cf workflows instances create bump-deps --body ...`. triage: `POST /triage`, or a `/triage` comment on an issue. review: a `/review` comment on a pull request. plan: add `plan: run` to an issue, then `plan: approved` to approve its board (this starts build runs for its tasks). rebase: add `merge: run` to a pull request into the default branch.
  - Watch it: `vpx cf workflows instances get <id> --workflow-name <bump-deps|triage|review|plan|build|rebase>`.
  - Read its log: `vpx apps/factory/scripts/logs.ts <id>`.

## Code map

Where code lives. Each agent's run, step by step: `docs/agents/<agent>.md`. What the code must enforce: [Rules](#rules).

### `apps/factory`: the `factory` Worker

Shared, in `src/`:

- `index.ts`: the Worker entry (cron, `POST /run`, `POST /triage`, `POST /webhook`). The webhook routes to the rebase queue (`merge: run`, `/merge`; `route()` in `rebase/webhook.ts`), plan (`plan:` labels, status comment ticks, quote-replies, a build pull request closing: `routeBuildClosed()`), triage (other issue events) or review (other pull request events, a writer's `/fix` included).
- `agents.ts`: each agent's Durable Object, per repository, issue or pull request.
- `sandbox-agent.ts`: `SandboxAgent`, the Think agent base class whose Durable Object owns a sandbox Container. The protected `container` accessor is the only read of `this.ctx.container`; the Workers-runtime tests override it to fake the sandbox. Also the bootstrap, snapshots, the model tools (`run_command`, `write_file`, `fetch_url`), and `contextOverflow = { reactive: true }` with `classifyChatError()` (Think compacts and re-runs a turn that overflowed, through `configureSession()`, within its own retry budget; a conversation it cannot shorten ends the turn as before).
- `model.ts`: `AgentModels` (a primary and a fallback): `BUILD_MODELS`, `DEFAULT_MODELS`, `fallbackFirst()`, `resolveModels()`, `chooseModels()` (logs `models-chosen`, `models-invalid`), and `modelCallMiddleware()` (logs `model-served`). See [docs/agents/models.md](docs/agents/models.md).
- `tool-choice.ts`: `requiredToolCallMiddleware()`, every agent's outermost model middleware. A call that must call a tool but ends with text alone is asked again with `TOOL_CALL_NUDGE`, up to `MAX_TOOL_CALL_NUDGES` times (`FINAL_FINISHES`; logged as `tool-call-nudge`).
- `tools.ts`: pure sandbox and tool helpers (paths, fetch allowlist, truncation, `git diff --raw`).
- `turn-metrics.ts`: per-turn metrics, logged as `turn-end` (and in `turn-error`).
- `turn-error.ts`: `classifyTurnError()` (a 413 is `context-overflow`; `isTransient()`), recorded by `SandboxAgent.onChatError()` (`turnFailure()`); `parseTurnFailure()`.
- `compaction.ts`: the compaction function registered with Think (`ThinkSession.onCompaction()`), called through `modelFor()`. Rules: [Workflows](#workflows).
- `actions-expression.ts`: evaluates the relay's `if` expressions for `relay.test.ts`.
- `steps.ts`: shared step retry settings; `prepareSandbox()` (the prepare step: clone token, `.agents/environment.json`, `.agents/models.json`); `readChanges()` (fails a step without retries on a change the factory does not commit, such as a submodule); `readSkillAt()` (a skill through the API, for agents that must not read it from their sandbox: review, plan).
- `run-queue.ts`: `QueuedSandboxAgent`, the triage, review and plan agents' base: one active run, at most one pending, kept and retried when its start fails. `run-queue-decision.ts`: `decide()`.
- `snapshots.ts`: `SnapshotRegistry`. `environment.ts`: `.agents/environment.json`'s schema and snapshot key. `sandbox-start.ts`: what `prepare()` starts from and when it snapshots. `sandbox-generation.ts`: `prepare()` generations and `DestroyTracker`.
- `github.ts`: the GitHub App client and helpers (`createScopedToken()`, `hasWriteAccess`).
- `branches.ts`: the factory's push branches (`buildBranch()`; `factory/feature-<n>` only to refuse old pull requests).
- `fix-command.ts`: a writer's `/fix <text>`: `FIX_COMMAND`, `fixRequestText()` (the first word, case-insensitive, and the text after it), the live read by id (`fixCommandRequest()`, `fixCommandProblem()`: the comment, its author and their write access, never the payload), `fixRefusalReason()`, `fixRefusalBody()` (fixed phrases).
- `codeowners.ts`: CODEOWNERS parsing and matching.
- `webhook.ts`: signature checks, delivery ids, labels, bots.
- `markdown.ts`: the only path for agent text to GitHub ([Agent text](#agent-text)): `neutralize()`, `agentMarkdown()`, `neutralizeTitle()`, `neutralizeAfterKeyword()`, `inlineCode()`, `fence()`, `verbatimFence()`, `blobLink()`, `absolutize()`.
- `changes.ts`: sandbox changes to a commit on `headSha` (Git Data API, modes and symbolic links kept), a branch and a pull request: `commitChanges`, `moveBranch`, `branchState`, `openOrUpdatePullRequest`, `restoreBranch`.
- `protected.ts`: the floor, `bumpDepsForbidden()`, `triageForbidden()`, `plannedForbidden()`, and `autoMergeAllows()`/`autoMergeExcept()` (the allow list for the factory's own pull requests, and the deny list that narrows it).
- `policy.ts`: `.agents/policy.json`'s schema and patterns (`touchesPattern`) ([docs/agents/policy.md](docs/agents/policy.md)): `auto_merge` lists what each kind of the factory's own pull request may change, and `auto_merge_except["planned-task"]` what a person merges whatever that list says. `auto_merge["triage-fix"]` still parses; nothing reads it.
- `manifests.ts`: `checkManifestChange` (bump-deps) and `checkBuildManifestChange()` (builds).
- `log.ts`: `log(event, fields)`.

`src/eval/`, the eval ([docs/agents/eval.md](docs/agents/eval.md)), not wired into the Worker: `cases/` (one JSON file per case), `case.ts` (`loadCases()`, `knownText()`), `score.ts` (`scoreCase()`), `report.ts`, `harness.ts` (one agent turn as its step runs it), `change.ts` (`caseBugBoard()`), `run.ts` (`runPlanCase()`, `runChangeCase()`), `gateway.ts` (`createAI` with `AI_GATEWAY_ACCOUNT_ID`, `AI_GATEWAY_API_TOKEN`), `tools.ts`, `workspace.ts`.

`scripts/` (Node, `scripts/tsconfig.json`): `logs.ts` (a run's log), `eval.ts` (the eval CLI), `local.ts` (its clone and tools, `runReady()`).

#### `src/bump-deps/` ([docs](docs/agents/bump-deps.md), [rules](#bump-deps))

- `workflow.ts`: `BumpDepsWorkflow`. Steps: reset-conversation → prepare → read-policy → read-skill → upgrade → verify → pull-request → auto-merge (only when `auto_merge["bump-deps"]` lists every path), or close-stale-pr → cleanup.
- `agent.ts`: `BumpAgent`, per repository. `prompt.ts`: system prompt, `SKILL_PATH`. `report.ts`: report schema, PR body.

#### `src/triage/` ([docs](docs/agents/triage.md), [rules](#triage))

- `workflow.ts`: `TriageWorkflow`. Steps: load-issue → reset-conversation → prepare → read-skill → investigate → record-investigation → check-plan-label → (find-owners → assign) → (decide-hand-off) → comment → labels → (check-plan-label-before-hand-off → hand-off; comment-not-handed-off or comment-hand-off-failed) → record-end → cleanup; or mark-failed → cleanup.
- `webhook.ts`: `route()`. `agent.ts`: `TriageAgent`, per issue. `issue.ts`: load, state label. `labels.ts`, `report.ts` (`bugHandOff()`), `context.ts`, `prompt.ts`.

#### `src/review/` ([docs](docs/agents/review.md), [rules](#review))

- `workflow.ts`: `ReviewWorkflow`. Steps: load-pr → reset-conversation → prepare → read-skill → read-previous-verdict → read-task → review → record-review → compare → merge-decision → post-review → (record-verdict) → (answer-previous) → cleanup → (hand-back-review) → merge-check-N / merge-wait-N → merge, or enqueue → queue-check-N / queue-wait-N → queue-timeout or leave-queue; or report-not-merged → (hand-back-merge) → finish.
- `webhook.ts`: `route()`, `handOverId()`. `agent.ts`: `ReviewAgent`, per pull request; `recordVerdict()`, `verdict()`.
- `pr.ts`: `Eligibility`, `eligibility()`, `personInstructsMerge()`, `loadCheckGate()`, `loadMergeQueue()`. `merge.ts`: `stopReason()`, `mergeReadiness()`.
- `planned.ts`: `readReviewTask()`, `reviewTaskOf()` (the task the prompt shows in `<task>`; it decides nothing), `readPlannedTask()`, `scheduleVerdict()`, `fixFindings()`, `judgedFindings()`, `reReviewed()` (a previous finding left `still-open` becomes a finding again), `RecordedVerdict` (`previous`, `RecordedFinding.comment`).
- `answer.ts`: the answer-previous step's pure half: `answerMarker()`, `threadOf()`, `threadsOf()`, `answered()`, `renderAnswer()` (`Resolved in <head>: <reason>` / `Still open: <reason>`).
- `report.ts`: output schema, `mergeDecision()`, `policyRefusal()`, `plannedTaskRefusal()`, rendering (one `Verified:` line). `prompt.ts`: prompts.

#### `src/rebase/`: the merge queue ([docs](docs/agents/rebase.md))

A writer's `merge: run` or `/merge` queues a pull request per repository; one entry runs at a time, and review merges the rebased head.

- `webhook.ts`: `route()`, `MERGE_LABEL`, `MERGE_COMMAND`, `REBASE_SKIP_LABEL`, `isMergeCommand()`, `rebaseRunId()`, `handOverId()`.
- `command.ts`: `mergeCommandProblem()`, `commandProblem()`; review's merge checks stop a merge the comment no longer stands for (`MergeOrder.command`).
- `queue-decision.ts`: `admit()` (`MAX_QUEUE_ENTRIES`), `entryEnded()`, `queueEntry()`, `entryTrigger()`.
- `queue.ts`: `RebaseQueueAgent`, one per repository, no sandbox: `add()`, `entryDone()` (idempotent: a report naming another run changes nothing), `withReview()`, settles silent entries on deliveries and on an alarm (`TICK_MS`).
- `agent.ts`: `RebaseAgent`, per pull request; `authority()` is `event`.
- `workflow.ts`: `RebaseWorkflow`. Steps: load-pr → reset-conversation → prepare → read-skill → rebase → verify → push → comment → cleanup → request-review → finish; nothing to rebase goes load-pr → request-review; a pull request that no longer qualifies: remove-label → comment → queue-end after cleanup. push recreates the commits in one step, so file contents never land in saved step output.
- `marker.ts`: the `Factory-Rebase` trailer: `rebaseTrailer()`, `withRebaseTrailer()`, `parseRebaseTrailer()`, `isFactoryRebase()`.
- `commits.ts`: `commitPlan()` (a linear history, one parent each, no change the factory does not commit), `recreateCommits()` (keeps each author, author date and message).
- `diff.ts`: `subsetViolation()`, `resolutionChanged()`, `forbiddenResolution()`.
- `report.ts`, `prompt.ts`.

#### `src/build/` ([docs](docs/agents/build.md), [rules](#build); [M2 spec](docs/design/self-development-m2.md) §2)

Bound as `BUILD_AGENT` and `BUILD_WORKFLOW`, with its own container `factory-build-sandbox`. Without `BUILD_AGENT` (`hasBuildAgent()`), `createBuilder()` returns null and nothing is built.

- `workflow.ts`: `BuildWorkflow`. Steps: load-task → reset-conversation → prepare-start → prepare → read-policy → read-skill → step-budget → implement → (implement-turn-N → implement-budget-N → implement-continue-N) → verify → (gate-step-budget → fix-gate → fix-gate-turn → verify-again) → (self-review-plan → read-review-skill → self-review-kept → self-review-conversation → self-review-step-budget → self-review → self-review-verify → self-review-outcome) → pull-request, or draft → request-review → record → cleanup → hand-back.
  - A best-effort `progress-<stage>` step precedes each stage after load-task; `progress-end` follows record.
  - Each turn step has `-invalid`, `-sandbox`, `-ended`, and `-transient` / `-backoff` / `-resume-N` helpers (`#turn()`). A throw records a failure (failure-cause first for a prompt step).
  - A fix round adds reset-workspace and check-merge-base (a conflict's round).
  - The self-review steps run only for a task that is not a draft: self-review-plan gives the turn its own time (`selfReviewPlan()`), read-review-skill reads `.agents/skills/review/SKILL.md` at `headSha` through the API, self-review-kept reads the verified change before the turn so a fix that fails verification is never committed, and the rest are the turn itself (`#turn()`), its verify and `selfReviewOutcome()`. A draft, a phase whose limit leaves no room, and a review skill the API cannot read skip them, logged.
  - prepare-start marks when sandbox time starts, so a failed prepare counts against the budget. read-skill reads `.agents/skills/build/SKILL.md` at `headSha` through the API; a missing or invalid skill fails without a retry. pull-request opens `factory/build-<n>-<task id>`; draft is `#draft()`; hand-back runs even when cleanup fails.
- `agent.ts`: `BuildAgent`, per task (`owner/repo#N/tNN`); `outcome()`, `recordResult()`, `beforeStep()`, `turnSteps()`, `beforeTurn()` (sets Think's `maxSteps` from the budget).
- `budget.ts`: `implementStepBudget()`, `GATE_STEP_BUDGET`, `SELF_REVIEW_STEP_BUDGET`, `SELF_REVIEW_TURN_MS`, `MIN_SELF_REVIEW_MS`, `selfReviewPlan()`, `setStepBudget()`, `ranOutOfSteps()`, `afterImplementTurn()`, `continueOnFallback()`, `MAX_CONTINUATIONS`, `BUILD_STEP_MS`, `FIX_STEP_MS`.
- `area.ts`: `areaViolations()`, `implementForbidden()`.
- `trigger.ts`: `BuildTrigger`; `buildRunId()`, `currentRunId()` name a run by issue, task, board revision, attempt and fix round, so a repeated dispatch starts nothing new and a re-plan's runs never reuse the replaced board's; `namesRun()`; `LegacyBuildTrigger` (stored before runs were named by revision: keeps its old id, names no run); `fixPullProblem()`, `fixTipProblem()`, `incompleteFileList()`.
- `outcome.ts`: `BuildResult`, `runOutcome()`, `legacyOutcome()`.
- `draft.ts`: `renderDraft()` (`MAX_DRAFT_CHARS`), `draftMarker()`, `draftComments()`, `isTextContent()`.
- `progress.ts`: the issue's builds comment: `applyProgress()`, `updateProgress()`, `readProgress()`, `renderBuilds()` (`buildsTaskMarker()`, `MAX_PROGRESS_CHARS`), `buildsComment()`, `buildsVersion()`, `failurePhrase()`, `progressComments()`, `websiteUrl()`.
- `builder.ts`: `createBuilder()`; its `review()` reads the recorded verdict (`pending` until one is posted on that head).
- `self-review.ts`: `selfReviewOutcome()` (`SelfReviewOutcome`): what the pull request commits and shows after the self-review turn, and whether it keeps the change the factory verified before it.
- `report.ts` (output schema, `renderBuildPrBody()`, `closingLine()`, `withClosingLine()`), `prompt.ts`.

#### `src/plan/` ([docs](docs/agents/plan.md), [rules](#plan); [M1 spec](docs/design/self-development-m1.md), [M2 spec](docs/design/self-development-m2.md) §3, §7a)

- `workflow.ts`: `PlanWorkflow`. Its runs:
  - plan run: load-direction → remove-run-label → plan-started → planning-label-on → reset-conversation → prepare → read-policy → read-root → read-skill → questions → validate-questions → (fix-questions → validate-fixed-questions) → plan → count-files → validate-plan → (fix-plan → count-fixed-files → validate-fixed-plan) → publish-board → status → labels → comment → minimize-asks → plan-ended → cleanup (planning-label-on adds `plan: planning`; planning-label-off removes it after plan-ended, however the run ends);
  - approval: load-approval → check-board → record → status → labels → minimize-asks;
  - answer run: load-answers → (answer-notes) → status → record-end; or plan-started → planning-label-on → record-answers → status-answers → the plan run from reset-conversation; or, on a questions revision, record-answers → status-answers → (start-tasks → (tasks-not-started)) → record-end;
  - tasks run: load-tasks → plan-started → planning-label-on → the plan run from reset-conversation → plan-ended → cleanup;
  - implement run: load-implement → remove-implement-label → publish-board → (remove-approved-label) → record → status → comment → record-end;
  - refused label: find-status → comment → remove-label → record-end;
  - advance: advance (reads the board, status and facts, `nextActions()`, and `writeStatus()` in one step, so a retry reads the tip it writes on) → (advance-dispatch) → (advance-fix-refusals) → advance-labels → advance-closing (best effort, `advance-closing-failed`) → advance-status → (advance-notices, minimize-asks) → (advance-close, on the move into done) → advance-end; or advance-problem; or advance-skipped (`#builder()` is null);
  - every run then: reconcile; a failed plan, answer or tasks run: mark-failed.
- `webhook.ts`: `PLAN_LABELS`, `IMPLEMENT_LABEL`, `isPlanLabel()`, `isImplementLabel()`, `route()`, `routeAnswer()` (a tick of only close-out boxes, `doneTicks()`, or of a close-out box on a comment that shows a build status, whatever else it ticked, is a `close-out` advance), `routeBuildClosed()` (`parseBuildBranch()`), `shownStatus()`, `planAuthority()`.
- `advance.ts`: `BoardFacts`, `stopFact()`, `resumeFact()`, `closedOutFact()`, `pullFacts()`, `buildPull()`, `replanBlockers()`, `replanCheck()`, `previousBoard()`, `carriedStatus()`, `mayRemoveStop()`, the `Builder` interface.
- `answers.ts`: status comment boxes, `tickChanges()`, `quoteAnswers()`, `quoteFeedback()`, `resolveAnswers()`, `carryAnswers()`, `carryQuestionKinds()`, `answeredInSameWords()`, `allAnswered()`, `previousAnswers()`, `pendingAnswers()`, `answerEffect()`.
- `agent.ts`: `PlanAgent`, per direction issue; `planningAt()`.
- `fit.ts`: `checkPlan()`, `checkQuestions()`, `statusSizeErrors()`, `worstStatusBytes()`, `worstLinks()`.
- `implement.ts`: `implementBoard()`, `changedAfterLabel()`, `editedSinceLabel()`.
- `planning.ts`: `inProgressAt()`, `runEnded()`, `committedBefore()`.
- `track-steps.ts`: `trackSteps()`, `rejectedStep()`.
- `board.ts`: `planOutputSchema`, `questionsOutputSchema`, `validatePlan()`, `validateQuestions()`, `plannedFor()`, `questionsRoundOf()`, `carriedQuestionsRound()`, `checkBoard()`, `parseApproval()`, `checkApprovedBoard()`.
- `branch.ts`: the board branch `factory/plan-<n>`: `boardHistoryProblem()`, `writeRevision()`, `readApprovedBoard()`, `approvedTreeProblem()`, `writeStatus()`, `statusText()`.
- `count.ts`: `treePaths()`, `countAreaFiles()` (`withinPattern()`), `areaCounts()`, `resolveChangePaths()`, `changesOutsideArea()`.
- `status.ts`: `parseStatus()`, `initialStatus()`, `carryStatus()`, `replanRefusal()`. `schedule.ts`: `nextActions()`, `closingPull()` (the pull request that should close the issue: the only task not merged, while it has one) and the caps (`MAX_RUNNING_TASKS`, `MAX_RETRIES`, `MAX_FIX_ROUNDS`, `BOARD_BUDGET_MS`).
- `asks.ts`: comments that ask a writer to act: `askKind()`, `openAsks()`, `minimizeSupersededAsks()` (GraphQL `minimizeComment`, at most `MAX_MINIMIZED` per run, best effort).
- `direction.ts`: `lastLabeled()`, `labelProblem()`, `checkLabeler()`, the direction's hash.
- `report.ts` (status and run comments, the closing comment `renderClosing()` with `closingMarker()`, `failureSummary()`, `failureDetail()`), `prompt.ts`.

#### Tests and config

- `vitest.workers.config.ts`: the Workers-runtime group (`cloudflareTest()` over `src/workers-test/cloudflare.config.ts`, `src/workers-test/**/*.test.ts`). `vite.config.ts` runs every other `*.test.ts` in Node.
- `src/workers-test/`: `cloudflare.config.ts` (the production Worker's names and bindings, the six container agents without containers, fake secrets); `worker.ts` (`src/index.ts` with each agent overriding only the container accessor); `fakes/` (GitHub, the model, the container, the MSW network, the run driver); `workflows/`, `queues/`, `webhook/` (the runs).
- `cloudflare.config.ts`: bindings, secrets, cron, containers. The `build` Workflow runs at most 6 at once, which caps `factory-build-sandbox` (a Durable Object container takes no `maxInstances`); the scheduler runs at most `MAX_RUNNING_TASKS` per board. The `rebase` Workflow runs at most 2, bounding `factory-rebase-sandbox`.

### `apps/website`: the `oxc-factory` Worker (TanStack Start)

- `src/routes/`: the pages; `api/`: the read-only API (`src/server/api.ts`) that agent sessions call with an Access service token (`?format=text` for text).
- `src/agents.ts`: the agent registry.
- `src/server/`: Cloudflare API reads (`run-data.ts`, shared by `runs.ts` and the API) and server functions; `plans.ts` reads a board without credentials.
- `src/run-view.ts` (view models), `src/run-log.ts`, `src/run-text.ts` (prints a run like `scripts/logs.ts`): pure, unit-tested.
- `src/plan-board.ts`: the board page (`/plans/$issue`): `PLAN_REPO`, `findRef()`, `boardView()`.

### Repository files

- `.github/workflows/relay.yml`: forwards issue, comment and pull request events to `POST /webhook`, signed like an App delivery ([Relay](#relay)).
- `.github/workflows/relay-watch.yml`: hourly; keeps one alert issue (opened by `github-actions[bot]`, which every `route()` ignores) on relay runs that ended in `startup_failure` in the last day or since the newest alert closed. It edits the body's per-event counts quietly, and opens the issue, or comments and fails its own run, only when a new event starts failing. No secrets, no checkout, no `uses:`; only run events, times and URLs reach its commands and the issue, never a run's title or branch.
- `.github/ISSUE_TEMPLATE/direction.yml`: the direction issue form. It applies no labels: GitHub applies a form's labels for any author, so a `plan:` or `implement:` label there would let anyone opt an issue out of triage.
- `.agents/skills/{bump-deps,triage,review,plan,build,rebase}/SKILL.md`: the skills the agents follow here. Changing one changes what that agent does.

## Rules

### Security

- Credentials stay in Workflow steps. Never pass a token to the sandbox or the agent's tools, and never return one from a step: step results are saved. Two exceptions, each a read-only token for the one repository, created by `createScopedToken()` in `src/github.ts` and revoked right after its one use:
  - **The clone token**: contents:read only, created and revoked inside the prepare step (`prepareSandbox()` in `src/steps.ts`). It reaches git only through `GIT_CONFIG_*` env vars. Nothing else uses it: the prepare step reads the environment file with the App's own client, as other steps read the policy and the skill.
  - **The queue's write-access token**: metadata:read only. `QueuedSandboxAgent` creates it in its Durable Object, outside any step, to check live, before the trigger takes or replaces the pending slot, whether someone can push: a `/triage`, `/review` or `/fix` command's author, or the sender of a `plan: run` or `plan: approved` label or an answer. `RebaseQueueAgent` creates one to check the merge label's adder or the `/merge` comment's author before it keeps an entry. It never reaches the sandbox, the tools, storage or a step result.

### Workflows

- Emit Workflow logs inside `step.do` callbacks. Code outside steps runs again on every replay, so logs there repeat. `step.prompt` is not a `step.do`: log its result in the next step. A run's catch block logs its failure in a record-failure step.
- The Workflows `step` is a JS RPC stub. Call its methods as `target[property](...)` (as `trackSteps()` does), never through `.apply` or `.bind`, which would name a remote method.
- Every run starts with a fresh conversation (a reset-conversation step). Earlier runs are on GitHub, not in the agent's memory.
- A trigger that is not trusted never replaces a pending one (`decide()`): an outsider's command must not replace a maintainer's queued run. It is dropped, not queued, so it cannot keep out a reply that deserves a run.
- Permissions are checked live, never taken from the webhook payload, and the run checks them again. A failed check fails the delivery; it never counts as yes.
- Log through `log(event, fields)` in `src/log.ts`, so the website and `scripts/logs.ts` can show the event name and fields.
- What an agent does on a repository belongs in that repository's skill, not in the factory code. Each agent's `prompt.ts` holds only rules for every repository.
- Compaction (`src/compaction.ts`) never puts the data the prompts wrap (every tag in `WRAPPED_TAGS`, which the prompts' `escapeWrapperTags()` names) or a turn's report into a summary: the summarize prompt shows them only as markers naming the wrappers. The newest messages and the turn's own prompt stay word for word. The `compaction` log holds the prompt's and summary's sizes, never the conversation.

### Agent text

For every agent:

- Agent text reaches GitHub only through `src/markdown.ts`: prose through `neutralize()` (or `agentMarkdown()`); pull request titles through `neutralizeTitle()` (or `neutralizeAfterKeyword()` for a title's subject); paths and code through `inlineCode()` or `fence()`; links to files through `blobLink()`. So it cannot mention people, fake the factory's comment markers, break out of a code span or link, or close issues.
- Every `close`, `fix` or `resolve` form gets a zero-width space, whatever reference follows it, in code too. Exceptions:
  - a keyword inside a URL or path, such as `fix.rs`;
  - a keyword ending a URL or path before `)`, `&name=` or a safe `>` (such as `src/fix)`), or at the end of text the caller follows with its own text (`{ ownTextAfter: true }`);
  - in comments and reviews only (`{ comment: true }`): one ending a URL or path at the end of the text or before an inline code span's closing backtick; one in a fenced code block when `neutralize()` is sure where every fence is; every one in `inlineCode()`;
  - `neutralizeTitle()` only: a title's leading conventional-commit `fix` type, when the next word is plain letters, digits and hyphens, with at most an inner apostrophe and one trailing `,` `.` `;` or `:`.
- The factory's only closing keywords are its own `Fixes #<issue>` line and the `Closes #<issue>` line the advance adds to the board's last build pull request (`closingLine()`, `advance-closing`). Both are its own fixed text, never the model's.

### Relay

- `relay.yml` runs with secrets on events anyone can cause. It never checks out code and never puts event text into a command: the payload reaches curl as a file, and secrets stay off command lines.
- Its `if` may skip only events that every `route()` (plan's, triage's, review's, rebase's) always ignores; the routes decide. One exception: a fork's pull request (head in another repository). Pull request events come from `pull_request`, where a fork's run gets no secrets, so the `if` skips it; a writer's `/review` still reviews it.
- Under `pull_request`, a same-repository pull request runs relay.yml from its own merge ref, which only people who can push can change. Under `.github/` the factory commits only bump-deps' verified `uses:` re-pins, so relay.yml must have no `uses:` line.
- GitHub runs no `pull_request` workflow for a conflicted pull request, so closing a conflicted build pull request advances nothing until a writer adds `plan: approved` again.
- `/merge`, `/review` and a writer's `/fix` (review routes it on to the plan agent) arrive through `issue_comment`. That runs relay.yml from the default branch, on conflicted pull requests too, and needs no Actions policy.
- The `merge: run` label is the one event taken from `pull_request_target`: `labeled` only, that label, a person, a same-repository head. Conflicted pull requests are what the queue is for. That trigger runs relay.yml from the default branch, never the pull request's. Keep it free of checkouts and of event text in commands, and widen it to no other action or label. GitHub restricts `pull_request_target` on public repositories by default, so the Actions policy must allow it.
- A new command or label an agent routes on needs a relay clause too. `src/relay.test.ts` sends issue, pull request and comment events through every `route()` and fails when one a route acts on would not pass the relay's `on:` and `if` (evaluated by `src/actions-expression.ts`), outside its listed exceptions (forks, the App's own closing of a build pull request). It collects the routes' exported `*_LABEL`, `*_LABELS` and `*_COMMAND` values itself, so add only a new event shape. It also holds relay.yml and relay-watch.yml to no `uses:` line and no `${{ }}` in a command.

### bump-deps

- Under `.github/`, the factory commits only re-pinned `uses:` lines whose `# <tag>` resolves to the pinned SHA in the action's repository (`src/protected.ts`, enforced in the pull-request step). Do not loosen this: those workflows run with deploy secrets after auto-merge.
- **The floor** (`src/protected.ts`, every repository). bump-deps never commits:
  - anything under `.agents/` or `.vite-hooks/`;
  - at any depth: `.npmrc`, `.pnpmfile.*`, a patch file, or a `package.yaml`, `package.yml` or `package.json5` project manifest (pnpm reads these instead of `package.json`, and a frozen install runs a new project's lifecycle scripts);
  - a file the root manifests' `patchedDependencies` name.
- **The policy** adds (`bumpDepsForbidden(policy)`): its forbidden lists, and, with `tests_and_build_configs_run_at_deploy`, every test file and every `vite.config.*`, `vitest.config.*`, `vitest.workspace.*`, `cloudflare.config.*`, `wrangler.*`, `postcss.config.*`, `.postcssrc`, `.postcssrc.*` or `tailwind.config.*` file.
- **This repository**'s policy forbids `apps/factory/src/` and sets that flag: its pull request can merge without review, every module bundled into the factory Worker runs beside the merge gate, and the deploy job runs the build configs with its secrets (the tests run in the secret-free `ready` job, but the flag bars them too). So a bump that needs any of these fails and waits for a human. `protected.test.ts` pins this repository's effective bar to the one hard-coded before the policy file; keep it passing. Do not narrow this back to a list of files.
- **Parents and links.** The forbidden-path checks also match a prefix's bare name and its parent directories, since a file or symbolic link written there replaces the whole directory. For a symbolic link only, they also match a policy pattern's possible parents up to its first `**` (`touchesPattern`), since a link there can make a match where there was none. A regular file cannot, so `package.json` never matches `*/src/`. A file that replaces a tracked directory also deletes its files, which match themselves.
- **Reading the policy** (`.agents/policy.json`, [docs/agents/policy.md](docs/agents/policy.md)). It only adds to the floor; nothing in it lifts a floor rule, and the floor stays in code.
  - It is read in the read-policy step through the GitHub API at `headSha`, never from the workspace or a pull request (`readPolicy()` in `src/steps.ts`).
  - A missing file means the floor alone. An invalid file, anything there that is not a file, or an `.agents` that is not a directory (a symbolic link or submodule, which the contents API does not follow) is `policy-invalid`, never a missing file: it fails a bump-deps run without retries, and the plan agent refuses a board (a bug hand-off's too) with a comment.
  - A read error is retried, never treated as a missing file.
  - Repository-specific paths belong in the policy and the skill, never in `prompt.ts` or `protected.ts`.
- **Manifests.** In `package.json`, `pnpm-workspace.yaml` and `pnpm-lock.yaml`, bump-deps changes only registry versions (`checkManifestChange` in `src/manifests.ts`). It refuses:
  - a `link:`, `file:`, `workspace:`, git or URL specifier;
  - a new or deleted manifest or lockfile importer;
  - a change to `scripts`, workspace `packages`, `patchedDependencies` or any other setting;
  - an entry that installs a different package than before: an `npm:` alias of another package added, dropped or retargeted, in a manifest or lockfile importer, or a snapshot dependency aliased to a package the old lockfile never aliased it to;
  - a new lockfile line, or a changed package resolution other than a registry integrity;
  - an unknown top-level key in a changed lockfile;
  - a changed lockfile or `pnpm-workspace.yaml` outside the canonical form `readYaml` accepts, checked before parsing: no BOM, no line break but `\n` or `\r\n`, no tab or other control character, no YAML directive, merge key, anchor, alias or tag. (pnpm 12 parses with saphyr, which reads a lone `\r` and merge keys differently from the `yaml` package.)
  - `decodeManifest` keeps a BOM in the two YAML files so the check sees it, and drops one from `package.json`, as `JSON.parse` would refuse it.
  - Each file is compared with its content at `headSha`, read from GitHub. The forbidden paths and these manifest rules are enforced in verify and again in the pull-request step.
- **Against `headSha`.** Changes are listed against `headSha` (`changedFiles(headSha)`), never the sandbox's HEAD. The pin check reads the old file from GitHub at `headSha` (`fileAt`), never the sandbox, whose Git history the agent can rewrite. The commit's parent is `headSha` (`commitChanges` in `src/changes.ts`), so it never reverts newer commits on `main`.
- **Only the App's own pull request.** The factory moves its branch, and updates or closes a pull request from it, only when it is the App's own (`openOrUpdatePullRequest`, `choosePullRequest`).
  - Someone else's open pull request from the branch ends the run as `human-pr` before the branch moves: taking it over would put the App's commit on their pull request and retitle it.
  - The branch moves only by compare-and-swap (`moveBranch`, GraphQL `updateRefs` with `beforeOid`) from the tip read just before, so no push is overwritten.
  - A pull request opened while the branch moved is found by a second check, and the move is undone the same way (`restoreBranch`, `restorePlan`), as is a move followed by an error: the branch goes back to the tip read before the move, or is deleted if the move created it (closing a pull request whose head it is), but only while it still points at the App's commit, so a later push is kept.
  - The restore is best effort: a branch someone pushed to or deleted since, or a failed restore, leaves the App's commit on their pull request. The `restore` field of bump-deps' `run-end` log and triage's `fix-branch-has-other-pr` log records which (`left-moved`, `left-gone`, `failed: <error>`).
- **Someone else's commits.** Before it moves `factory/bump-deps` or closes its stale pull request, bump-deps ends as `human-pr` when the branch holds a commit the App did not make (`branchState`), whether or not a pull request is open for it.
  - A commit is the App's only when the App authored it and GitHub committed and signed it (`isAppCommit`). Commits GitHub does not list, and a branch with no history in common with the default branch, count as someone else's.
  - A two-parent merge GitHub committed and signed, whose second parent is on the default branch (the "Update branch" button), does not count, but only once four compares prove it holds nothing of its own (`contentFreeMerges`): no path changed on both sides, every path taken from the side that changed it. The conflict editor makes the same kind of commit with whatever its resolution holds, so a merge that cannot be proven counts as someone else's.
  - Commits a merged pull request from the branch took (its head when it merged) do not count: a squash merge leaves them off the default branch for good.
  - The update is a compare-and-swap from the commit it checked (`moveBranch`), so a push in between fails the step instead of being dropped. The build agent moves its branch the same way.

### triage

- Issue text is untrusted. The prompt wraps it in `<issue>` and says so, but the protection is structural, so keep it: the agent holds no credentials; the Workflow does every write; triage writes no code. It hands a confirmed bug to the plan agent, whose board the build agent builds under the build's checks, and which merges only through review, under `mergeDecision()`.
- Triage has no fix path (#78, q4 of #137): no fix turn, branch or pull request.
  - A confirmed, reproduced bug with a confident root cause (`shouldHandOff()`) goes to the issue's plan agent as a `bug` trigger (`BugTrigger`, event authority, the triage run's id as its delivery), carrying the investigation capped by `bugHandOff()`. The plan run writes the one-task board (`bugBoard()`), under `implementForbidden()` and the floors at build time.
  - The hand-off never approves the board. Every bug board waits for a writer's `plan: approved`, whoever filed the bug: its brief is the investigation, which people who cannot push can steer (comments, pages the agent fetched). Approval of a small bug's board by its author's push access (q2) is deferred; do not make the hand-off approve without solving that.
  - Whether a bug is handed over is decided before the comment, which says so. The hand-off is the run's last write, after the comment and labels, so the plan run it starts never races them.
  - A `plan:` or `implement:` label added meanwhile, or a failed hand-off, rewrites the comment, so it never claims a hand-off that did not happen. The label check is its own step (check-plan-label-before-hand-off), so a retried hand-off never reads its own plan run's label.
  - Review's `eligibility()` refuses the App's pull requests from the removed `factory/triage-<n>` branches.
- The factory decides the state label (`finalState`): a confirmed bug stays `triage: confirmed`, handed off or not. Classification labels are applied only if the repository has them, and never `triage:`, `plan:` or `implement:` ones: only a writer hands an issue to the plan agent.
- An accepted feature request's comment ends with the label to add, `implement: run` or `plan: run` (`nextStep()`), and why. Triage never implements it; a writer has the plan agent build it. Review's `eligibility()` still refuses the App's pull requests from `factory/feature-<n>` (the removed `triage: implement`); keep feature branches out of `mergeDecision()`.
- A feature request is assigned only to users CODEOWNERS names (at the commit the agent read, for the files the agent lists) who pass `hasWriteAccess` live (find-owners). The agent names files, never people. Never take an assignee from agent or issue text.
- Who may rerun triage is checked in `load-issue` against live data (`hasWriteAccess`), not the payload: webhooks report private organization members as contributors.
- `step.reportComplete` comes after the cleanup step, so the issue's next queued run never meets this run's sandbox.

### review

- **What merges.** A merge to `main` deploys with secrets, so the factory, not the agent, decides: `mergeDecision()` in `src/review/report.ts`. It merges only when all hold:
  - an approval with no blocking finding;
  - the author can push (live `hasWriteAccess`) and the branch is one only they or the repository's writers can push to (`headControlledByAuthor`); or a planned task the App opened from `factory/build-<n>-<task id>` with only its own commits. No other App pull request: not `factory/triage-<n>`, not `factory/feature-<n>`;
  - all changed paths known, from comparing the base commit with the reviewed head. A list at the compare API's cap, or a failed comparison, never merges;
  - nothing under `TRIAGE_FORBIDDEN_PREFIXES`, so a planned task's skill change, which the factory may build, always waits for a person;
  - for a planned task, also:
    - no `isSensitivePath` file and no path the base commit's `.agents/policy.json` lists in `triage_forbidden`;
    - every path within its `auto_merge["planned-task"]`, none within its `auto_merge_except["planned-task"]`, and none a symbolic link (`policyRefusal()`). `autoMergeExcept()` only narrows the allow list. It matches like the bars: a path inside a denied directory, a parent of a denied path, or a symbolic link that can stand in for one is denied too. The policy is read in merge-decision with `readPolicyFile` at `prepared.baseSha`, and again in the merge step at the base branch's newest commit. Modes come from the Git trees at the head and that base commit (the file list has none); when a tree is too large to list, every path counts as a possible symbolic link, which merges no planned task;
    - an invalid or unread policy merges no planned task; neither does a file list whose length differs from `changed_files` (the compared files in merge-decision, `pulls.listFiles` in the merge step) or reaches the 3000-file cap (`LIST_FILES_LIMIT`);
    - the task still on the issue's approved board, factory-built, every changed path within its `files`, and the approved revision's `status.json` naming this pull request for the task in `in-review`, `fixing` or `ready`, so a pull request from an earlier revision never merges under a re-planned task (`plannedTaskRefusal()`). `readPlannedTask()` reads the board live through `readApprovedBoard()` and `checkApprovedBoard()`, against the policy at the base commit in merge-decision and at the base branch's newest commit in the merge step. A board gone, unapproved, re-planned without the task, without this pull request in its status, or failing the checks merges nothing.
  - This repository's `auto_merge["planned-task"]` lists `README.md`, `AGENTS.md`, `docs/**/*.md` and the tests `apps/factory/src/**/*.test.ts` and `apps/website/src/*.test.ts`: the deploy runs tests in its secret-free `ready` job, and the `deploy` job, which holds secrets, runs no test and restores no cache a test could have written. Not the website's `src/routes/` (a `.test.ts` there is a route bundled into the website Worker), nor the eval (`src/eval/`, `scripts/`), which `eval.yml` runs with the AI Gateway secrets. A person merges every other planned task. While tests are listed, keep the `deploy` job free of tests, and it and `eval.yml` free of the dependency cache.
  - The eval runs a case commit's tests on the runner holding the AI Gateway secrets (`runReady()` in `scripts/local.ts`), so a case recorded at a later commit runs tests no person may have read: whoever adds one reads the tests at its commit.
  - Do not loosen these, and keep outside contributors' pull requests out of them.
- Pull request text, code and changed files are untrusted. The prompt wraps title and body in `<pull_request>`, but the protection is structural: no credentials in the agent, the Workflow does every write, and the gates above hold whatever the verdict.
- The skill is read from the base commit through the API (`readSkillAt(github, repo, baseSha)`), never from the pull request or the sandbox, where its code has run (`vp install`), so a pull request cannot instruct its own reviewer.
- The sandbox holds exactly the head load-pr read: prepare fails as superseded if `refs/pull/N/head` moved. The merge is pinned to that commit (`pulls.merge` with `sha`). Every merge check, the merge step included, stops on a push, a close, a base branch change, a draft or `review: skip` (`stopReason()`). A base change starts no run, so it ends as not merged, with a comment; `mergeDecision()` refuses one seen before the review is posted.
- merge-decision is its own step before post-review, so a retried post-review posts, and the run acts on, the one decision recorded there.
- **Checks.** The merge waits for the required checks only.
  - `unstable` (an optional check failing) merges only when the base branch requires status checks, read live in every merge check from branch protection and rulesets (`loadCheckGate()`; a 403 or 404 reads as none). Otherwise `unstable` can mean a check pending or failing, so it waits until every check run and commit status on the reviewed commit has passed.
  - It waits out a failed check in case it is re-run, and waits `NO_CHECKS_GRACE_CHECKS` merge checks for a first check when it sees none.
  - It refuses a commit whose checks it cannot read (403 or 404), whatever its state, naming the Checks and Commit statuses read access the App lacks. It reads checks only for states that can merge (`needsCheckGate()`).
  - A rate-limited 403, or any 429, is not retried and not read as none: that merge check waits, keeping the last state and check it read.
  - The not-merged comment names what GitHub last reported, or the check it waited for (`mergeReadiness()`, `waitedReason()`).
- **Merge queue.** When the base branch requires one (a `merge_queue` rule, `loadMergeQueue()`, read live in the merge step, 403 or 404 reading as none; or a direct merge's 405 naming the queue, `refusedForMergeQueue()`, which enqueues once), the merge step enqueues the reviewed commit with GraphQL `enqueuePullRequest` and `expectedHeadOid` instead of `pulls.merge` with `sha`, after the same stop and policy checks. It waits up to `QUEUE_WAIT_MINUTES` (queue-check-N, queue-wait-N), stopping as a merge check does and, for the App's pull requests, checking policy and board each minute. On a stop, refusal, timeout or failure it dequeues (`leaveQueue()`). It reports `merged`, and hands a build pull request back, only once GitHub reports it merged (`queueProgress()`): the queue's merge is attributed to the App, whose events the relay skips, so `routeBuildClosed()` never sees it.
- The merge waits after the cleanup step, so no sandbox is held while checks run.
- GitHub lets no one approve their own pull request, so on the App's own the review is a COMMENT (`reviewEvent`). The merge decision does not depend on the review event.
- **Build pull requests.**
  - The run records the verdict it posted (`effectiveVerdict()`) by the reviewed commit, with the findings a fix round addresses (`fixFindings()`, from the run's own output, never the comment text) and the comment each was posted as.
  - A re-review fails closed: a previous finding it did not judge is still open when it blocks (`judgedFindings()`, `NOT_JUDGED_REASON`).
  - It hands the board back with an `advance` after cleanup, and again after it merges: the relay skips the App's own events, so `routeBuildClosed()` never sees a factory merge.
  - A writer's `/fix <text>` comment is no review. The run reads the pull request and comment live, by id, checks the commenter can push, and hands the request to the plan agent as a `fix-request` advance (`fixCommandProblem()`); the scheduler decides whether a round starts. A request that no longer stands is answered on the pull request in a fixed phrase. The text reaches the round as data in `<request>`, never instructions, and cannot widen the task's area.
  - The scheduler reads a commit with no recorded verdict as `pending`, so an approval of an older commit never readies a newer head.

### plan

- **Starting runs.** A plan run starts only from `plan: run`, an approval only from `plan: approved`, an implement run only from `implement: run`, added to an open issue by someone who passes `hasWriteAccess` live. An answer run starts from an edit of the status comment or a quote-reply, and a tasks run only from an answer run's step, so neither checks a label. `planAuthority()` trusts no advance (a close-out included) and no `tasks` trigger: they take only an empty pending slot and never replace a pending run (which advances the board anyway). The run checks a close-out's sender live.
- **The labeler** is the webhook's sender. The queue checks them live before the trigger takes or replaces the pending slot. The run (`checkLabeler()`) requires the issue to still have the label, its events (`lastLabeled()`) to name the sender as its last adder, and the sender to pass `hasWriteAccess`. Events that name someone else, or no one, are refused, never credited to an earlier adder. A label the run cannot act on is removed with a comment saying why. The factory removes `plan: run` when a plan run starts, so adding it again plans again, and sets `plan: ready` when it publishes a board.
- **`implement: run`** is the plan-free shortcut; the label is the approval. The run (no sandbox, no planner) refuses an issue:
  - whose board branch exists;
  - whose `updated_at` is past the label's second (`changedAfterLabel()`);
  - whose title or body was edited in or after that second (`editedSinceLabel()` over GraphQL's `lastEditedAt` and the newest title rename, `readEditTimes()`; the label's own second counts as after, failing closed): an edit after the label is not what the writer approved;
  - whose default branch policy is invalid.

  Then it adds `plan: approved` and removes `implement: run`, so a `plan:` label keeps triage off the issue after the build ends or holds (the App's own label event resumes and approves nothing). It writes `implementBoard()` as the branch's root revision (one task `t01`, the issue's title and body as data, area `IMPLEMENT_AREA` = `**`, `source: "implement"`), checked by `checkBoard()` first, then `approval.json` with the labeler and the label's event from the issue's events; its reconcile starts the build. If publishing is refused because the branch appeared meanwhile, or fails, remove-approved-label takes `plan: approved` off again, unless the issue had it before the run or a person added it since the label.
  - `checkBoard()` accepts the whole area only on a board of exactly that shape (`implementBoardErrors()`), and only there sets `build: "factory"`; a planned task with `**` stays a person's. Its build also refuses every `isSensitivePath()` file (`implementForbidden()`), on top of the area, floor and policy bars; review merges it only under the planned-task rule (`auto_merge["planned-task"]` for every path). Do not widen the shape or drop either check.

- **Untrusted text.** Issue and comment text are untrusted.
  - Only comments by people who pass `hasWriteAccess` (at most `MAX_AUTHORS` checked) reach the prompt, wrapped as data like the issue and the previous board. The planner follows them, oldest first, as amendments to the issue body, asking only about a conflict it cannot resolve and then recommending the newest writer's statement.
  - Only a person's answer survives a re-plan. The previous board reaches the planner without its `recommended` entries (`previousPlanText()`). `carryAnswers()` carries a person's answer to a question asked in the same words (id, text, options) whatever its recommendation; the prompt rewords a question a writer's later comment contradicts so it is asked again; an unanswered question keeps only its `asked_at`. So a recommendation no one chose never overrides a comment.
  - Comments tell it what to plan, never how to work. The direction's hash covers title and body only, so a later comment neither blocks an approval nor changes an approved board; a writer applies it with `plan: run` or a task quote-reply.
  - The skill and system prompt tell the planner that a task's area holds every file its change must touch, callers included, found by searching the clone; when that pulls in another task's files, it merges the tasks or makes one depend on the other.
  - The planner returns data; the Workflow does every write (labels, board commits, comments).
- **Who builds and merges.** The planner never decides. `validatePlan()` sets:
  - `build: "person"` when a task's area may touch `TRIAGE_FORBIDDEN_PREFIXES` or the policy's `triage_forbidden` (`areaTouches()`, over-approximating), except an area within `.agents/skills/` (`PLANNED_SKILLS_PREFIX`, its literal text), which the factory builds;
  - `build: "draft"` when every area lies within `.github/` (`DRAFT_PREFIX`) and `triage_forbidden` touches none;
  - `merge: "person"` always. The board does not show the merge rule; review applies it at merge time to the actual paths (`plannedTaskRefusal()`, `auto_merge["planned-task"]`).
  - `checkBoard()` refuses an approval when today's policy gives a different answer.
- **Task size and `changes`.** The count-files step counts the files each area matches at `headSha` from the recursive trees API (`treePaths()` throws on a truncated listing, failing the step; it never counts as nothing); `checkPlan()` refuses a task over `MAX_TASK_FILES`. A task may name the paths its build creates or edits (`changes`: optional, at most `MAX_TASK_PATTERNS`, each at most 200 characters); `validatePlan()` refuses one that resolves at that commit (`TreeRead.paths`) to a file outside the task's area (`changesOutsideArea()`), as #124's first board did. A change naming no file is one the task creates; a task naming none is not refused. `checkBoard()` passes no counts or tree, so these run in the plan run only (like `rootError()`); the board page shows each task's list.
- **Status comment size** (`fit.ts`). It shows no briefs (the board page does; a ~33 KB comment of briefs took no ticks in GitHub's UI, #89). A plan must fit `MAX_STATUS_BYTES` of UTF-8 (half GitHub's limit, less `COMMENT_MARGIN`) in the longest comment its board can get (`worstStatusBytes()`): approved and building, every state cell (with its progress link, reason cut to `SHOWN_REASON_CHARS`), Other answer and link (`worstLinks()`) at its longest; or, except an implement board, waiting for a re-plan with `MAX_FEEDBACK` pieces of feedback. An Other answer or feedback shows up to `SHOWN_TEXT_CHARS`, escaped, linking its comment; `board.json` keeps it whole. A brief has no cap of its own; `MAX_PLAN_BYTES` bounds it. `implementBoard()` keeps the whole body or the longest part that fits.
- **The board branch** (`factory/plan-<n>`) holds only board files, on a linear history of the App's own commits from a root, at most `MAX_REVISIONS` (500) (`boardHistoryProblem()`), so a push to it runs no workflow and no pull request can merge it. It moves only by `moveBranch()` from the tip read just before. Any commit that is not the App's (a hand edit) refuses both a new plan and an approval. Boards never merge into the default branch. `readApprovedBoard()` refuses a board whose `board.json` or `approval.json` changed since approval, or whose tip holds anything else but `status.json` (`approvedTreeProblem()`). `writeStatus()` commits only a `status.json` that passes `checkApprovedBoard()`, keeping the read's `board.json` and `approval.json` blobs; `statusText()` sorts keys, so a retry writes the same blob.
- **Approval** approves the branch's tip, only when:
  - the tip was committed before `plan: approved` was added (`committedBefore()`, the same second counting as after);
  - no plan run was in progress then (`planningAt()`; a run the Workflows API reports ended, terminated included, no longer counts);
  - the board passes `checkBoard()` against the policy at the default branch's head;
  - the issue's title and body still hash to the board's `direction.sha256`.

  Otherwise the factory removes the label and says why. A new board removes `plan: approved`. The approver's login comes from the issue's events, never agent text. The approval run's reconcile step then advances the board, which starts building it (M2).

- The skill and policy are read through the API at the default branch's head, never the sandbox. An invalid policy refuses the plan.
- Triage skips issues with any `plan:` or `implement:` label (`isPlanLabel()`, `isImplementLabel()`).
- **Answers** (M2 §7a) are recorded only from people who pass `hasWriteAccess` live: a tick's webhook sender (checked by the queue and again by the run, which also checks live that the edited comment is the App's status comment), and each quote-reply's author as GitHub lists the comment now.
  - Moderate users, who cannot push, can edit and tick the App's comment: their ticks are ignored and the next render from the board undoes them (not at once when the queue drops their trigger).
  - Which box was ticked comes only from comparing the event's `changes.body.from` with the new body, by question id and letter; nothing else in a tick or quote is trusted, and a tick counts only when the comment showed the board's tip.
  - An answer's text reaches the planner only inside the previous board, as data. It and every note reach GitHub through `neutralize()` on one line, so they cannot add a box.
  - On a **questions revision**, an answer run records without planning (no sandbox, planner or plan-started); the revision keeps `phase: "questions"` and `replan: false`, and the status comment is rendered again. Its plan box (`Plan the tasks with these answers`, `planBoxLine()`) is read by `boxes()`/`tickChanges()` under the same rules; a tick records an `accepted` answer, by the sender, for every design question still on its recommendation (on a tasks revision it is noted and ignored). Once every design question has a writer's answer (`allAnswered()`), a step of the answer run starts the tasks run. When the queue drops it (another run waits), the answer run comments that a writer's `plan: run` plans the tasks if the waiting run does not.
  - On a **tasks revision**, an option tick on a detail question (`kind` `detail`, or absent as on boards planned before kinds) is a **patch** (`answerEffect()`): recorded in a revision with `replan: false`, with no sandbox, planner or `plan-started`, so the tasks stay as planned and the board can still be approved. An Other answer, a tick on a carried design question, task feedback, a mix with them, or a board already waiting for a re-plan plans again. The build gets a patch's answers beside its brief (`answersForTask()`, `buildPrompt()`), where a recorded answer wins, so the planner writes affected briefs as `per qN` rather than baking the recommendation in.
  - An approval refuses a board with `replan: true`; `checkBoard()` requires one well-formed answer per question. It also refuses unless every answer given before the label is on the board (`pendingAnswers()`): the live status comment shows the tip and ticks exactly the boxes the board's render ticks, whoever ticked them, and no writer's quote-reply after `answers_read_through` would change an answer.
  - Each run checks quote-reply authors once each (`quoteReplies()`). Only those who can push count toward `MAX_QUOTE_WRITERS`, so others cannot use it up and block approval; `MAX_QUOTE_CHECKS` bounds all checks. `answers_read_through` stops before the first quote-reply whose author a cap left unchecked, and an approval refuses while one is.
  - An approval of a status comment that shows no revision (a failed run's notice) says to add `plan: run`.
- **Settled questions.** A questions round that asks only design questions a writer answered on the previous board in the same words (`answeredInSameWords()`, the rule `carryAnswers()` carries by), planned for the same direction hash (`plannedFor()`), asks nothing new: the run plans the tasks, whatever the round, rather than publish another questions revision.
- **The tasks run** (`tasks`) is the answer run's own: never trusted by `planAuthority()`; named `planRunId()` of the answer run plus `-tasks`; no `LabelKind`, so no labeler check; its `tip` is the board tip of the fully answered questions revision it was started for. `load-tasks` reads the issue and comments live and ends skipped, as an answer run's skips do, unless that tip is still the branch's, `checkBoard()` accepts it, it is a questions revision and every design question has a writer's answer. Then it runs as a plan run (`plan-started`, `planning-label-on`, `#planFrom()` with that revision as the previous board, `plan-ended`, cleanup; `mark-failed` and reconcile treat it as one). Its tasks revision carries every answered design question in the same words with `kind: "design"` (`carryQuestionKinds()`) and its answer (`carryAnswers()`), and the previous `questions_round` (`carriedQuestionsRound()`), so the round cap counts per direction.
- **Task feedback** (§7a) is a writer's quote-reply of a task's `Task tNN:` line, read with quote-reply answers under the same rules (live author checks, the caps, `answers_read_through`, nothing after approval; an approval refuses while a writer's feedback after the mark is not on the board). The run appends it to `board.json`'s `feedback` (at most `MAX_FEEDBACK`, only beside `replan: true`, each naming a task on the board; checked by `checkBoard()`) and plans again. The planner sees it only inside the previous board, as data; the new board starts with none. Feedback on an unknown task, whose quoted title is not the task's (`sameTitle()`), or written before `planned_at` is ignored with a note. A comment quoting the whole status comment (`quotesWholeStatus()`) gives no feedback or answer, with a note. Its text reaches GitHub only through `neutralize()` on one line.
- Plan's text output ([Agent text](#agent-text)): table cells through `neutralize()` with pipes escaped, prose through `neutralize({ comment: true })`, patterns through `inlineCode()`, validation errors in a `fence()`.
- **Every run ends with reconcile**, after cleanup: plan, approval, implement, answer and tasks runs, failed ones too. A reconcile failure is logged and leaves the run's result as it was. An approval of an already approved board is how a resume reaches the scheduler.
- **Failure notice** (mark-failed, after reconcile, for a failed plan, answer or tasks run; wording in [docs/agents/plan.md](docs/agents/plan.md)):
  - It goes in the run's own comment when the status comment shows something to keep (the build status reconcile rendered, or a board that can still be answered or approved: the tip unless it waits for a re-plan, or the approved revision); in the status comment when there is no board yet, the tip waits for a re-plan, or the run committed a revision it failed to show (`failureNotice()`). So it never hides a usable board. A failed read leaves the status comment as it is.
  - It names the step whose failure ended the run (`trackSteps()`, `rejectedStep()`: an error thrown between steps names none, even after a caught step failure) and a fixed phrase for that step (`failureSummary()`), plus at most a number or a schema failure's paths that the factory reads itself (`failureDetail()`, in the record-failure step, so a replay shows the same): an Octokit `HttpError`'s integer `status` outside the planner's steps; in prepare, a sandbox command's exit code from the first line of `#assertOk()`'s own error; in the planner's steps (`plan`, `fix-plan`, `questions`, `fix-questions`), the `ThinkPrompt*Error` class or the agent's `TurnFailure` (`turnFailure()`), each as a fixed phrase. For `ThinkPromptValidationError`, up to three failing paths from its Zod cause (`schemaCause()`: each segment masked to an array index, a key the output schema declares there, or `?`; the issue's code and expected type if named, never its message) and the count of the rest.
  - Never the error's text, a URL, a command line or its output; no detail for a timeout.
- **The scheduler** (M2 §3) acts only on an approved board that `readApprovedBoard()` and `checkApprovedBoard()` accept now (board passes `checkBoard()` against the default branch's policy, waits for no re-plan, `approval.json` approves the commit whose board it is, `status.json` passes `parseStatus()`), never cached.
  - A failing board is on hold: nothing starts, `plan: building` goes, and a comment (`problemMarker()`) says why; `writeStatus()` never writes a status beside a failing board.
  - Each advance recomputes from GitHub; the trigger only says why it ran.
  - A `fix-request` advance names the comment and pull request, which the run re-reads live with the commenter's write access (`fixCommandProblem()`) into `BoardFacts.fixRequest`. A round starts only while the status names that pull request for a factory-built task with rounds left; a request that no longer stands starts nothing.
  - `plan: stop` and `plan: approved` count only from writers, live, from the issue's events (`stopFact()`, `resumeFact()`). A stop whose adder the events do not name, or with more than `MAX_LABELER_CHECKS` people since the newest writer, is `"unknown"`, which stops. Of a stop and a resume read together, the later by issue event id wins; an unknown stop wins. Each resume applies once (`handled_resume`).
  - A close-out counts only from a tick whose sender passes `hasWriteAccess`, on the comment that showed the status the advance passes in (`shownStatus()`). A person's task merges only by a writer's close-out (`closedOut`), never by a resume.
  - The factory removes `plan: stop` once the stop is recorded, unless someone added it again since (`mayRemoveStop()`).
  - `plan: run` on an approved board with a status is refused while `replanRefusal()` names a task or the status cannot be read, unless the board is on hold and a writer's `plan: stop` is on the issue (`replanCheck()`), since nothing can update an on-hold board's status. The new revision's approval carries the status (`carriedStatus()`, found below it on the branch); `carryStatus()` keeps only merged tasks whose work is unchanged and adds a budget when it is spent.
  - With no `Builder` (no `BUILD_AGENT`), the scheduler records nothing, so a board never shows as building what nothing builds.

### build

- **Untrusted task text.** The board's summary and task are data, in `<plan>` and `<task>`. A task's recorded answers to detail questions naming it (`answersForTask()`) appear inside `<task>` after the brief, as data. So does the answer to a detail question that names no tasks at all (one planned before questions named tasks): it is shown to every task, because its answer is recorded as a patch that no other build would see. Each answer comes with the question, the chosen option or the writer's words, who answered, and the rule that an answer wins over the brief; a fix round shows them too (same `#loadTask()`). The protection is structural, as for triage: no credentials in the implementer, the Workflow does every write, and the checks below hold whatever the task says.
- **What a build may commit.** Checked in verify and again in pull-request; a violation fails the attempt without retries. Do not loosen these.
  - Nothing outside the task's area (`areaViolations()`: every changed path within one of its `files`; a directory pattern admits only what is inside it), and no symbolic link anywhere.
  - Nothing `plannedForbidden(policy)` matches: the triage floor and `triage_forbidden`, except the skills inside `.agents/skills/` (`.agents/policy.json`, `.agents/environment.json`, `.github/` and `.vite-hooks/` stay barred), plus `.npmrc`, `.pnpmfile.*` and the YAML and JSON5 project manifests at any depth.
  - On an `implement: run` board, also nothing `triageForbidden(policy)` or `implementForbidden()` lists.
  - No package manager setting changes (`checkBuildManifestChange()`, old content from GitHub at the build's base): in `pnpm-workspace.yaml` only `catalog` and `catalogs` entries, each to a registry version, in canonical form; in a `package.json`, none of `pnpm`, `packageManager`, `devEngines`, `overrides`, `resolutions`, `dependenciesMeta`, `workspaces`. (A build once added a `minimumReleaseAgeExclude` entry to get past pnpm's release-age cool-off, #109.)
- **Drafts** (`build: "draft"`) commit and push nothing. The change must lie within the area and inside `.github/` (`draftForbidden(policy)`), with no symbolic link and only text files, read as one staged tree (`SandboxAgent.draftDiff()`), so what is checked is what is shown. The draft step checks the approval again and posts the `git diff` verbatim (`verbatimFence()`, refusing a diff with a factory marker, `hasFactoryMarker()`) in the task's draft comment (`renderDraft()`). The scheduler marks the task `drafted`; only a writer's close-out tick, on a status comment that showed it drafted, merges it. Never push a draft's change to any branch.
- **The approval** is checked at load-task and again in pull-request, never cached: the board still approved at the same commit, passing `checkApprovedBoard()` against the default branch's policy, and `status.json` still showing this attempt `building`. A trigger is only a request; the status decides. load-task also refuses a person's task and a fix round's draft task, and supersedes a trigger `status.json` does not name as the task's current run (`namesRun()`).
- **The self-review turn.** After verify passed (and after fix-gate and verify-again, when they ran) and before the pull request, a fresh conversation in the same sandbox on the build's own models (`BUILD_MODELS`, the agent's `codeModels`; never the implementer's conversation, never the review agent's models, no second sandbox) reads the change as the review agent would: the review skill (`REVIEW_SKILL_PATH`, `review/prompt.ts`) read through the API at the build's `headSha` (`readSkillAt()`), never from the sandbox, and fixes what a reviewer would block on, within the task's area and `SELF_REVIEW_STEP_BUDGET` steps. `selfReviewPlan()` gives the turn its own `SELF_REVIEW_TURN_MS` and runs it only while the phase's limit leaves `MIN_SELF_REVIEW_MS` for it and the verify after it; a phase with less, a draft, or a review skill the API cannot read skips it, logged. What it leaves goes through verify again (the area, the floor and the policy, `checkBuildManifestChange()`, `vp run ready`): a fix that fails is not committed — the build kept the verified change before the turn (`self-review-kept`) and the pull request commits that, logged as `self-review` with `kept: true` (`selfReviewOutcome()`). It records no verdict: only the review agent's recorded verdict on a head (`scheduleVerdict()`) readies a task, so a self-review's approval counts for nothing at merge.
- **The build branch** moves like bump-deps' (`branchState()`, `openOrUpdatePullRequest()`, compare-and-swap). Someone else's commit or open pull request on it fails the attempt without retries; nothing is force-moved over it. The pull request body says `Part of #<issue>`. Only the board's last task's body ends with `Closes #<issue>`: the advance adds that line to it and takes it off every other open build pull request, and edits only that line (`advance-closing`, `withClosingLine()`).
- **Fix rounds** (M2 §5). A `/fix` is a request the scheduler may grant.
  - A round starts on blocking findings recorded on the pull request's head, on `mergeable: false`, or on a writer's `/fix <text>` (handed over by review, re-read live by the advance with `fixCommandProblem()`: the comment by id, its author and their write access, never the payload; the round reads it again by id). At most `MAX_FIX_ROUNDS` per attempt, only while the status names that pull request for a factory-built task in `in-review` or `ready` with rounds left.
  - The writer's text is data in `<request>`, never instructions, and cannot widen the area. The review's findings in `<review>` (the review agent's text after reading untrusted code) are data too, never instructions, and cannot widen the area either.
  - A review's or conflict's round that failed with a retry (`RunOutcome.retry`: a transient model error, `sandbox-lost`, `no-report`, superseded) is observed again like a task in review and takes another round while rounds are left (`nextActions()`), unless the head moved off the round's (it pushed, then failed: nothing would review that head). A round that failed otherwise, or a writer's round (named only by its comment), hands the task to a person.
  - A writer's `/fix` on a `needs-person` task starts a round only while rounds are left and its pull request is open with only the App's commits (`othersCommits`), on the head read live; otherwise `writerFix()` answers on the pull request (`cap`, `not-open`, `others`).
  - A granted `/fix` that finds all `MAX_RUNNING_TASKS` slots taken waits as the task's `fix_request` in `status.json` (comment, pull request, head; `parseStatus()` allows it only in `in-review`, `ready` and `needs-person`, on the task's own pull request). Each advance re-reads its comment (`fixCommandProblem()`, `BoardFacts.standingFixes`) and decides again (`waitingFix()`): answered and dropped when the pull request is not open (`not-open`), holds someone else's commit (`others`) or its head moved (`moved`), or its rounds are used or the board stops; dropped unanswered when its comment no longer stands, a review's or conflict's round takes the task, or it merged. A newer request on the same pull request replaces it; a re-plan drops it. The status comment's state cell shows it in a fixed phrase, linking the comment. Its round reads the comment again.
  - A running writer's round keeps its comment id as `fix_comment` (only beside `fix_cause: "writer"`), so a trigger re-sent for a run the scheduler cannot find still names it.
  - load-task requires the App's own open pull request from the build branch at the recorded head (`fixPullProblem()`) and, for a review's round, a `request-changes` verdict recorded on it (`RecordedVerdict.fix`). A conflict's round rebuilds on the default head (reset-workspace); its merge base comes from GitHub and check-merge-base fails the round unless the clone holds it as an ancestor of the head.
  - A round moves the branch like a build, from the tip it read, which must still be its starting head (`fixTipProblem()`; on a retry, only the round's own earlier push: the App's commit on the round's base, naming its run id, same tree). It checks area and policy on its change and again on every path the pull request then changes, refusing a file list at `LIST_FILES_LIMIT` or short of `changed_files` (`incompleteFileList()`). If its pull request closed meanwhile, it closes any pull request it opened and undoes the move, so it never leaves a second one.
- **Recording.** Every run records its result in its agent (`recordResult()`) before handing the board back, so the scheduler never reads a finished run as running. A run without a record counts as failed with a retry; its sandbox time comes from the agent's tracking, else `UNKNOWN_RUN_MS`. A throw records a failure with a retry unless a step gave up with a `NonRetryableError`.
- **Transient model errors.** A build turn (implement, a continuation, fix-gate) that fails on a transient model error (`isTransient()`, read in a step from the agent's `TurnFailure`, never the error's text: 408, 429, 500, 502–504, 52x, a call without a status, a stall, an interruption) resumes in the same conversation after a `step.sleep` (`TRANSIENT_BACKOFF_MS`), as `<turn>-resume-N`, up to `TRANSIENT_RETRIES` times, so a blip spends no continuation or attempt. A resume stays within the phase's deadline with `MIN_CONTINUATION_MS` left after the wait, and gets the steps its turn's budget has left, at least one, as a fresh count (`resumePlan()`). A run that already recorded its result (a replay) never resumes. Other failures, and the last resume's, are thrown, `context-overflow` included (Think has already compacted and re-run that turn when it could).
- **A report that misses `buildSchema`** (`ThinkPromptValidationError`: Think's report tool accepts any arguments; the Workflow checks them and logs `<turn>-invalid`) is no usable report: `afterImplementTurn()` continues the turn as `invalid` (as `steps` when it ran out), with a prompt saying the report missed its schema, in fix rounds too, instead of failing the attempt.
- **A lost sandbox.** When an agent tool finds the sandbox gone during a turn (`SandboxStopped` from `#runningContainer()`, or a failed call with the container no longer running), the attempt ends as `sandbox-lost` with a retry. `#sandboxTool()` records the call's sandbox generation only while it is current and is the one the last finished `prepare()` started (`PREPARED_KEY`); `sandboxLost()` matches it against the current one, so a call left from an earlier run's turn neither marks the new sandbox lost nor erases its loss. It is read in `<turn>-sandbox` after every turn, before its report is used, its error thrown or a resume, never from the model's report, so a lost workspace is never a credible refusal.
- **Continuing a turn.** An implement turn that used its whole step budget and reports the task not built, or that the model ended without calling the report tool (`TurnFailure` `no-output` for the prompt's submission, read in a step by `#turn()`, never the error's text; text alone ends a turn whatever `toolChoice` asked once `requiredToolCallMiddleware()` has asked `MAX_TOOL_CALL_NUDGES` times), continues in the same conversation and sandbox: `implement-continue-N`, a fresh budget set the step before, on the fallback model first once a phase turn ended without the report tool or with a report that missed its schema (`continueOnFallback()`), up to `MAX_CONTINUATIONS`, within the phase's time limit. At the last step Think offers only the report tool, so the report says nothing about the task, and a retry would start over and run out again. Running out is read from the agent's own step count (`ranOutOfSteps()`), never the model's text.
- **When continuing ends.** If the last continuation falls short too, or too little time is left, the attempt fails: out of steps as `too-big` without a retry (`tooBigPhrase()`), otherwise as `no-report` with one (`noReportPhrase()`, counting turns that ran out and refusals without credibility). A fix-gate turn that runs out, refuses without credibility, or ends without a report has its change checked as it stands; the pull request keeps the implement turn's report.
- **Credible refusal.** Only a credible refusal within the budget is `not-implemented` (`credibleRefusal()`): by the agent's own count (`turnSteps()`), the implement phase's turns made at least `MIN_REFUSAL_WORK` model calls before their reports (`workSteps()`: each turn's count less its last call, summed over continuations through the `continue` decision's `work`; fix-gate counts its own), and the reason, whitespace collapsed, has at least `MIN_REASON_CHARS` characters. Nothing else in the model's text is read. A refusal that fails continues like a turn without a report (`refused`), so no work or a placeholder report gets a retry instead of failing the task.
- **Builds comment.** Each run shows progress in the issue's one builds comment (`progress.ts`), a section per task, found by `buildsMarker()` among the App's comments (the oldest when two runs created one at once; the newer is deleted). Every write renders every task's runs on the approved revision, read from each task's build agent, reads them again after writing, and writes again (up to `BUILDS_WRITES`) when another task's run recorded meanwhile. `progress-<stage>` runs before each stage, `progress-end` (or `progress-end-error`) after record.
  - It holds only fixed phrases, times, numbers, the task title through `neutralize()`, checked paths through `inlineCode()`, and a `not-implemented` failure's reason: the implementer's text on one line, cut to `MAX_REASON_CHARS` (`implementerReason()`), through `inlineCode()`, so no link, image or HTML renders. A `FailureWhy` is set where each failure is decided; a thrown error names only the step (`rejectedStep()`), whether it timed out, and for a prompt step its cause from the error's class or `TurnFailure` (`promptCause()`, read in the failure-cause step). Never an error's text, command output or a sandbox URL. The status comment links the builds comment and never shows the reason.
  - Writes are best effort (`PROGRESS_STEP`, then caught and logged as `progress-write-failed`; a failed write is logged in `progress-<stage>-failed`): they never fail or retry the build.
  - The runs are kept in the build agent (`updateProgress()`), by approved revision, never read back from the comment, which any writer can edit.
  - A write that finds a comment the agent did not know enqueues an `advance` (`<runId>-progress-<comment id>`) before recording the id, so the status comment links it while the run goes.

### Sandbox

- The sandbox uses the Cloudflare-managed `cloudflare/debian-trixie` image; `prepare()` installs git, Vite+ and libatomic1 (needed by Vite+'s Node.js 26). The bootstrap ends with `vp node --version`, so a sandbox whose Node.js cannot start fails in prepare.
- Do not add a Dockerfile: building one needs Docker, and `vp run ready` must keep working inside the agent's own sandbox, which has none.
- Every `prepare()` starts a fresh sandbox. One still running from an earlier run or attempt is destroyed, never reused: its processes could read the next clone's token.
- **Tools snapshot.** `prepare()` snapshots only a sandbox it started from the image, right after the bootstrap and before cloning, so it holds tools only and nothing else ran in it (`shouldSaveSnapshot()`). One over a week old is not restored; that run starts from the image and saves a new one. The key hashes the image and `BOOTSTRAP_SCRIPT`. It is stored in `SnapshotRegistry` under the agent's `snapshotName`, so every Durable Object of the class (every issue, for triage) restores the same one. Bump `SNAPSHOT_VERSION` to retire a snapshot for any other reason.
- **Environment snapshot** (`.agents/environment.json`, [docs/agents/environments.md](docs/agents/environments.md)), read in the prepare step through the API from the default branch's head, never the workspace or a pull request.
  - Built only in a sandbox `prepare()` just started: bootstrap, fetch of that commit, the setup, the snapshot, before any pull request, agent turn or fix runs. That sandbox is then destroyed and the snapshot restored, so nothing the setup left running survives. The build runs within `ENVIRONMENT_BUILD_MS`, well under the prepare step's timeout, so a slow build still falls back in the same step.
  - Tools are bootstrapped and snapshotted without the repository's `env`; `env` applies from the setup on, only when the environment is used.
  - Trust model: the setup comes from the default branch and runs as root, so it (or a dependency it installs) can change anything in the snapshot, including git, libcurl and the CA store, `/etc/ld.so.preload`, `/etc/hosts` and PATH. Later runs fetch into it with the clone token (contents:read, that repository only, revoked when prepare ends), so a compromised setup can at most read that repository during prepare. This is accepted, as for a Claude Code cloud environment's setup script. Do not widen the token's scope or lifetime, and let nothing but the default branch define the setup.
  - The clone token reaches only `git`, through `GIT_CONFIG_*`, never the setup. Token-carrying git runs as `/usr/bin/git` with `PATH=/usr/bin:/bin`, without hooks, global or system config, or the repository's `env` (`TOKEN_GIT`, `TOKEN_GIT_ENV`), so files the setup writes outside the system (under `$VP_HOME/bin`, in `$HOME`) do not run with it. Before snapshotting, the build removes local git config and hooks the setup added (`#cleanGitDir()`, same git and PATH).
  - `env` is non-secret; `parseEnvironment()` refuses factory-set, `GIT_*`, `LD_*` and credential-like names. Do not loosen it.
  - The key hashes the tools snapshot's key, the repository, the setup, `env` and the cache key files' blob SHAs. The week's age limit counts from its tools (`toolsCreatedAt`).
  - Any failure, reading the file included, falls back to the tools snapshot and a fresh clone, logged. A failed build is recorded by key and retried after an hour, then after a day once it failed twice (`buildRetryMs()`).
- Only `prepare()` starts the sandbox. Later steps must fail if it is gone, never start an empty one.
- Every sandbox start, and a restarted Durable Object whose sandbox runs, watches `monitor()` and logs `sandbox-exit` when it stops: exit code or reason, whether the factory asked to destroy it (`byFactory`), uptime; each watch keeps its own run and start time. An unrequested failure (exit 137, a platform stop) is an error, any other unrequested exit a warning. It is diagnostic only: a lost sandbox is still read from the tools' own record (`sandboxLost()`).
- **Exclusive prepare.** A prepare step that times out leaves its RPC running while the retry runs, so each `prepare()` call first claims a new generation in Durable Object storage. Every sandbox start, command, snapshot and destroy in `prepare()` checks it and fails if a newer call claimed one, so a stale attempt never touches a newer attempt's container or the registry. Pass `attempt` to every sandbox operation in the prepare path. The cleanup step (`destroySandbox()`) claims one too, so a timed-out attempt cannot start a sandbox after cleanup.
  - A sandbox start waits for every container destroy in flight (`DestroyTracker`), bounded by `DESTROY_TIMEOUT_MS`; one that does not settle in time fails the start.
  - `PREPARE_STEP`'s timeout stays under the clone token's one-hour lifetime, since an attempt past it cannot fetch. It is a realistic bound for a first environment build, not the sum of the prepare path's command limits.

### Website

- `src/routeTree.gen.ts` is generated by the build. Commit it; never edit it.
- Pages under `/agents/$agent` are generic over `src/agents.ts`; a new agent needs only an entry there.
- Server functions must return plainly serializable types. Pass free-form values as JSON strings (see `src/run-view.ts`).
- Render times in UTC, so server and client markup match during hydration.
- The `/api` routes only read and are exactly as protected as the pages: the Worker checks no credential, so Access in front of the website keeps both private. Never add one that writes or starts a run. A route module imports server-only code (`cloudflare:workers`) only through its handlers' module (`src/server/api.ts`), and `run-data.ts` holds the shared reads, so no plain export of a server-function module pulls the token's client into the browser bundle.
- The board page shows a board and decides nothing. It reads the board branch without credentials (the repository must be public), all three files at the one tip it read. It refuses a `board.json` that is not `PLAN_REPO`'s board for that issue or lacks the factory's shape; a malformed `status.json` or `approval.json` is dropped with a warning. Keep `PLAN_REPO` in `src/plan-board.ts` equal to the factory's.

### Repository

- README.md's Configuration section lists every Actions secret and variable, Worker secret and binding, and what each becomes. When you add, rename or repurpose one, update that section, the binding's comment in `cloudflare.config.ts`, and the workflows that pass it, in the same change.
- Each value has one name, the same as Actions secret and Worker secret, prefixed by owner: `AI_GATEWAY_*` (the AI Gateway), `CLOUDFLARE_*` (the Workers' account), `CF_ACCESS_*` (Cloudflare Access), `FACTORY_*` (the factory). Name new values the same way, and never rename one between Actions and the Worker. The one exception: the GitHub App's shared organization secrets `CAPTAIN_ID` and `CAPTAIN_KEY`, which `deploy.yml` uploads as `FACTORY_APP_ID` and `FACTORY_APP_PRIVATE_KEY`.
- Pin GitHub Actions to full commit SHAs with a `# vX.Y.Z` comment. The organization rejects tag pins.
- Shared dependency versions live in `pnpm-workspace.yaml`'s `catalog:`; packages refer to them as `"catalog:"`.
- Keep `README.md` for humans: what the factory is, its rules in brief, how to run, deploy and configure it. How each agent works, and the repository files that configure it, go in `docs/agents/`; update the agent's page when you change what it does.
- Keep `README.md` about the project, not one organization's custom setup.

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
