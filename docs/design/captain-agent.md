# Spec: the captain, an assistant a writer can ask

Status: draft, for M3 direction 3. Decided on 2026-12-11: the only trigger is a mention of `@oxc-captain` (no `/captain` command); today's commands may later become `@oxc-captain <verb>` requests routed to skills (§9a). It replaces M3's §4 (a prose coordinator on the direction issue, `docs/design/self-development-m3.md`), which §9 here folds in; M3's §5 (budgets) stays its own concern (§9).

Every agent the factory has today has its goal set by its trigger: bump-deps upgrades, triage investigates a new issue, review reviews a pull request, plan plans a direction, build builds a task, rebase rebases a labeled pull request. Nothing takes a writer's request in their own words. The user's examples: "this pull request already merged and it caused a regression: investigate and create an issue", "please fix it", "find relevant issues", "is it already solved?". The captain is that agent: a writer mentions the App on an issue or pull request, and it answers there, doing what a maintainer's GitHub account would do for them, within a fixed list of actions.

Code references are to `main` at 34c7a64, under `apps/factory/src/` unless another path is given. The App's login is `oxc-captain[bot]` (`webhook.test.ts`), so the mention is `@oxc-captain`.

## 0. What a writer asks for

| Request                                            | What it needs                                                                  | Tier (§3)                                         |
| -------------------------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------- |
| "Is it already solved?"                            | read the issue, search commits, pull requests and issues, run the reproduction | Read                                              |
| "Find relevant issues."                            | search issues and pull requests, read them                                     | Read                                              |
| "Why is t03 like this?" (on a direction issue)     | read the board, `status.json`, the writers' comments                           | Read (M3 §4)                                      |
| "This merged PR regressed X; investigate, file it" | clone with history, reproduce, `git bisect`, open an issue                     | Read, then Safe write                             |
| "Please fix it."                                   | the above, then a change built and reviewed under the factory's checks         | Safe write (issue, triage), then Approving (tick) |
| "Plan this" / "re-plan with my comment"            | `plan: run` on the issue                                                       | Approving (tick)                                  |
| "Merge it" / "approve the board"                   | a writer's own `/merge` or `plan: approved`                                    | Writer's own (§3): the captain says what to do    |
| "Do anything"                                      | nothing outside §3's list; it answers what it cannot do                        | refused in the reply                              |

The captain never writes code into a branch. A change comes from the build agent, from a board (a bug's hand-off from triage, or `implement: run`), under the build's area, floor and policy checks and review's `mergeDecision()`. "Please fix it" is therefore an investigation, an issue, and a proposal the writer ticks.

## 1. Shape

**Recommendation: a new agent, `CaptainAgent extends QueuedSandboxAgent<CaptainTrigger>`, one per issue or pull request (`owner/repo#N`), with its own container class and `CaptainWorkflow`.**

- **One request, one run.** The run reads the request and its thread, runs one agent turn in a sandbox with typed read tools, and ends with a report: the answer and a list of proposed actions (§3). The Workflow validates each action, does the Safe writes, posts one reply that renders the Approving ones as boxes, and records the proposals in the agent, keyed by the reply's comment id.
- **A tick is a second run.** A writer's tick of a box in a captain reply (`issue_comment.edited` on the App's comment) is a `tick` trigger on the same agent; the run checks it (§4) and hands the action to the agent that owns it.
- **The queue.** `QueuedSandboxAgent`'s one active, one pending per issue; a request is `writer` authority (checked live before it takes or displaces the pending slot), a tick is too. A third request while one runs and one waits is answered with one fixed note, as plan's capped comments are.
- **Reuse, never a second path.** Every write past a comment goes through the agent that already does it: a triage investigation through `TriageAgent`'s trigger, a plan, an answer or an implement run through `PlanAgent`'s, a fix round through review's `/fix` hand-over, a close through the same `issues.update` the plan advance uses. The captain only routes a writer's checked decision to them.

Alternatives: a `reply` turn of each existing agent (M3 §4's shape, on plan only): cheaper for the direction issue, but "investigate this regression" belongs to no agent and would land on triage, whose run is shaped around a new issue. A general GitHub token in the sandbox (what "a normal account" would be): ruled out by the factory's first security rule, and nothing in §0 needs it.

## 2. Trigger

- **What counts.** `issue_comment.created` on an issue or pull request (and `pull_request_review_comment.created`, so a reply under a review thread works) whose body starts with `@oxc-captain` (`CAPTAIN_COMMAND`; `isCaptainCommand()`: the first word, case-insensitive, as `fixRequestText()` reads `/fix`), by a person (`isBot()` false). A mention later in a comment is a conversation between people and starts nothing.
- **Who.** The sender passes `hasWriteAccess` live, in the queue before the trigger is kept and again in the run's `load-request`, which reads the comment by id (`captainCommandProblem()`, modeled on `fixCommandProblem()` and `mergeCommandProblem()`): still on that issue, still starting with the command, its author the sender, the author a writer. The payload's body is never read. Anyone else gets nothing (recommended, §10 A): a reply would let an outsider make the App comment on demand.
- **Relay.** `relay.yml`'s `issue_comment` clause gains `contains(github.event.comment.body, '@oxc-captain')`, and `edited` on a comment by the App is already forwarded for plan's ticks only on `plan:` issues, so the tick clause widens to an edit of a comment whose body holds the captain's reply marker. `src/relay.test.ts` collects `CAPTAIN_COMMAND` by itself (`*_COMMAND`); the reply-tick event shape is added to its list.
- **Routing.** `POST /webhook` routes a captain command before triage's, review's and plan's routes, which skip it (`isCaptainCommand()`), so a captain request on a `plan:` issue is never read as an answer, and on a pull request is never a review.

## 3. Actions

The report holds `answer` (Markdown) and `actions`, each a tagged object from a fixed schema (`captainActionSchema`). An action outside it fails the report's schema, and the run continues the turn once with the schema error, as a build turn does (`afterImplementTurn()`'s `invalid`).

| Tier             | Action                                                                                                                                                                                                                    | Parameters, checked by the Workflow                                                                                                                                                                                              | Done by                                                                                                     |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Read             | `reply`                                                                                                                                                                                                                   | the answer                                                                                                                                                                                                                       | the reply comment, through `agentMarkdown()`                                                                |
| Safe write       | `open_issue`                                                                                                                                                                                                              | title, body, `related` (issue and pull request numbers in this repository, read live), labels only from the repository's existing classification labels (never `triage:`, `plan:`, `implement:`, `merge:`, `review:`, `rebase:`) | the Workflow, then a triage trigger for the new issue (the App's `opened` is a bot's, which no route reads) |
| Safe write       | `triage`                                                                                                                                                                                                                  | an open issue number                                                                                                                                                                                                             | a `TriageAgent` trigger, as `/triage` with the writer as its authority                                      |
| Safe write       | `cross_reference`                                                                                                                                                                                                         | one issue or pull request number, a one-line note                                                                                                                                                                                | a comment there, fixed prefix linking the reply                                                             |
| Approving (tick) | `plan_run`                                                                                                                                                                                                                | an open issue without a board under build                                                                                                                                                                                        | `PlanAgent`'s plan trigger, the ticker as labeler (§4)                                                      |
| Approving (tick) | `implement_run`                                                                                                                                                                                                           | an open issue the captain opened in this run or the writer named, with no board branch                                                                                                                                           | `PlanAgent`'s implement trigger, the ticker as approver (§4)                                                |
| Approving (tick) | `fix`                                                                                                                                                                                                                     | an open build pull request, the request text (shown in the box verbatim, through `inlineCode()`)                                                                                                                                 | review's `/fix` hand-over (`fix-request` advance)                                                           |
| Approving (tick) | `plan_answer`                                                                                                                                                                                                             | on a direction issue: answers by question id and letter, feedback by task id (M3 §4's proposal)                                                                                                                                  | an answer run with the stored answers                                                                       |
| Approving (tick) | `close`, `reopen`                                                                                                                                                                                                         | an issue (not a direction issue under build), a reason (`completed`, `not_planned`, `duplicate` of a number read live)                                                                                                           | the Workflow                                                                                                |
| Writer's own     | `/merge`, `merge: run`, `plan: approved`, `plan: stop`, `/review`                                                                                                                                                         | none: the reply says which label or comment to add and where                                                                                                                                                                     | the writer, under today's checks                                                                            |
| Never            | push, commit, edit or delete anyone's comment or file, merge, approve a review, change settings, permissions, secrets, workflows, branch protection, labels in the factory's namespaces, mention anyone, transfer or lock | —                                                                                                                                                                                                                                | not in the schema                                                                                           |

Why `/merge` and approval stay the writer's own: they are where a merge or a build is authorized (`personInstructsMerge()`, `checkLabeler()`), and a tick would be a third proof each of those checks must accept. §10 C offers ticks for them later.

Per run at most `MAX_CAPTAIN_ACTIONS` (recommended 5), at most one `open_issue` and one `cross_reference`; the rest are dropped with a note.

## 4. Ticks

- **The box.** Each Approving action is one line, `- [ ] <fixed phrase for the action> <its parameters through inlineCode()>`, under a marker naming the proposal id (`captainBoxMarker()`). The proposal is stored in `CaptainAgent` by reply comment id and proposal id when the reply is posted, never re-read from the comment's text.
- **Reading a tick.** As plan's (M2 §7a): which box was ticked comes from comparing `changes.body.from` with the new body by marker; the comment must be the App's own and a captain reply; the sender passes `hasWriteAccess` live in the queue and in the run. A tick by someone who cannot push is ignored, and the next render of the reply unticks it.
- **Handing it on.** The receiving agent's trigger carries `captain: { comment, proposal, ticker }`, and its own check (`checkLabeler()` for `plan_run` and `implement_run`, `fixCommandProblem()` for `fix`) accepts, in place of a label event or a comment, a live read: the reply comment by id is the App's, its box for that proposal is ticked now, `CaptainAgent` recorded that tick by that ticker (a Durable Object RPC, not the payload), and the ticker passes `hasWriteAccess`. `implement_run` keeps its other checks (issue unchanged since the tick, `changedAfterLabel()` against the tick's time).
- **Once.** A proposal applies once; the reply is re-rendered with the box ticked and `done` or the receiving agent's refusal in a fixed phrase.

## 5. The turn

- **Sandbox.** `prepare()` with `history: true` at the default branch's head, or the pull request's head on a pull request, so `git log`, `git blame` and `git bisect` work (§10 D: `history: true` is a full clone; a depth cap is the alternative). `run_command`, `write_file` (scratch only: nothing in the sandbox is ever committed by this agent), `fetch_url` with today's allowlist.
- **GitHub reads.** Typed tools the agent's Durable Object runs: `search_issues`, `read_issue`, `read_pull_request` (with its files and review comments), `read_commit`, `read_check_runs`, `read_job_log` (tail, truncated). Each uses an installation token scoped to the repository with `issues`, `pull_requests`, `contents`, `checks` and `actions` read only, created by `createScopedToken()` for the turn and revoked after it, never passed to the sandbox, a tool's output or storage. That is a third exception to "credentials stay in steps" (§10 B); the alternative is unauthenticated `fetch_url` to `api.github.com`, which Workers' shared egress makes rate-limited at random.
- **Context.** The request (the comment's text after the command) is the only instruction, in `<request>`. The issue or pull request, its comments (writers' and others'), the earlier captain exchanges on the thread, and every tool result are data, in the wrapper tags `WRAPPED_TAGS` names, and `escapeWrapperTags()` applies.
- **Follow-ups.** Each request starts a fresh conversation (the factory's rule), and the prompt shows the thread's last `MAX_CAPTAIN_HISTORY` (recommended 5) requests and replies as data, so "and is #123 related?" reads as a follow-up. GitHub's issue comments have no threads; the reply quotes the request's first line and links it. Under a review comment it replies in that thread.
- **Skill.** `.agents/skills/captain/SKILL.md`, read through the API at the default head (`readSkillAt()`), never from the sandbox: what to investigate first, how this repository reproduces a bug, when to open an issue rather than answer. `prompt.ts` holds only the rules for every repository (§6).
- **Limits.** A tool-step budget (recommended 60) and `CAPTAIN_STEP_MS` (recommended 30 minutes) per turn; one continuation on a turn that ran out of steps, as the build's. Models from `resolveModels()` as agent `captain` (`.agents/models.json`), `DEFAULT_MODELS` until data says otherwise.
- **Caps.** Per writer `MAX_CAPTAIN_PER_DAY` (recommended 20) and per repository 100 a day, counted in a per-repository Durable Object (the rebase queue's shape) before a trigger is kept; past the cap, one fixed note per writer per day.

## 6. Prompt injection

The captain reads text anyone can write (issues, comments, pull request bodies, code, logs, pages). The protection is structural, as for triage and review:

- **One instruction channel.** Only the triggering writer's comment, re-read by id, is a request. Everything else is data in tags, and the system prompt says so. A comment by someone else asking the captain to do something is reported in the answer, never done.
- **No credentials in the turn.** The sandbox and the tools hold no token; the read tools' token is read-only and lives in the Durable Object.
- **Typed actions.** The agent proposes; the Workflow does every write, only from §3's schema, with every number and state read live (an issue still open, a pull request still a build pull request, a label in the repository's set). No free-form API call exists to be steered into.
- **Text out.** Every byte the agent writes reaches GitHub through `markdown.ts` (`agentMarkdown()`, `neutralizeTitle()`, `inlineCode()`), so it mentions no one, forges no marker, closes nothing by keyword.
- **A person decides what costs.** Anything that starts a build, plans, closes or answers a board waits for a writer's tick on the exact parameters shown.
- **Caps** bound what a steered turn can spend or post (§5).

Residual risk: a turn steered by data into a plausible proposal (a misleading issue, a `/fix` request that sounds right, an `implement_run` whose issue the captain wrote from a poisoned page). The tick bounds it the way #137 q2 bounded a bug board's approval: a writer reads the exact action before it happens, and everything after it runs under the build's and review's checks unchanged. Safe writes can be steered too: an issue whose text an outsider shaped. They are an issue and a comment, the same as an outsider filing one, and triage treats the new issue's text as untrusted.

## 7. Reuse and new code

- New: `captain/webhook.ts` (`route()`, `CAPTAIN_COMMAND`, `isCaptainCommand()`, the reply-tick route), `captain/command.ts` (`captainCommandProblem()`), `captain/agent.ts`, `captain/workflow.ts`, `captain/actions.ts` (the schema and the pure checks), `captain/report.ts` (the reply and its boxes), `captain/prompt.ts`, `captain/tools.ts` (the read tools), the daily-cap Durable Object.
- Changed: `index.ts` (routing), `cloudflare.config.ts` (bindings, container, `CAPTAIN_WORKFLOW`), `relay.yml`, the receiving checks (§4: `plan/direction.ts`'s `checkLabeler()`, `plan/workflow.ts`'s load-implement, `fix-command.ts`), `github.ts` (the scoped token's permissions).
- Workflow steps: load-request → check-cap → reset-conversation → prepare → read-skill → read-thread → answer (`step.prompt`) → (answer-continue) → check-actions → do-actions (each Safe write its own step, so a retry finds its own write by marker) → reply → record-proposals → cleanup. A tick run: load-tick → hand-on → re-render.
- Docs: `docs/agents/captain.md`, a line in `docs/agents/README.md`, the README's agent list and Configuration (the new bindings), and AGENTS.md's code map and a `### captain` rules section.
- Website: an entry in `apps/website/src/agents.ts`.
- Tests: unit tests for `isCaptainCommand()`, `captainCommandProblem()`, the action checks and the reply's rendering; `relay.test.ts`; a Workers-runtime test that drives a signed `@oxc-captain` comment through a run that opens an issue and starts triage, and a tick that starts an implement run (`src/workers-test/workflows/`).

## 8. Security

As M2 §6 and M3 §7, plus: the captain holds no credential in its sandbox or tools; its read token is read-only, per turn, in the Durable Object; a request counts only from a writer checked live, read by comment id; a tick only from a writer checked live, on the App's own reply, against the proposal stored by the factory; the receiving agent re-checks everything it checks today, with the tick as the one new proof, read live.

## 9. Relation to M3

- **§4 folds in.** On a direction issue the captain is M3 §4's coordinator: its answer reads the board and status, and `plan_answer` is §4's one-tick proposal, applied as an answer run. §4's own trigger (any writer comment on a `plan:` issue that mentions no one) is dropped: the captain answers only when asked, so writers talking to each other on a board cost nothing.
- **§5 stays separate.** Board budgets count build, review and planner work on a board; captain turns are not board work and are capped by §5 here (per writer, per repository, per day). A captain turn's tokens are logged with `turn-end` like any agent's. §5 becomes its own direction (§11, direction 5), still after #155.

## 9a. Later: commands as skills

Decided direction, out of scope here: today's commands (`/review`, `/fix`, `/merge`, `/triage`) may become `@oxc-captain <verb> …`, each routed to a skill the repository owns. This spec shapes the request path so that move adds entries rather than a second path:

- **Routing.** `load-request` reduces a request to a `CaptainRoute`: a skill path and the actions that skill may propose (`captain/route.ts`, pure). Today there is one route, the default: `.agents/skills/captain/SKILL.md` with §3's list. A later route is a verb (the request's second word, from a fixed list in code, never chosen by the model) mapped to `.agents/skills/captain/<verb>/SKILL.md` and a narrower action list. The skill says how; the route's list says what the Workflow will do, so a skill cannot widen it.
- **What a migrated command keeps.** The live write-access check in the queue and again in the run; the comment re-read by id, never the payload; and that command's own rules, unchanged and in the same code: `/merge`'s `mergeCommandProblem()` and review's `personInstructsMerge()` and merge gate, `/fix`'s `fixCommandProblem()` and the scheduler's rounds, `/review`'s run on the reviewed head, `/triage`'s rerun check. The captain only replaces how the request is recognized; the receiving agent still decides.
- **Not here.** Which commands move, whether the slash forms stay as aliases, and the relay and `relay.test.ts` changes that would follow.

## 10. Open questions

Decided on 2026-12-11: the trigger is a mention of `@oxc-captain` only, no `/captain` command; commands may later move to `@oxc-captain <verb>` with skills (§9a).

A. Who may ask: writers only, others get nothing (recommended); or anyone, writers' requests run and others get a fixed reply ("only someone who can push can ask the captain")?

B. GitHub reads in the turn: typed read tools on a per-turn read-only token in the Durable Object, a third exception to the credential rule (recommended); or unauthenticated `fetch_url` to `api.github.com` only, keeping the rule as it is, at the cost of random rate limits; or only what the run reads in steps before the turn (no search)?

C. Approving tier: ticks for `plan_run`, `implement_run`, `fix`, `plan_answer`, `close`/`reopen`, with `/merge` and `plan: approved` the writer's own (recommended); or no ticks at first, every non-Safe action written as the label or comment for the writer to add (no change to any receiving check); or ticks for `/merge` and board approval too?

D. History for regressions: a full clone (`history: true`) on every run (recommended, simplest, bisect always works); or the default depth of 50 with a `fetch_history` tool that deepens to a bound?

E. Sandbox on every run: always prepare one (recommended; "only `prepare()` starts the sandbox" holds, and a snapshot keeps it to a minute or two); or a two-phase run where the model first decides whether it needs one?

F. Follow-ups: a fresh conversation per request with the thread's last 5 exchanges as data (recommended); or one conversation per thread kept across requests (breaks the factory's fresh-run rule)?

G. "Please fix it": open an issue and start triage, whose confirmed bug becomes a bug board a writer approves (recommended, no new path); or open the issue and propose `implement_run` at once (faster, a person's tick in place of triage's confirmation)?

H. Caps: 20 requests per writer and 100 per repository a day, 5 actions per run (recommended); or no caps until the logs show use?

I. Order (§11): as below (recommended); or the captain's read-only tier alone first, shipped as one session direction, before any write?

## 11. Order of work

Code that decides who may act, the relay and the receiving agents' authority checks goes to sessions (a person merges it all); the rest is filed as factory directions. Areas do not overlap.

| #   | Direction                                                                          | Built by | Area                                                                                                                                                                  | Gate                                                           |
| --- | ---------------------------------------------------------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| 1   | Trigger and authority: the command, its live check, the relay, routing, daily caps | session  | `captain/{webhook,command}.ts`, the cap Durable Object, `index.ts`, `relay.yml`, `relay.test.ts`, `cloudflare.config.ts`, `github.ts` (read token)                    | after §10 is answered                                          |
| 2   | The Read tier: agent, Workflow, read tools, prompt, skill, reply                   | factory  | `captain/{agent,workflow,tools,prompt,report}.ts` (+tests), `.agents/skills/captain/SKILL.md`, `docs/agents/captain.md`, `apps/website/src/agents.ts`, a workers-test | after 1 merges                                                 |
| 3   | Safe writes: `open_issue`, `triage`, `cross_reference`                             | factory  | `captain/actions.ts` (+tests), `captain/workflow.ts`'s action steps                                                                                                   | after 2                                                        |
| 4   | Ticks: the box, the tick route, the receiving checks                               | session  | `captain/report.ts`'s boxes, the tick route in `captain/webhook.ts`, `plan/direction.ts`, `plan/workflow.ts` (load-implement), `fix-command.ts`, `relay.yml`          | after 3; M3 direction 1 merged (it touches `plan/workflow.ts`) |
| 5   | M3 §5, budgets                                                                     | factory  | as M3 §9's direction 3, minus `plan/reply.ts`                                                                                                                         | after #155, as before                                          |

Done when: a writer's `@oxc-captain is #N already solved?` gets a reply citing the commit or pull request; a regression request opens an issue naming the bisected commit and starts its triage; a tick of `implement_run` starts an implement run on that issue; an outsider's mention, a tick by someone who cannot push, and an issue body that asks the captain to close something each do nothing, with tests.
