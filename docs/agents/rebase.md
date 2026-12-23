# rebase

Rebase moves a repository's pull requests onto the head of the default branch and resolves their merge conflicts. Then it hands them to [review](review.md) to merge.

A writer asks for it in one of two ways. The writer adds the `merge: run` label to an open pull request into the default branch. Or the writer comments `/merge` on one (the whole comment). The factory never adds the label itself.

The label or the comment is also the merge instruction. To withdraw the merge, take the label off. Deleting or editing the `/merge` comment also withdraws it.

## The queue

Every labeled pull request enters the repository's rebase queue. So does every pull request a writer comments `/merge` on. The queue is one Durable Object per repository the factory serves. It holds the entries in order and runs one entry at a time. So each rebase lands on the default head that includes the previous entry's merge. Each entry reads the pull request live before it touches anything. So a stale delivery starts at most a run that refuses what it finds.

- The factory checks live who added the label. The queue checks the write access of the delivery's sender before it keeps an entry. It ignores a bot's delivery. So a label from someone who cannot push to the repository holds no slot and starts no run. The run then reads the pull request's own label events again. It refuses unless the last person who added the label is a person who can push. If GitHub cannot answer, the delivery fails. It is not dropped.
- The factory checks who commented `/merge` in the same way. The queue checks the comment's author live before it keeps an entry. The run reads the comment again by its id. It refuses unless the comment is still on the pull request, is still exactly `/merge`, and was written by a person who can push.
- There is one entry per pull request, however often it is labeled or commented on again. The queue holds at most five entries. A delivery past that is refused.
- An entry ends as `merged`, `not-merged`, `superseded`, `skipped` or `failed`. On any of these, the queue starts its next entry. So one failed run cannot stop the queue.
- An entry's run can end without reporting. This happens when the run was terminated, or when the review run it handed the pull request to ends this way. The factory then settles the entry from the Workflows API status. It does this on every delivery and on a fifteen-minute alarm.

The factory ignores a delivery in these cases:

- It does not add the label, or it comes from another repository or a bot.
- It labels a closed pull request or a draft.
- The pull request's head is in another repository (a fork), or its base is not the default branch.
- The pull request is bump-deps' pull request, or a build branch (`factory/build-<number>-<task>`, whose conflicts stay with the plan agent's fix rounds).
- The pull request has the label `rebase: skip`.

For a `/merge` comment, it ignores an edit, a comment on an issue, a closed pull request, `rebase: skip`, and a bot's comment. A comment's payload does not show the draft flag, the base or the head. So the run checks those live, and ends the entry as skipped.

A run can find live that the pull request no longer qualifies. Then it ends the entry as skipped. The reasons are:

- It was closed, or it became a draft.
- It has the label `rebase: skip`.
- The label is gone.
- Its head is no longer in the repository, or its base is no longer the default branch.
- It is bump-deps' or a build branch.
- The label was added by no one that the pull request's events name, or by a bot, or by someone who cannot push.
- GitHub listed too many files to check a rebase against. Its list caps at 3,000, and a list shorter than the pull request's own count may be cut short.

A skipped entry takes the label off and comments why. So the pull request enters the queue again only when a writer labels it again. For a `/merge` entry, the comment says to comment `/merge` again. A label added while the entry waited comes off with it. For a `/merge` entry, the comment's checks replace the label checks: deleted, edited, or by someone who cannot push.

A run can find nothing to rebase. This is when GitHub reports the pull request as neither conflicted (`dirty`) nor behind. Then it pushes nothing and hands the current head to review.

## A run

Each entry is one run of the `rebase` Workflow. Each run rebases from the start:

1. **load-pr.** It reads the pull request live. The pull request must be open. It must still have the label `merge: run` from a person who can push (or, for a `/merge` entry, the comment must still be `/merge` from a person who can push). Its head must be in this repository, and its base must be the default branch. It must not be a draft, not bump-deps' or a build branch, and not `rebase: skip`. The run waits for GitHub to compute whether the pull request can be merged. Then it reads the paths of the pull request's own diff. It refuses a list that may be cut short.
2. **prepare.** It starts a fresh sandbox, clones the repository with its history, checks out exactly the head it read, and installs dependencies. If someone pushed since load-pr, the entry ends as superseded. The factory moves nothing, and the comment says how to put the new head in the queue.
3. **read-skills.** It reads its core skill, [`.agents/skills/rebase/SKILL.md`](../../.agents/skills/rebase/SKILL.md), and the extras it may load with `activate_skill`, from the commit it rebases onto through the GitHub API. It never reads them from the pull request, so a pull request cannot change what its rebase is told, or add a skill it may load. A repository with no rebase skill gets the factory's default; a rebase skill that is there but unusable fails the run. It reads the repository's `AGENTS.md` files at the same commit, and gives each one to the agent as it opens the files that one covers ([guides](../adding-agents.md#the-repositorys-agentsmd-files)). A pull request that changes an `AGENTS.md` does not change what this run is told.
4. **rebase.** The agent runs `git rebase origin/<base>` and resolves each conflict itself. It keeps the intent of both sides: the pull request's change and the default branch's change both belong in the result. It regenerates what the rebase made invalid, the way the skill says: lockfiles with `vp install`, and generated files with the build, never by hand. It runs `vp run ready` itself, the check the factory runs on the rebased state. It has one hour. It reports whether the rebase is finished, why not if it is not, each file that conflicted and how it resolved it, and the checks it ran. A report its schema refuses, or a turn that ends without one, is asked for again in the same conversation: at most twice, each ask a turn of its own with 20 minutes, and the ask's prompt names the fields that failed. With both asks spent the run fails as it did before: the entry ends as failed, and the queue starts its next.
5. **verify.** The factory checks the rebased workspace, then runs `vp run ready` itself. See [Checks](#checks). If the rebase fails the checks, or says it did not finish, the entry ends as failed, and the comment says why.
6. **push.** The run does these things in order:
   - It reads the rebased history.
   - It recreates the commits through the Git Data API. Each commit keeps its author, author date and message. The message of the head commit ends in a `Factory-Rebase: <run id>` trailer.
   - It records the rebase on the pull request's review agent, for exactly that head.
   - It moves the branch by compare-and-swap from the head that load-pr read. If the branch moved in the meantime, the entry ends as superseded, and the run moves nothing.
7. **comment.** It posts one comment on the pull request. It says what conflicted and how each file was resolved, the checks the agent ran, and the rebased head. A skipped, superseded or failed entry gets the same kind of comment. It says why the entry ended and how to put the pull request back in the queue.
8. **cleanup.** It destroys the sandbox before it hands the pull request over, so the queue's next entry never waits on it.
9. **request-review.** It asks the [review](review.md) agent of the pull request to review the rebased head. The hand-over is named after that head and the entry. So a retried step finds its review run and does not start another one, while a writer's new entry on the same head gets a new run. The run then tells the queue that the entry is with that review run. From here, the queue waits for review's report. It never waits for this run again.
10. **review's merge.** Review reviews the rebased head like any other change. It merges the head under the factory's rules. See [Merging](#merging). Review reports what GitHub did with the merge: merged, or out of GitHub's merge queue and not merged. This report ends the entry, and the queue starts its next one. If the entry ends without a merge, the run takes the merge label off, because the writer's instruction is used up. It does this for a `/merge` entry too. The not-merged comment of a `/merge` entry says to comment `/merge` again.

## Checks

The factory runs these checks itself, before it pushes anything:

- **The subset check.** The rebased branch, compared with the head of the default branch, may change only paths that the pull request's own diff touches. Old paths of renames count too. So a rebase cannot carry a change that the author never made and no reviewer read as theirs. If GitHub may have cut the list of the pull request's paths short, the factory refuses it. It does not check against part of the list.
- **The forbidden prefixes on the resolution.** The conflict resolution may have rewritten the content of some paths, compared with the original head of the pull request. Those paths may not be under `.github/`, `.agents/` or `.vite-hooks/`. They may not be under a path that the repository's [policy](policy.md) lists in `triage_forbidden`. The factory reads the policy at the head of the default branch, through the API. So the pull request cannot change what its conflicts may resolve into. A pull request's own diff may still change those paths. That is a person's change, reviewed as such. But the factory's rebase resolves conflicts in code, and never into a workflow, a skill, a hook or a path the policy forbids.
- **`vp run ready`.** The factory runs it itself on the rebased workspace, and the agent runs it too. It is the factory's own check, not a command a skill may swap for another. The rebased state must pass it, as the original head did.
- **The rebased head descends from the default head.** So a diff against anything else is reported as that, not as what it touches.
- **The compare-and-swap.** The branch moves only from the head that load-pr read, and only to the head that the factory recreated. A push in between ends the run as superseded. A retried push accepts only its own earlier head. It is named by its trailer and confirmed by the factory's record for that head.
- **The trailer, matched against the factory's record.** The head commit carries `Factory-Rebase: <run id>`. The factory reads a head as its own rebase only when its review agent recorded that run for exactly that head. Neither half alone decides. Anyone can write the trailer into a commit of their own. The factory never reads the committer. A commit that the Git Data API creates, with its author kept, shows `GitHub` as the committer, and anyone can write that line with plain git.

## Merging

Review reviews the rebased head. It never merges the head on the author's eligibility. The head holds conflict resolutions that the author never wrote. So `eligibility()` refuses it, and only a person's instruction lifts that refusal. These lift it:

- **The writer's `merge: run` label**, checked live. The pull request's label events name who added it, and that must be a person who can push. This is the label that put the pull request in the queue, and review merges under it. So withdrawing the label withdraws the merge.
- **The writer's `/merge` comment**, for an entry it made, checked live. The queue hands the comment's id to review. Review reads the comment again. It requires that the comment is still on the pull request, is still exactly `/merge`, and was written by a person who can push. An older `/merge` comment counts for nothing. Only the comment that the entry came from counts. Review reads that comment again in every merge check, as it reads the label. So these stop the merge: deleting or editing the comment, or its author losing write access. They also take the pull request out of GitHub's merge queue.
- **The author's own push.** It moves the head off the rebase, so there is no rebased head left to refuse. The review run that the push starts reviews it.
- **The author's own `/review` comment**, from someone who can push. Review has already checked this.

Nothing else lifts the refusal. The queue's hand-over does not, and another commenter's `/review` does not.

With the refusal lifted, review still merges only what its own rules allow. The author can push to the repository. The pull request changes nothing forbidden. A planned task is still on its approved board, with every path within its task's area. A pull request that review could not merge anyway gets its review and waits for a maintainer, as any other does.

How it merges follows the repository's own configuration, read live on every run. It is [review's existing path](review.md). Without a merge queue, review merges the reviewed commit directly once the checks pass. A branch can require GitHub's merge queue (a `merge_queue` rule, or a direct merge refused by that rule). Then review adds exactly the reviewed commit to the queue with `enqueuePullRequest` and `expectedHeadOid`, after the same checks. It waits up to 60 minutes for GitHub to merge it. Each minute it checks again for a push, a close, a retarget, a draft, `review: skip`, or the withdrawal of the merge label or the `/merge` comment. On any of these, or when the 60 minutes run out, it takes the pull request out of the queue. The entry ends when GitHub reports the pull request as merged or as out of the queue and not merged. It never ends on what the enqueue call returned.

## Using it on a repository

1. Make sure the factory serves the repository: the factory's owner owns it, it is public, the App is installed on it, and its default branch has a valid [`.agents/environment.json`](environments.md) that leaves `agents.rebase` on. Without the file, or with an invalid one, every agent is off there. The deployment's `REBASE_AGENT`, `REBASE_QUEUE_AGENT` and `REBASE_WORKFLOW` bindings serve every repository.
2. Commit a skill at `.agents/skills/rebase/SKILL.md`. [This repository's skill](../../.agents/skills/rebase/SKILL.md) is an example. Without one, the factory's default stands in, which says less about your repository.
3. Add the [Factory relay workflow](../../.github/workflows/relay.yml), as for triage and review, so the repository's pull request events reach the factory.
   - It forwards pull request comments that contain `/merge` from `issue_comment`. That runs from the default branch for every pull request, conflicted ones too, and needs no Actions policy.
   - It also forwards the `merge: run` label from `pull_request_target` `labeled` events, and no other label. GitHub runs no `pull_request` workflow for a pull request with merge conflicts, and conflicted pull requests are what the rebase is for.
   - `pull_request_target` runs the relay from the default branch, so a pull request cannot change it. GitHub restricts it on public repositories by default. Allow it in the repository's Actions policy, or those runs fail at startup.
4. The factory matches labels by name. `merge: run` and `rebase: skip` must exist in the repository before anyone can add them. The factory does not create them (see the README's Deploy steps). Adding `rebase: skip` to a pull request keeps the factory off it. A writer who wants a merge that review cannot make merges the pull request by hand.
5. Each repository has its own queue, so one deployment can rebase for several repositories. A repository turns its deliveries off with `agents.rebase: false`, and its `checks` decide what the rebase verifies ([environments](environments.md)).
