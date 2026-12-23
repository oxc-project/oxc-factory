# review

Review reads a repository's pull requests. It merges the ones it approves, when it may. It starts in these cases:

- A pull request is opened, reopened, marked ready for review, or pushed to.
- The [rebase queue](rebase.md) hands over a pull request it rebased.

The steps:

1. It reads the pull request again. It stops if the pull request is closed, a draft, labeled `review: skip`, or not into the default branch.
2. It checks out exactly the commit it read.
   - For a build pull request, it reads the approved task from the plan board: the brief, the done conditions and the area. This is the spec the review checks against. The agent sees it as data. If the factory cannot read the board, it reviews without it.
   - For the weekly upgrade's pull request ([bump-deps](bump-deps.md)), it reads the task from the board as for any build pull request, and the pull request's body is the upgrade report the build wrote: the upgrades it applied, the ones it skipped, the release notes it read and the source it fixed. An open `factory/bump-deps` pull request from before the upgrade became a board task reads no task, and carries the same report. The prompt wraps it as data, and says what to check in it.
   - It reads its skills from the base commit through the GitHub API, never from the sandbox: the core skill, [`.agents/skills/review/SKILL.md`](../../.agents/skills/review/SKILL.md), and the extras it may load with `activate_skill`. A pull request cannot change what its reviewer is told, even with code that runs in the sandbox, and it cannot add a skill its reviewer may load. A repository with no review skill gets the factory's default; a review skill that is there but unusable fails the run. It reads the repository's `AGENTS.md` files at the same commit, and gives each one to the agent as it opens the files that one covers ([guides](../adding-agents.md#the-repositorys-agentsmd-files)). A pull request that changes an `AGENTS.md` does not change what this run is told.
3. The agent reviews the change. It returns:
   - a verdict: approve, request changes, or comment;
   - a summary, which is its assessment, at least `MIN_ASSESSMENT_CHARS` (100) characters long. It says whether the change is right and meets the task, what the main risk is, and what would change the verdict or what a person who merges must check. It is never a description of the change;
   - findings, and each one asks for a change;
   - the checks it ran, which the review shows on one `Verified:` line.

   An approval with a blocking finding counts as a request for changes, and a report whose assessment says nothing is no verdict at all, whatever it said (`effectiveVerdict()`).

   On the weekly upgrade's pull request, the prompt also says what to check (`BUMP_SECTION` in `src/review/prompt.ts`): every version change in the diff is named in the report; a raised `engines.node` names the dependency that needs it; each major upgrade cites a link to its own release notes for the new version; the lockfile follows from the upgrades the report names; and each source fix is the smallest change its upgrade needs, and weakens no check. What a release contains is not the review's to vet: pnpm's release age and `allowBuilds` carry that. What it cannot see is a blocking finding, so a person merges the pull request.

   A report the review schema refuses, or a turn that ends without one, is asked for again in the same conversation, unless the sandbox is gone: at most twice for the review phase, each ask a turn of its own with 20 minutes, and the ask's prompt names the fields that failed. The review turn and its retry share the two asks. With both asks spent, the turn's error ends the run as it did before, and no review is posted.

   If the sandbox stops during the review, the agent's report is not used: it read a workspace that was gone. So is a report whose assessment says nothing: empty, blank, or shorter than `MIN_ASSESSMENT_CHARS` (100) characters once its whitespace is collapsed, as the word `placeholder` is. The check holds for every verdict, and a re-review's judgements go with the report that carried them, so a dropped re-review resolves none of the earlier findings. A report like that judged nothing: it is never posted and never counted as an approval, and each dropped report is logged in a step of its own (`turn-assessment-unusable`), with its verdict, its length, and the turn and run it came from. In either case the factory starts a fresh sandbox at the same commit and runs the review again from a fresh conversation, once: one retry in all, whichever of the two reasons used it. If the second turn's report is no better, it posts no review, only a fixed note that says the review is incomplete and why, and that a writer can comment `/review` to run it again. The reason is the last turn's, and a turn that lost its sandbox counts as that whatever it reported; the run's result, its `run-end` log and the report it files (`ReviewReport.why`) name it too. No verdict is recorded, so a build pull request's task stays in review until a writer's `/review` reviews it.

4. The factory decides whether to merge, from the files that the commit changes against the base commit. Then it posts a GitHub review on that commit, with the decision in it. Findings are inline comments where the diff shows their lines. On the factory's own pull requests, GitHub allows only a comment.
5. If the factory may merge, it waits up to 30 minutes for the required checks. Then it squash-merges exactly the reviewed commit. A failing optional check does not stop it.
   - If the base branch requires no status checks, it waits instead for every check run and commit status on the reviewed commit to pass. It reads this live from the branch protection and rulesets. Without this wait, GitHub would let it merge with checks pending or failing.
   - It waits out a failed check, in case the check is run again. A commit with no checks yet gets a few minutes for its first check.
   - These stop it, up to the merge itself: a push, a close, a retarget to another base branch, a draft, or `review: skip`. A push starts a new review.
   - If it said it would merge and could not, it says why on the pull request. The reasons are: a retarget, merge conflicts, a branch that must be brought up to date, a required check or branch rule still unmet after 30 minutes, a check that had not passed when the base branch requires none, checks it cannot read, or GitHub refusing the merge. A retarget before the review is posted makes the review say it will not merge.
   - How it merges follows the repository's own configuration. It reads that live on every run. Without a merge queue, it merges directly, as above.
   - A base branch can require a merge queue. The factory sees this from a `merge_queue` rule, read live from the branch's rulesets. It also sees it when a direct merge is refused by that rule, which covers a queue set in classic branch protection (the API does not list that one). Then the factory adds exactly the reviewed commit to the queue, after the same checks. It waits up to 60 minutes for GitHub to merge it.
   - Each minute, it checks again for a push, a close, a retarget, a draft or `review: skip`. For the factory's own pull requests, it also checks the policy and the plan board. If any of these happens, or when the 60 minutes run out, it takes the pull request out of the queue.
   - It reports the merge, and tells the plan's scheduler, only once GitHub has merged the pull request. If the queue removes it without a merge, it says why on the pull request.
   - GitHub credits a queue's merge to whoever put the pull request in the queue. Here that is the App, and the relay skips the App's events. So the run is what tells the scheduler.
   - On a base branch that requires no status checks, auto-merge needs the App's read access to Checks and Commit statuses. Without it, the factory never merges and says so.

## Scope

A repository can keep review on the factory's own pull requests. With `review.scope: "factory"` in its [config](environments.md), a pull request event or a `/review` comment starts a review only when the pull request's head is one of the factory's own branches (`factory/…`: a build or bump-deps branch). A person's pull request is left alone by the route, with no review and no comment. The route reads the scope from the default branch live, before it decides. A comment's payload names no head branch, so the Worker reads it live and passes it in. A config the route cannot read leaves the scope at `all` and logs `config-read-failed`, as a switch does, so a review runs under the scope the factory has when it knows no better.

The scope gates the route alone. A hand-over goes straight to the review agent, without the route: a build or bump-deps branch, and the rebase queue's hand-over of a pull request a writer sent with `merge: run` or `/merge`. That last one keeps its own branch, which is usually a person's, and review still reviews and merges it, whatever the scope: the writer asked for the merge. A `/fix` request is routed too, as it asks for a fix round on the factory's build pull request, not for a review: the scheduler grants a round only there. Without the key, review reads every pull request, as the factory always has.

## Re-review of a fix round

A fix round's head is re-reviewed against the verdict recorded on the head the round started from.

- The review agent records a verdict on each reviewed commit of a build pull request (`recordVerdict()`, by commit).
- A fix round commits its change on top of the head the scheduler recorded. So the parent of the reviewed commit is that head. The re-review reads the verdict recorded there from the review agent's own Durable Object. It never reads the comment text on GitHub.
- It shows the agent that verdict's findings as data in the prompt's `<review>` block, which is a tag the compaction registry already names. The findings are numbered and capped. It asks the agent to say for each finding whether the round resolved it or left it still open, with a reason.
- A finding left open is reported again as a finding of its own. So a still-open blocking finding keeps the review from approving. The review's comment lists each judgement beside the findings.
- It fails closed. If the re-review leaves a blocking finding unjudged, that finding counts as still open, with the reason `not judged by the re-review`. Only an unjudged suggestion is dropped. So an approval never stands when nobody confirmed the fix.
- When two judgements name the same finding, `still-open` wins.
- The re-review raises a new blocking finding only on what the round changed. It also raises one for a serious problem, wherever it is: security, data loss, a broken rule in an `AGENTS.md`.
- Its judgements are recorded with its verdict, so the next fix round can read how the last review judged its findings.
- A head whose parent has no recorded verdict, or one recorded without findings, is reviewed as a first review.

The factory also answers the earlier inline comments, so a person who reads the pull request can tell which ones were fixed.

- The review agent records the review comment that each finding was posted as (`RecordedFinding.comment`) with the verdict.
- After it records the verdict, a best-effort step replies to each judged previous comment that has one:
  - For a finding the round fixed: `Resolved in <head>: <reason>`, and then it resolves the thread.
  - For a finding the round left open, judged or unjudged and blocking: `Still open: <reason>`. It leaves the thread as it is.
- It never resolves a thread that is already resolved, and it never reopens a still-open one.
- The reason goes through `agentMarkdown()`, as a comment's Markdown.
- Each reply carries a hidden marker that names the run and the comment. So a retried step finds its own reply and posts none twice. Only that marker is read back from a thread, never a comment's text.
- A deleted comment or thread, a GraphQL refusal or a rate limit skips that comment and is logged (`answer-previous-skipped`). The step never fails the run. It never changes the verdict, the merge decision or the hand-back.
- A still-open finding that is added again is posted again as a new inline comment. The next round answers that comment's id.

## When the factory merges

The factory, not the agent, decides whether to merge. It merges only when all of these hold:

- The review approves.
- The author can push to the repository (checked live), and the branch is in this repository or in the author's own fork. Or the pull request is a planned task that the build agent built from an approved plan board (a bug board from triage's hand-off, or the week's bump board, too). It comes from `factory/build-<number>-<task id>`, with only the factory's own commits. Or it is an open `factory/bump-deps` pull request from before the upgrade became a board task, with only the factory's own commits: a commit someone else pushed leaves it to a person. The week's bump task's pull request is a build pull request, from `factory/build-<number>-t01`, and merges under the bump rules below: its board's `source: "bump"` gives it that kind (`mergeKind()`). The factory merges no other pull request that it opened. This excludes a pull request from `factory/feature-<number>`, which triage's removed `triage: implement` opened. It also excludes one from `factory/triage-<number>`, which triage's removed fix path opened.
- It is not a draft, is not labeled `review: skip`, and has not been moved to another base branch since the review read the pull request (`mergeDecision()` refuses each of these).
- GitHub listed every file the pull request changes. The compare API lists at most 300 files. A comparison that GitHub cannot make counts as unlisted. The rules below need to see all the files.
- It changes nothing under `.github/`, `.agents/` or `.vite-hooks/`. So a planned task that edits a skill in `.agents/skills/` is always merged by a person, even though the factory may build it. The weekly upgrade's pull request is the one exception: a workflow file under `.github/workflows/` may change, and in it only the pins of its existing actions may change.
- For a planned task, all of these also hold:
  - It changes no file that runs in CI or at deploy time. These are `package.json`, `pnpm-*`, `.pnpmfile.*`, `.npmrc`, and any `vite.config.*`, `vitest.config.*`, `vitest.workspace.*`, `cloudflare.config.*`, `wrangler.*`, `void.config.*`, `void.lock.json`, `postcss.config.*`, `.postcssrc`, `.postcssrc.*` or `tailwind.config.*` file.
  - It changes nothing that the repository's [policy](policy.md) at the base commit forbids (`triage_forbidden`).
  - The policy lists every path it changes under `auto_merge["planned-task"]`, none of them is a symbolic link, and none is under `auto_merge_except["planned-task"]`, which a person merges whatever the allow list says. An invalid policy merges no planned task. Neither does a missing or empty list, or a file list that GitHub may not have given whole.
  - No file that `auto_merge["planned-task"]` admits adds an import of a module that `auto_merge_except["planned-task"]` names (`importsDenied()`). The check reads each such file's text at the reviewed head and at the base commit through the contents API, and looks only at the lines the diff adds. It refuses as `final` a relative import that resolves to a denied path, a dynamic `import()`, a statement it cannot parse and a specifier it cannot resolve, so a person merges that pull request. A file or evidence it could not read refuses without `final`, so another review may read it. While the deny list is empty, it reads no file.
  - Its task is still on the issue's approved plan board, and the factory built it.
  - Every path it changes is within the task's `files`.
  - The board's build status names this pull request as the task's open one. So a pull request built before a re-plan never merges under the new plan.
  - The factory reads the board live from its branch. It reads the board and the policy again just before the merge.
  - This repository lists these under `auto_merge["planned-task"]`: `README.md`, every `AGENTS.md` (`**/AGENTS.md`), Markdown under `docs/`, the test files under `apps/factory/src/`, and everything under `apps/website/src/`. Its `auto_merge_except["planned-task"]` lists the website's server code (`apps/website/src/server/`, which holds its read-only Cloudflare token) and routes (`apps/website/src/routes/`, its public pages and the `/api` routes), the eval (`apps/factory/src/eval/`, `apps/factory/scripts/`), the build configs and manifests, and the factory modules that decide what merges, what is committed, what reaches GitHub and what holds a token (`docs/design/self-development-m3.md` §1). So a planned task that changes only allowed paths, none denied, and adds no import of a denied module may merge. A task that also changes any other path waits for a person. The factory's own code beyond its tests is a later step, gated on #155's numbers.

- For the weekly upgrade's pull request, all of these also hold (the build agent's bump task, or an open `factory/bump-deps` one from before it). They replace the planned-task rules above, since `mergeKind()` reads the board's `source: "bump"` and applies these instead:
  - It changes nothing that the [policy](policy.md) at the base commit forbids: a path that `triage_forbidden` lists, a path that `auto_merge_except["bump-deps"]` lists, or a path that `auto_merge["bump-deps"]` does not list (`policyRefusal()`, which reads the kind's own lists, from the board's `source: "bump"` on a bump task's pull request). An invalid or unread policy merges no bump pull request. Neither does a symbolic link, or a file list that GitHub may not have given whole.
  - Every changed file passes the check for its kind (`bumpRefusal()` in `src/review/bump.ts`): a `package.json` moves only its dependency fields, `engines`, `packageManager` and the versions in `devEngines`, and never `pnpm.overrides`; a `pnpm-workspace.yaml` moves only `catalog` and `catalogs` entries, never `overrides`; a `pnpm-lock.yaml` keeps the lockfile floor; a workflow file re-pins existing actions and changes nothing else; and a source fix is inside `auto_merge["planned-task"]` and outside `auto_merge_except["planned-task"]`.
  - No file that `auto_merge["planned-task"]` admits adds an import of a module that `auto_merge_except["planned-task"]` names (`importsDenied()`). It is the check a planned task gets, and it runs for both kinds while that list is not empty.
  - The factory reads each checked file at the reviewed head and at the base commit through the contents API, in merge-decision and again in the merge step and the queue's re-check. A file it cannot read refuses the merge.
  - This repository lists these under `auto_merge["bump-deps"]`: `package.json`, `apps/*/package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `.github/workflows/`, `README.md`, `AGENTS.md`, `docs/**/*.md`, `apps/factory/src/**/*.test.ts` and everything under `apps/website/src/`. Its `auto_merge_except["bump-deps"]` lists nothing. So a bump that changes only these paths, each file passing its kind's check, may merge. A source fix in the website's `src/server/` or `src/routes/` waits for a person, because `auto_merge_except["planned-task"]` denies those.
- What a person no longer checks on the weekly upgrade's pull request:
  - what a new release contains: pnpm's release age keeps out a package published in the last 24 hours, and the `allowBuilds` list in `pnpm-workspace.yaml`, which only a person changes, says which packages may run an install script, so a new release runs no install code that a person did not already allow;
  - re-pinned actions in the workflows that hold deploy secrets: the build checked that the tag names the commit before it committed, and a tag moved upstream afterwards still passes the pin check, while the SHA is what runs;
  - source fixes inside the planned-task lists: the review agent reads each fix against its upgrade and its release notes, and the factory refuses one outside those lists.
- A person still merges the weekly upgrade's pull request when it changes an `overrides` entry (in `pnpm-workspace.yaml` or a `package.json`'s `pnpm.overrides`), changes a path outside the lists, fails a check that must pass, or carries a major upgrade with no release-notes link (the review agent reports that as a blocking finding).

On a planned task's pull request (the week's bump task's included), the review agent records its verdict on the reviewed commit for the plan's scheduler. It asks the scheduler to advance the board when the review is posted, and again when it merges the pull request.

## The `/fix` comment

A `/fix <text>` comment on a build pull request starts no review. The run reads the pull request and the comment live, by id. It checks that the commenter can push. Then it hands the request to the issue's plan agent as a `fix-request` advance. The scheduler decides whether a fix round starts.

- The review run answers on the pull request, in a fixed phrase, when it refuses a request. It refuses when the comment was deleted or edited away, is not on this pull request, has no person as its author, or its author cannot push.
- The plan run answers there too in two cases. The first is a request the scheduler refuses: its rounds are used, its pull request is closed or holds someone else's commit, no task's status names it, a person builds the task, a round is already running, or the board is not building. The second is a request that waited for a free slot and was dropped (for example, its head moved in the meantime).
- A pull request that is not the factory's build pull request is left alone, since a person may write `/fix` anywhere.
- The writer's text reaches the build agent only as data in the round's prompt, like a review's findings.

## Other pull requests

Everything else gets the review and waits for a maintainer. The factory reviews outside contributors' pull requests but never merges them.

A `/review` comment from a maintainer runs the review again. Runs queue per pull request, as triage's do. At most two pull requests are reviewed at once.

## Using it on a repository

1. Commit a skill at `.agents/skills/review/SKILL.md`. [This repository's skill](../../.agents/skills/review/SKILL.md) is an example.
2. Make sure the factory serves the repository: the factory's owner owns it, it is public, the App is installed on it, and its default branch has a valid [`.agents/environment.json`](environments.md) that leaves `agents.review` on. Without the file, or with an invalid one, every agent is off there.
3. Add the [Factory relay workflow](../../.github/workflows/relay.yml), as for triage. It forwards these events and never checks out their code:
   - `pull_request` events for pull requests whose head is in the repository itself;
   - their `/review`, `/fix` and `/merge` comments, through `issue_comment`.

   Runs for forks get no secrets, so the relay skips them. A fork's pull request is reviewed only when a writer comments `/review` on it. GitHub runs no `pull_request` workflow for a pull request with merge conflicts, so a push to one starts no review until the conflicts are resolved.

4. Make the default branch require the checks that must pass before anything merges. Without required checks, the review agent waits for every check on the reviewed commit instead. Nothing here needs GitHub's **Allow auto-merge**: the factory merges the reviewed commit itself, or adds it to the base branch's merge queue.
5. Optionally, commit `.agents/environment.json` with `review.scope: "factory"` to keep the factory's reviews on its own pull requests ([environments](environments.md)).
