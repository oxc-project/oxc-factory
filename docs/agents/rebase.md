# rebase

Rebases a repository's pull requests onto the default branch's head, resolving their merge conflicts, and hands them to [review](review.md) to merge. A writer asks for it by adding the `merge: run` label to an open pull request into the default branch; the factory never adds the label itself. The label is the merge instruction too: taking it off withdraws the merge.

## The queue

Every labeled pull request enters the repository's rebase queue: one Durable Object per repository (`REBASE_REPO`), which holds the entries in order and runs one entry at a time, so each rebase lands on the default head that includes the previous entry's merge. Each entry re-reads the pull request live before it touches anything, so a stale delivery starts at most a run that refuses what it finds.

- Who added the label is checked live: the queue checks the delivery's sender's write access before it keeps an entry (a bot's delivery is ignored), so a label from someone who cannot push to the repository holds no slot and starts no run. The run then re-reads the pull request's own label events, and refuses unless their last adder of the label is a person who can push. If GitHub cannot answer, the delivery fails instead of being dropped.
- One entry per pull request, however often it is labeled again; the queue holds at most five, and a delivery past that is refused.
- An entry ends `merged`, `not-merged`, `superseded`, `skipped` or `failed`, and the queue starts its next entry on any of them, so one failed run cannot stop it.
- An entry whose run ends without reporting — a run that was terminated, or the review run it handed the pull request to — is settled from the Workflows API status, on every delivery and on a fifteen-minute alarm.

The factory ignores a delivery that does not add the label, comes from another repository or a bot, or labels a closed pull request, a draft, a pull request whose head is in another repository (a fork) or whose base is not the default branch, bump-deps' pull request, or a build branch (`factory/build-<number>-<task>`, whose conflicts stay with the plan agent's fix rounds). It also ignores a pull request labeled `rebase: skip`.

A run that finds, live, that the pull request no longer qualifies ends the entry as skipped: it was closed, it became a draft, it is labeled `rebase: skip`, the label is gone, its head is no longer in the repository, its base is no longer the default branch, it is bump-deps' or a build branch, the label was added by no one the pull request's events name, or by a bot, or by someone who cannot push, or GitHub listed too many files to check a rebase against (its list caps at 3,000, and one shorter than the pull request's own count may be cut short). A skipped entry takes the label off and comments why, so the pull request enters the queue again only once a writer labels it again. A run that finds nothing to rebase — GitHub reports the pull request neither conflicted (`dirty`) nor behind — pushes nothing and hands its current head to review.

## A run

Each entry is one run of the `rebase` Workflow, and each run rebases afresh:

1. **load-pr.** It re-reads the pull request live: open, still labeled `merge: run` by a person who can push, its head in this repository, its base the default branch, not a draft, not bump-deps' or a build branch, not `rebase: skip`. It waits for GitHub to compute whether the pull request can be merged, then reads the pull request's own diff's paths, refusing a list that may be cut short.
2. **prepare.** It starts a fresh sandbox, clones the repository with its history, checks out exactly the head it read, and installs dependencies. A push since load-pr ends the entry superseded: the factory moves nothing, and the comment says how to put the new head in the queue.
3. **read-skill.** It reads [`.agents/skills/rebase/SKILL.md`](../../.agents/skills/rebase/SKILL.md) from the default branch's head through the GitHub API, never from the pull request, so a pull request cannot change what its rebase is told. A missing skill fails the run.
4. **rebase.** The agent runs `git rebase origin/<base>` and resolves each conflict itself, keeping both sides' intent: the pull request's change and the default branch's change both belong in the result. It regenerates what the rebase invalidated the way the skill says (lockfiles with `vp install`, generated files with the build, never by hand), and runs the skill's verification. It has one hour, and reports whether the rebase is finished, why not, each file that conflicted and how it resolved it, and the checks it ran.
5. **verify.** The factory checks the rebased workspace, then runs `vp run ready` itself; see [Checks](#checks). A rebase that fails the checks, or says it did not finish, ends the entry failed, and the comment says why.
6. **push.** It reads the rebased history, recreates its commits through the Git Data API keeping each author, author date and message, the head commit's message ending in a `Factory-Rebase: <run id>` trailer, records the rebase on the pull request's review agent for exactly that head, and moves the branch by compare-and-swap from the head load-pr read. A branch that moved under it ends the entry superseded, and the run moves nothing.
7. **comment.** It posts one comment on the pull request: what conflicted and how each file was resolved, the checks the agent ran, and the rebased head. A skipped, superseded or failed entry gets the same comment with why it ended and how to put the pull request back in the queue.
8. **cleanup.** It destroys the sandbox before handing the pull request over, so the queue's next entry never waits on it.
9. **request-review.** It asks the pull request's [review](review.md) agent to review the rebased head, a hand-over named after that head so a retried step finds its review run instead of starting another, and tells the queue the entry is with that run. From there the queue waits for review's report, never for this run again.
10. **review's merge.** Review reviews the rebased head like any other change, and merges it under the factory's rules; see [Merging](#merging). Its report of what GitHub did with the merge — merged, or out of GitHub's merge queue unmerged — ends the entry, and the queue starts its next one. An end without a merge takes the merge label off, the writer's instruction being spent.

## Checks

The factory runs these itself, before anything is pushed:

- **The subset check.** The rebased branch, against the default branch's head, may change only paths the pull request's own diff touches, renames' old paths included, so a rebase cannot carry a change the author never made and no reviewer read as theirs. A list of the pull request's paths that GitHub may have cut short is refused rather than checked against its part.
- **The forbidden prefixes on the resolution.** The paths whose content the conflict resolution rewrote, against the pull request's original head, may not be under `.github/`, `.agents/` or `.vite-hooks/`, nor under a path the repository's [policy](policy.md) forbids a triage fix. The policy is read at the default branch's head, through the API, so the pull request cannot change what its conflicts may resolve into. A pull request's own diff may still change those paths — a person's change, reviewed as such — but the factory's rebase resolves conflicts in code, and never into a workflow, a skill, a hook or a path the policy forbids.
- **`vp run ready`.** The skill's verification command, `vp run ready` unless the skill names another, run by the factory on the rebased workspace. The rebased state must pass it as the original head did.
- **The rebased head descends from the default head**, so a diff against anything else is reported as that, not as what it touches.
- **The compare-and-swap.** The branch moves only from the head load-pr read, and only to the head the factory recreated; a push in between ends the run superseded. A retried push accepts only its own earlier head, named by its trailer and confirmed by the factory's record for that head.
- **The trailer, matched against the factory's record.** The head commit carries `Factory-Rebase: <run id>`, and the factory reads a head as its own rebase only when its review agent recorded that run for exactly that head. Neither half alone decides: the trailer is anyone's to write into a commit of their own, and the committer is never read, since a commit the Git Data API creates with its author kept shows `GitHub` as the committer, and anyone can write that line with plain git.

## Merging

Review reviews the rebased head, and it never merges it on the author's eligibility: the head holds conflict resolutions the author never wrote, so `eligibility()` refuses it, and only a person's instruction lifts that refusal.

- **The writer's `merge: run` label**, checked live: the pull request's label events name who added it, and they must be a person who can push. This is the label that entered the pull request in the queue, and review merges under it, so withdrawing it withdraws the merge.
- **The author's own push**, which moves the head off the rebase, so there is no rebased head left to refuse; the push's own review run reviews it.
- **The author's own `/review` comment**, from someone who can push, which review has already checked.

Nothing else lifts the refusal: not the queue's hand-over, and not another commenter's `/review`. With the refusal lifted, review still merges only what it may under its own rules: the author can push to the repository, the pull request changes nothing forbidden, and a planned task is still on its approved board with every path within its task's area. A pull request whose author could not be merged anyway gets its review and waits for a maintainer, as any other does.

How it merges follows the repository's own configuration, read live on every run, and is [review's existing path](review.md): without a merge queue, review merges the reviewed commit directly once the checks pass. On a branch that requires GitHub's merge queue (a `merge_queue` rule, or a direct merge refused by that rule), review adds exactly the reviewed commit to the queue with `enqueuePullRequest` and `expectedHeadOid`, after the same checks, and waits up to 60 minutes for GitHub to merge it. Each minute it checks again for a push, a close, a retarget, a draft, `review: skip` or the merge label's withdrawal, and on any of them, or when the 60 minutes run out, it takes the pull request out of the queue. The entry ends when GitHub reports the pull request merged or out of the queue unmerged, never on what the enqueue call returned.

## Using it on a repository

1. Set `REBASE_REPO` in `apps/factory/cloudflare.config.ts`; the `REBASE_AGENT`, `REBASE_QUEUE_AGENT` and `REBASE_WORKFLOW` bindings go with it.
2. Commit a skill at `.agents/skills/rebase/SKILL.md`. [This repository's skill](../../.agents/skills/rebase/SKILL.md) is an example. Without one, every rebase fails.
3. Add the [Factory relay workflow](../../.github/workflows/relay.yml), as for triage and review, so the repository's pull request events reach the factory. It forwards the `merge: run` label from `pull_request_target` `labeled` events, and no other label: GitHub runs no `pull_request` workflow for a pull request with merge conflicts, and conflicted pull requests are what the rebase is for. `pull_request_target` runs the relay from the default branch, so a pull request cannot change it, and GitHub restricts it on public repositories by default: allow it in the repository's Actions policy, or those runs fail at startup.
4. The labels are matched by name. Triage and review create `merge: run` and `rebase: skip`, with every other label the factory uses, when the repository lacks them, so they need no setup once either has run. Adding `rebase: skip` to a pull request keeps the factory off it, and a writer who wants a merge that review cannot make merges the pull request by hand.
