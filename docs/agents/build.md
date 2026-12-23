# build

Build builds one task of an approved plan board ([plan](plan.md), [spec](../design/self-development-m2.md)). Nothing outside the factory starts it. The plan agent's scheduler starts a build when the dependencies of a task are merged. It starts a fix round when a pull request needs one.

For each attempt:

1. It reads the board from its branch and checks it again. These must all hold. The board is still approved at the same commit. It passes its checks against the default branch's [policy](policy.md). The factory builds the task, not a person. The board's build status (`status.json`) names this attempt as the task's current one. If any of these fails, the attempt stops, and the scheduler decides what happens next.
2. It clones the head of the default branch. It reads the policy and its skills from the default branch through the GitHub API, never from its sandbox: the core skill, [`.agents/skills/build/SKILL.md`](../../.agents/skills/build/SKILL.md), which goes whole into its prompt, and the extras it may load with `activate_skill`. An invalid policy fails the attempt. A repository with no build skill gets the factory's default; a build skill that is there but unusable fails the attempt. A bump task also reads [`.agents/skills/bump-deps/SKILL.md`](../../.agents/skills/bump-deps/SKILL.md) there, and the factory ships no default for that one. It reads the repository's `AGENTS.md` files at the same commit, and gives each one to the agent as it opens the files that one covers ([guides](../adding-agents.md#the-repositorys-agentsmd-files)).
3. The factory compares the board's base with the cloned head, so the prompt can list what merged since the plan. The agent builds the task. See [The build turn](#the-build-turn).
4. The factory checks the change. See [The factory's checks](#the-factorys-checks).
5. The agent reviews its own change and fixes what a reviewer would block on. See [The self-review turn](#the-self-review-turn).
6. It commits the change on the cloned commit, to `factory/build-<issue>-<task id>`. It opens or updates a pull request from it, after it checks the approval again. Someone else's commit or pull request on the branch fails the attempt. The factory never moves the branch over it. The title is the task's own, fitted into the repository's `pull_request.title_pattern` when it sets one: a title that already matches the pattern is used as it is, else the pattern's literal prefix goes before it. The description has these parts, in this order:
   - links to the task's brief and the approved board;
   - the agent's summary: why the change exists, how the behavior differs before and after, and its risks, including what it could not check in the sandbox;
   - a warning when the change touches files that run in CI or at deploy;
   - the lines the repository's `pull_request.body_lines` requires, as written, such as a closing keyword or an AI disclosure;
   - one line on what the factory verified.

   It lists no files or tests, and it does not repeat the brief: the review agent reads the approved task from the board. It says `Part of #<number>`, so the issue's timeline lists it. Only the board's last task's pull request ends with `Closes #<number>`. The scheduler adds that line once the task is the last, and takes it off every other open one. A fix round rewrites the body with the line kept, and its merge closes the issue.

7. It asks the [review](review.md) agent to review the pull request, records how the attempt ended, and has the scheduler advance the board.

A draft task's attempt goes differently after step 3. See [Drafts](#drafts).

A failed attempt is retried once, from the newest head of the default branch. A second failure marks the task failed. A writer's `plan: approved` on the issue resumes it with one more attempt.

## The build turn

The agent gets these as its task:

- the task's brief, done conditions and file area, with the plan's summary for context;
- the recorded answers of the detail questions whose `tasks` name the task (`answersForTask()`), and of any detail question that names no tasks at all (one planned before questions named tasks). That one is shown to every task, because its answer is recorded as a patch that no other build would see. They come after the brief, as data, with the rule that an answer wins over the brief where they differ. A fix round shows them too. A writer ticked them after the plan, and the factory recorded them in a patch with no re-plan (see [plan](plan.md)). So the planner writes a brief that follows the question as `per qN`, and does not bake its recommendation in.

On an `implement: run` board ([plan](plan.md#implement-run)), the task is the issue's own title and body, and its area is every path. On a bug hand-off's board ([plan](plan.md#bugs)), the brief is the bug's title and the triage agent's investigation, and the area is every path too. On a bump board ([plan](plan.md#the-weekly-dependency-upgrade)), the task is the week's dependency upgrade, and its area is every path as well. The one task of any of these boards gets the largest step budget, since no planner sized it.

**What merged since the board was planned.** A task built long after its board was planned must not redo work that already landed. So the prompt shows the diff since the board's base, in the task's area, before the task:

- the two commit shas: the commit the board was planned at (`base_sha`), and the commit this run cloned, so the implementer can read the range itself;
- how many commits the compare lists between them, and the changed paths in the task's area, at most 50 of them, in a `<base-diff>` block. The paths are data, wrapped as the rest of the board's text is, so none of them can widen the area or add a done condition;
- beside a path that one of this board's own pull requests changed, the factory's mark of which: `(already changed by this board's pull request #12)`. A sibling's work is not this task's.

The list is shown only when the factory knows it is whole. It is incomplete, and the prompt then shows no list and says so, in these cases:

- GitHub refused the compare (404 or 422: the base is gone, or shares no history with the head);
- GitHub cut the file list at its cap, or the compare's status is not `ahead` or `identical`;
- a sibling pull request's own file list was cut at GitHub's limit, so a path of the board's own may be missing from the marks.
- the task's area holds more than the 50 changed paths the list allows, so any list the prompt could show would be a cut one;

The prompt then asks the implementer to read the code and the area's recent history instead. So a task whose part may already be merged is never taken for done from a list that misses it.

A first attempt and a conflict's round read the diff, since both build on the default branch's head. A review's or a writer's fix round works on the pull request, so its prompt is unchanged. An implementer that finds the work already there reports `already_done` (see [Already on the default branch](#already-on-the-default-branch)).

**Time and steps.** The agent has two hours. It has a budget of tool steps by the task's size: 100 for S, 175 for M, 250 for L and for a shortcut's task (an `implement: run`, a bug's or the week's upgrade), 80 for the turn that fixes `vp run ready`, and 60 for the self-review turn. A bump task's first turn gets three hours instead, and the largest budget (`BUMP_STEP_BUDGET` in `src/build/budget.ts`). A fix round for review findings or a writer's `/fix` changes a change already built, so its budget is smaller: 50, 80 and 120. A conflict's round rebuilds the task on the new default branch, so it keeps the build's budget. The prompt states the budget.

**Continuations.** When the agent runs out of steps, it can only return its report. There are two cases that lead to a continuation:

- The report says that it did not build the task.
- The model ends a turn with text alone and no report.

In both cases, the factory goes by its own records and never by the model's text. It has the agent continue in the same conversation and sandbox with a fresh budget. It does this at most twice, within the time limit of the phase (two hours for a build, one for a fix round).

**Text-only answers.** The models on Workers AI can answer with text alone, even when the turn requires a tool call. The factory then asks the model again in the same turn, up to twice, with a note that a tool call is required. So the turn goes on. A model that still ends a turn with text alone has not failed a call, so its fallback never answers. Once a turn of the phase ended this way, its continuations run on the fallback model first (GLM-5.3, then DeepSeek). So does the turn that fixes `vp run ready`. The factory does not ask the same model again in the same conversation.

**Running out.** When the last continuation runs out of steps too, the attempt fails without a retry, since a retry would start over. The task is likely too big for one build. A writer splits it with task feedback, or builds it.

**Reports that miss the schema.** A report that does not match the report's schema is no report either. The turn continues with a note that its report missed the schema. The note names the fields the schema refused, as the schema itself names them, and never a value from the report. The continuation runs on the fallback model first, as after a turn with text alone. If it ran out of steps, it continues as a turn that ran out.

**Other short turns.** When the turns fell short in another way (one ended without a report), the attempt fails and is retried.

**Refusals.** A report can say that the task cannot be built as approved, within its budget. This fails the attempt without a retry, but only when the refusal is credible. These two must hold:

- By the factory's own count, the turns of the implement phase made at least two model calls in all before their reports. The turn that fixes `vp run ready` counts its own calls.
- The reason has at least 20 characters.

A refusal after almost no work, or with an empty or placeholder reason, counts as a turn that ended without a report. So it continues, and if the turns keep falling short, the attempt is retried. The same holds for the turn that fixes `vp run ready`: a refusal there that is not credible leaves the change to be checked as it stands.

**Transient errors.** The model API can cut off a turn with a transient error: a rate limit, a timeout or a server error, a stalled stream, or an interrupted turn. Then the turn resumes in the same conversation and sandbox. It resumes after a wait of one minute, then five. It resumes at most twice. It gets the steps that its budget has left. It resumes only while the time limit of the phase leaves at least ten minutes. So it spends neither a continuation nor the attempt. Any other model error, or a third transient one, fails the attempt as before.

**A lost sandbox.** An agent tool can find the sandbox gone during a turn (the container stopped). The factory records it. When the turn ends, the attempt fails with a retry. This holds whatever the report says or the turn's error is, and the turn does not resume. The workspace is lost, and only a new sandbox can go on. So the loss of the sandbox is never the implementer's refusal. In a fix round, another round follows while rounds are left.

## The factory's checks

The factory checks the change in these ways:

- Every changed path is within the task's area. A pattern that ends in `/` admits what is inside that directory.
- There is no symbolic link.
- Nothing is under `.github/`, `.vite-hooks/`, or `.agents/` (other than the skills in `.agents/skills/`), or under the policy's `triage_forbidden`.
- There is no `.npmrc`, `.pnpmfile.*`, `package.yaml`, `package.yml` or `package.json5`.
- The change does not touch the package manager's settings. The factory reads the old content from GitHub.
  - In `pnpm-workspace.yaml`, only `catalog` and `catalogs` entries may change, each to a registry version. So `minimumReleaseAge*`, `allowBuilds`, `overrides`, `patchedDependencies`, `packages` and the rest stay as they are.
  - In a `package.json`, its `pnpm`, `packageManager`, `devEngines`, `overrides`, `resolutions`, `dependenciesMeta` and `workspaces` stay as they are.
- On an `implement: run` board or a bug board, nothing under `.agents/` at all changes. No `package.json`, pnpm file, `.npmrc`, `.pnpmfile.*` or build config changes either.

A change that fails these checks is discarded, and the attempt is not retried.

Then the factory runs the repository's full check: `checks.full` in its [config](environments.md), `vp run ready` with a 30-minute limit when the file sets none. If only that fails, the agent gets one more turn to fix it. In a fix round, the factory runs `checks.fix` instead, when that applies: the default, `vp run ready:changed`, only when the repository's root `package.json` defines that script, and a command the config sets as it is. It moves HEAD to the commit the round's change is made on first (keeping the files), so the whole change is uncommitted for tools that check only what changed. The repository's own required check, the full `vp run ready` in CI here, still gates the merge. In this repository, `ready:changed` runs the tests with Vitest's `--changed`, and the Workers-runtime group whole unless only Markdown changed. A docs-only round's gate took 9 seconds instead of about 5 minutes.

When those checks pass, the agent reviews its own change once before the pull request. See [The self-review turn](#the-self-review-turn).

## The self-review turn

The agent built the task, and the factory's checks passed. Before the pull request opens, the agent reads its own change as the [review](review.md) agent would, and fixes what a reviewer would block on. So a finding that a reviewer would make costs no review run and no fix round.

The turn is a fresh conversation in the same sandbox. It runs on the build agent's models (`BUILD_MODELS`). It is never the implementer's conversation, and it starts no second sandbox. It reads the review agent's skills, [`.agents/skills/review/SKILL.md`](../../.agents/skills/review/SKILL.md) and the extras it may load with `activate_skill`, from the default branch through the GitHub API, at the commit the build cloned. The skills are data, as the build skill is. A repository with no review skill gets the factory's default.

It fixes only what blocks a merge, and only within the task's area. It has its own budget: 60 tool steps, and 45 minutes. It runs only when the time limit of the phase leaves at least 30 minutes for it and for the `vp run ready` after it. A phase with less skips it, and the run logs that. A draft task skips it too.

What the turn leaves goes through the same checks again: the area, the floor and the policy, the package manager's settings, and `vp run ready`. A fix that fails them is not committed. The factory kept the change it verified before the turn, and it opens the pull request with that change. The run logs `self-review` with `kept: true`. The pull request then shows the summary the change was verified with. A fix that passes goes as it is, with the turn's summary. If the review skill is there but unusable, the turn is skipped, and the run logs that.

The turn records no verdict. Only the review agent's verdict on the head of the pull request readies a task. So a self-review's approval counts for nothing at merge, and the review agent reviews the pull request as it does any other.

Its cost is the turn's steps, its sandbox time, the `vp run ready` after it, and the verified change read into the run's own state before the turn, so the run can keep it. The builds comment shows the step as reviewing its own change.

## Already on the default branch

The default branch may already hold the task's work: a sibling task's merge can do it, or a person's own pull request. A run then ends `already-on-main`, in one of two ways:

- **Its own change is already there.** The run commits its change on the cloned commit. When that tree leaves the default branch's tree as it is, the default branch holds exactly that change, and the run opens no pull request. A run that read no list since the board's base cannot name the commits that cover the task, so it fails as it did before this check existed.
- **The implementer reported it.** The implementer ends its turn with `implemented: false` and `already_done`, which holds the paths on the default branch that show the done conditions hold, and one line why. The claim alone is never trusted: the factory checks it, and every one of these must hold.
  - The list since the board's base is complete, so it misses no merged part of the task.
  - The board is a planned one. An `implement: run` board and a bug board are a shortcut's (`source`), and no planner named what their task changes.
  - The task's `changes` is not empty, and each entry matches a path in the list, as written or as a path ending `/<entry>`. A file the task creates is not on the default branch, so the task is not done.
  - The claim cites at least one path, each is in the list, and none is a path this board's own tasks changed. A sibling's work is not this task's.

A claim that passes ends the run `already-on-main`, and the run opens no pull request. A claim that fails ends the run as a failure that no retry can change. The builds comment shows the check it failed in a fixed phrase, with the claim's why-line and the paths it cited, both as data.

**What happens next.** The scheduler closes a task that ended `already-on-main` as merged, with no pull request, and records the commits since the board's base that touched the paths which show it (at most ten). Its dependencies start as after any merge (see [plan](plan.md#what-the-advance-reads-of-the-default-branch)). A claim that failed sends the task to a person instead: the status comment shows one close-out box for it, `already on the default branch`, and one tick from someone who can push closes the task out as merged, with no pull request. A writer's `/fix` restarts the task on its pull request instead, and the claim goes.

**A conflict's round.** A round that rebuilds a task on the default branch after a conflict can end this way too. Its pull request is then no longer needed, so the factory closes it: one comment names the commits since the board's base that cover the task, then the close follows. The comment carries a marker, so a retried step writes it once. The pull request is read again first, so one that merged or closed since is left alone. This is best effort: the task is done either way, and a person can close the pull request.

## Progress on the issue

The direction issue has one builds comment. Every run of every task edits it as it goes. It has a section for each task that has run. In a section, there is a line for each attempt and fix round. It shows the newest five. It shows fewer when the comment would pass GitHub's size limit, and it counts the older ones. A line shows:

- when the run started;
- the step it is in (preparing the sandbox, implementing, verifying, fixing what `vp run ready` reported, reviewing its own change, opening the pull request), and since when;
- the time so far.

When a run ends, its line shows the pull request it opened or pushed to, that the default branch already holds the change (with the commits that cover it), or why it failed. These are the reasons it can show:

- the agent's own reason, when it said the task cannot be built. It is on one line, cut to 300 characters, as inline code so nothing in it renders;
- that its `already_done` claim did not hold: the check it failed, its why-line and the paths it cited;
- that it kept running out of steps;
- that the model kept ending its turns without a report;
- that the model kept refusing the task without enough work or a real reason;
- the check that refused the change: the area check with the paths outside the area, a path the factory never commits, a fast-path board's path outside `triage.fast_path_paths`, an assignee the issue got during the build, another pull request that closes the issue, or `vp run ready` failing with its exit code or running out of time;
- the step it failed or timed out in. For a model turn, it also shows the cause, such as the model API's status, or the model ending its turn without a report.

Beside that reason, the line holds only the factory's own phrases, times, numbers, the task's title and the paths it checked. It never holds an error's text or a command's output. The full log is on the [website](../../README.md#running-and-inspecting). Each line links to it when the Worker's `WEBSITE_URL` is set. The status comment's state cell links the builds comment for each task it shows. For a task built before the builds comment existed, it links that task's own progress comment.

The writes are best effort. A failed write is logged (`progress-write-failed`) and never fails or retries the build. A run that stops before it starts preparing (superseded, or refused when it reads the board) adds no line. A task of a re-planned board starts its lines afresh in the same comment. The comment shows only the runs of the approved revision.

Each write reads the runs of every task from their build agents. It reads them again after it writes. If another task's run recorded in the meantime, it writes once more. So the last writer leaves the comment current. When two runs create the comment at the same time, the newer comment is deleted and both edit the older one. When a task's run first writes the comment (or finds one its agent did not know), it asks the scheduler to show the status comment again. So the link appears while the run is going.

## Bugs

A bug board's task comes from the triage agent's investigation of a bug it confirmed and reproduced. The brief is the bug's title, and its summary, reproduction, root cause and the files it names ([plan](plan.md#bugs)). The area is every path. So the build checks it as it checks an `implement: run` board. It refuses the floor, the policy's `triage_forbidden`, and the files that run in CI or at deploy time. A bug board waits for a writer's `plan: approved`, unless the repository opts into the [bug fast path](triage.md#the-bug-fast-path): then the hand-off approves the board it writes, and this agent starts with no writer in between. A person merges the pull request, unless the policy lists every path it changes under `auto_merge["planned-task"]`, as for any planned task.

A board the bug hand-off approved is a fast-path board. Its build checks the fast path's rules once more in the pull-request step: the paths from the config the run read when it started, and the issue live from GitHub. So a person who took the issue while the build worked stops the pull request. Turning `triage.fast_path` off does not stop a board already approved.

- Its change must lie in `triage.fast_path_paths`, when the repository sets them. A path outside them fails the attempt (`fast-path-paths`), and the run logs `build-fast-path-paths` with the paths. A repository without the key has no such limit.
- A run that would open a new pull request reads the issue again. A closed issue ends the run `superseded`. An assignee added meanwhile fails it (`assigned`): the fix is that person's. Another open pull request whose body closes the issue fails it too (`closing-pr`): the work is already under way, so the factory opens no competing pull request. Each refusal logs `build-refused` with the step it happened in.
- A fix round skips the issue reads: its pull request is already open, so an assignee added during its review does not fail the round. It runs the path check as any round does.

For a failed check, the builds comment shows the reason in the factory's own words ([progress](#progress-on-the-issue)), and the task waits for a person. Adding `plan: approved` again gives a failed first build one more attempt under the same rules. A fix round that fails the path check leaves its pull request open, and the label does not restart it while it is open. A closed issue's run shows as superseded, and nothing more starts.

## Bump tasks

A bump board's task is the weekly dependency upgrade ([bump-deps](bump-deps.md)). Its `source` is `bump`, its brief sends the builder to the repository's [bump-deps skill](../../.agents/skills/bump-deps/SKILL.md), and its area is every path.

The task builds as any other, with these differences:

- The prompt pastes the bump-deps skill beside the build skill, read at the cloned head through the API as the build skill is.
- Its first implement turn gets the largest step budget and three hours (`BUMP_STEP_BUDGET`, `BUMP_STEP_MS`), since the upgrade moves many versions and fixes what breaks.
- The factory checks the change against the upgrade's own rules instead of a planned task's (`bumpChangeRefusal()` in `src/build/bump.ts`). It refuses the floor (`bumpDepsForbidden()`: `.agents/`, `.vite-hooks/`, `.npmrc`, `.pnpmfile.*`, patch files, the YAML and JSON5 project manifests, and every path `patchedDependencies` names), a manifest change that is not a registry version, and anything under `.github/` but an existing action's re-pin whose tag resolves to its commit. A refused change ends the task as `needs-person` (`bump-change-rejected`), and the attempt is not retried.
- Its pull request shows the upgrade report the implement turn wrote (`upgraded`, `skipped`, `codeChanges`) beside the summary, and a fix round keeps it current.

The board has one task, `t01`, and its approval is the factory's own hand-off, so it starts as soon as the approval is recorded. Its pull request merges under the policy's `auto_merge["bump-deps"]` list rather than `auto_merge["planned-task"]` (see [review](review.md#when-the-factory-merges)).

## Drafts

A task whose area lies within `.github/` is a draft (`build: "draft"` on the board, see [plan](plan.md)). The factory never commits or pushes under `.github/`. A workflow on a pushed branch runs with the repository's secrets before anyone reviews it. So the agent builds the task in its sandbox as usual, and then:

1. The factory stages the change as one tree, and checks that tree:
   - every path is within the task's area and inside `.github/` as written;
   - there is no symbolic link;
   - there is no file that git shows as binary (deleted ones too);
   - nothing is named by the policy's `triage_forbidden`;
   - no text starts like one of the factory's comment markers, since the diff is shown exactly as it is.

   `vp run ready` does not run, since it runs no workflow. The prompt asks the agent to check the syntax of the files itself.

2. It checks the approval again. It posts the diff of that tree in the task's draft comment on the issue. The diff is `git diff` against the cloned commit, verbatim in a code block, so it applies as shown. The comment also has the agent's summary, the run and the approved revision. A later attempt edits the same comment. A diff too long for a comment fails the attempt without a retry.
3. The task's state becomes `drafted`. The status comment links the diff and shows the task's done box. Someone who can push reviews the diff, applies it (`git apply`) in a pull request of their own, and ticks the box once that is merged. GitHub shows who edited a comment. Apply only a revision that the factory wrote.

A draft has no pull request, so it gets no review and no fix round. It skips the self-review too.

## Fix rounds

The scheduler starts a fix round, at most two per attempt, in these cases:

- The review requests changes.
- The pull request conflicts with the default branch.
- Someone who can push comments `/fix <text>` on the pull request.

A `/fix` is a request, not a start. The [review](review.md) agent hands it to the plan agent. The scheduler reads the comment again live, by id. It grants a round only when the approved board's `status.json` names that pull request for a factory-built task with rounds left, in `in-review` or `ready`. It also grants a round for a `needs-person` task whose pull request is still open and holds only the factory's commits. The factory checks the author's write access live, never from the webhook payload. So a comment that was deleted or edited away, or that a bot or someone who cannot push wrote, starts nothing.

- **After a review,** the agent gets the review's summary, its blocking findings (every finding when none blocks) and its suggestions. They come from what the review agent recorded on that commit, never from comments. The agent commits on top of the head of the pull request.
  - It also gets its own report of the round that produced that head: the summary it returned, as the build agent recorded it when its pull-request step pushed that commit. It never gets the pull request's body, which a writer can edit.
  - From the second round on, it also gets the earlier round's findings, with how the review judged each one (resolved or still open) and why.
  - Every piece is capped as the review's findings are, and wrapped as data in a tag that the factory's compaction already names (`<review>` for the review and the earlier round, `<body>` for the implementer's report). So none of it can close its wrapper, widen the task's area or add a done condition.
  - The suggestions come after the blocking findings, marked optional. A round whose review blocks still sees what the review only suggested, and says in its summary what it left.
- **After a conflict,** the agent rebuilds the task on the head of the default branch. It fetches the old head, to read its change from. A round that finds the default branch already holds the task ends `already-on-main`, and the factory closes its pull request (see [Already on the default branch](#already-on-the-default-branch)).
- **After a `/fix`,** the agent gets the comment's request, read again by its id. It commits on top of the head of the pull request. The text is the writer's own words. It is wrapped as data in the prompt, like a review's findings, and is never instructions. It cannot widen the task's area or change the rules the agent works by. When a review's or a conflict's round and a `/fix` both want the same round, the review's or conflict's round wins.

A round checks its change like a build. It checks the area and policy again on every path that the pull request then changes. The branch moves only from the head that the round started from. A commit that a formatter bot made through the API, one the repository lists in `formatter_bots`, is tolerated on the branch beside the factory's own, so a formatter's push does not refuse a fix round on a build or bump-deps branch. A person's commit still does: the round waits for a person.

**Failed rounds.** A review's or a conflict's round can fail in a way that a retry may change: a model or sandbox failure, a turn without a report, or a round that is superseded. Another round follows when all of these hold: rounds are left, the pull request still needs one, and the round did not move its branch before it failed. When a round fails in another way, or a writer's round fails, or the cap is reached, the task needs a person. The pull request stays open with its last review.

**A writer's `/fix` on a task that needs a person.** It still starts a round while rounds are left, its pull request is open, and its branch holds only the factory's commits. Otherwise the factory answers on the pull request, in a fixed phrase, and says why it starts nothing. The reasons are:

- the task has used its fix rounds;
- the task's pull request is no longer open;
- someone else committed to its branch;
- no task's status names the pull request;
- a person builds the task or applies a draft;
- a round is already running;
- the board is not building;
- the comment was deleted or edited away, or its author cannot push.

**A `/fix` that waits.** The scheduler can grant a `/fix` while three tasks of the board already build or fix. Then it waits in the board's `status.json`. It starts when a slot frees. First, the factory reads its comment and its author's write access again. The factory drops it and answers on the pull request if, in the meantime, one of these happens:

- the pull request closes;
- someone else commits to its branch;
- its head moves;
- its rounds are used, or the board stops.

The factory drops it without an answer if one of these happens:

- the comment is deleted or edited;
- a review's or a conflict's round takes the task;
- the task merges.

A newer `/fix` on the same pull request replaces it.

The round's push is reviewed as usual, and merges as any round does ([Merging](#merging)). A person merges it, unless the repository's policy lets the review agent merge it. A writer's `/fix` lowers no check.

## Merging

A person merges a planned task's pull request, unless the repository's policy lists every path it changes under `auto_merge["planned-task"]`. In that case, the review agent may merge it, under the factory's floors and the policy. This holds while the task is still on the approved board and every path is within its area (see [review](review.md)). This repository lists `README.md`, every `AGENTS.md`, Markdown under `docs/`, and test files (see [policy](policy.md)). So a planned task that changes only those may merge without a person. When a pull request merges, the scheduler starts the tasks that waited for it. When every task is merged, it comments on the issue and closes it as completed (see [plan](plan.md)).

## Limits

At most three tasks of a board build or fix at once. Six build sandboxes run per repository, across its boards. A board's builds and fix rounds share twelve sandbox-hours. When they are used up, the board stops until a writer adds `plan: approved` again.

## Using it on a repository

1. Set up the [plan](plan.md) agent. The build agent builds where the plan agent plans, and where `agents.build` leaves it on.
2. Commit a skill at `.agents/skills/build/SKILL.md`. [This repository's skill](../../.agents/skills/build/SKILL.md) is an example. Without one, the factory's default stands in, which says less about your repository. Add extras at `.agents/skills/build/<name>/SKILL.md` or `.agents/skills/shared/<name>/SKILL.md` for the agent to load when they fit.
3. To let the factory merge some planned tasks, list their paths under `auto_merge["planned-task"]` in the [policy](policy.md).
4. In `.agents/environment.json`, which the factory needs to serve the repository at all, set the checks a build runs, the pull request's title pattern and body lines, and the formatter bots whose commits a fix round tolerates ([environments](environments.md)). Keys it leaves out keep the defaults: a build runs `vp run ready`, a fix round `vp run ready:changed`, and the title is the task's own.
