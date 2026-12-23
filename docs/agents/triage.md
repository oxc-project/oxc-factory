# triage

Triage reads a repository's issues. When an issue is opened or reopened:

1. It reads the issue again. It stops if the issue is closed or has the label `triage: skip`, `plan:` or `implement:`. Otherwise it adds the label `triage: in progress`, except on a run that a plain comment started (`triage.rerun.any_comment`): that run sets no `triage: in progress`, so the state label an earlier run left stays on the issue while it works. A `/triage` command, and the author's reply on an issue labeled `triage: needs info`, still set it ([re-run rules](environments.md)).
2. It clones the repository with its history. It reads its skills from the default branch's head through the GitHub API, never from its sandbox: the core skill, [`.agents/skills/triage/SKILL.md`](../../.agents/skills/triage/SKILL.md), and the extras it may load with `activate_skill`. A repository with no triage skill gets the factory's default; a triage skill that is there but unusable fails the run. It reads the repository's `AGENTS.md` files at the same commit, and gives each one to the agent as it opens the files that one covers ([guides](../adding-agents.md#the-repositorys-agentsmd-files)).
3. The agent investigates:
   - A **bug**: it tries to reproduce the bug in the sandbox and finds the root cause.
   - A **feature request**: it judges the request against the skill. It recommends to accept it, decline it or discuss it.
   - Anything else: it classifies the issue, or asks the reporter what it needs to know.

   A report its schema refuses, or a turn that ends without one, is asked for again in the same conversation: at most twice, each ask a turn of its own with 20 minutes, and the ask's prompt names the fields that failed. With both asks spent, the turn fails as it did before, and step 7 applies.

4. For a reproduced bug with a confident root cause, triage does not write a fix. If someone is assigned to the issue, the fix is theirs: triage hands the bug to no one, and its comment says the fix stays with the assignees. It reads the assignees live before it writes the comment, and again in each attempt of the hand-off. If another open pull request already closes the issue, triage hands the bug to no one either, and its comment names that pull request. Otherwise it hands the bug to the [plan](plan.md) agent:
   - The issue's plan agent gets a `bug` trigger. The trigger carries the investigation: the summary, the reproduction, the root cause and the files the fix would change. Each part has a size cap.
   - The plan agent writes a one-task board for the fix. The task's area is every path under the build's forbidden-path checks (see [plan](plan.md)).
   - The [build](build.md) agent builds the task. The [review](review.md) agent reviews its pull request, as for any planned task.
   - The board waits for a writer to add `plan: approved`, unless the repository opts into the [bug fast path](#the-bug-fast-path): there the hand-off approves the board itself. Its brief is the investigation, and people who cannot push may have steered it (the issue's comments, any page the agent read). So only the narrow rules of the fast path let the hand-off approve a board.
   - Either way, the issue ends with a `plan:` label, so triage leaves it alone afterwards.
   - The hand-off is the last write of the run, after its comment and labels. If a `plan:` or `implement:` label was added in the meantime, or the hand-off fails, the run rewrites its comment to say the bug was not handed over.
   - Triage writes no code. It never keeps the agent's changes in the sandbox, and it opens no branch or pull request.
5. For a feature request, triage assigns the issue to the code owners of the files the feature would change. It reads the owners from `CODEOWNERS` on the default branch, and assigns only owners who can push. The owners decide. The recommendation is only advice. If the issue already has an assignee, triage leaves it alone. With `triage.assign_owners: false`, triage assigns nobody, and its report says a maintainer decides. And where the repository sets `triage.comment_on_writer_features: false`, a feature request from someone who can push gets labels only: no comment and no assignee, and the report goes to the run's page on the website instead ([the comment](#the-comment)).
   - To have the factory build an accepted request, a writer adds a label. `plan: run` plans it. For a scoped request, `implement: run` builds it as it stands (see [plan](plan.md#implement-run)).
   - When triage recommends to accept a request, the comment's visible part ends with the label to add, and its one-sentence reason is in the folded section. Use `implement: run` for one task's worth of change in one area. Use `plan: run` for several areas, open design questions or more than one pull request.
   - A direction issue filed without a label is triaged like any issue, and its suggestion is `plan: run`.
   - Only a writer can add the label. Triage never adds a `plan:` or `implement:` label, and its comment says so.
   - A request that triage declines or discusses, and any other issue, gets no suggestion.
6. It posts one comment with what it found, and sets one state label. The comment is short: a headline, the summary cut at 60 words, one sentence each on what the factory did, a possible duplicate and the next step, and the reporter's questions in full. The rest, such as the reproduction and the root cause, goes into one folded section ([the comment](#the-comment)).
7. A run that fails sets `triage: failed` and posts one short comment. The comment names the run log, and says that a maintainer can comment `/triage` to try again. It never quotes the error: the run log has it, and an error's text can hold anything the agent read. The comment has a marker of its own, so it never replaces the run's report, and repeated failures keep one comment. An issue that the plan agent has taken meanwhile gets neither the state label nor the comment.

| State label                                            | Meaning                                                                                                    |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `triage: in progress`                                  | A run is working on the issue.                                                                             |
| `triage: confirmed`                                    | The bug is reproduced, and handed off if certain and unassigned.                                           |
| `triage: not reproduced`                               | The agent followed the report, and the bug did not happen.                                                 |
| `triage: needs info`                                   | The comment asks the reporter questions. Their reply reruns triage.                                        |
| `triage: accept`, `triage: decline`, `triage: discuss` | The recommendation for a feature request. Its code owners decide, or a maintainer where assignment is off. |
| `triage: done`                                         | Triaged, with nothing more to do, such as a question or a duplicate.                                       |
| `triage: failed`                                       | The run failed, and says so in a short comment.                                                            |
| `triage: skip`                                         | Set by a maintainer to keep the factory off the issue.                                                     |

It also adds the skill's classification labels, such as `bug` or `enhancement`, at most five. It adds only labels the repository already has. It never adds a `triage:`, `plan:` or `implement:` label. The last two hand the issue to the [plan](plan.md) agent, and only a writer starts that.

A repository can name its own label families in `.agents/environment.json` (`labels`). With `priority_prefix` (oxc: `- P`), the agent picks one priority label for the issue, and triage adds the first one it picked, unless the issue has a priority already. With `area_prefix` (oxc: `A-`), it picks the issue's areas, and triage adds at most three of them, besides the five other labels. Both families come only from labels the repository already has. Without the keys, priority and area labels are classification labels like any other.

Which comments run triage again is the repository's `triage.rerun` in `.agents/environment.json`. Without it, triage runs again in two cases: a `/triage` comment from someone who can push to the repository, and the author's reply while the issue has the label `triage: needs info`.

- `commands` names the commands that rerun it, in place of `/triage`. Each still needs someone who can push.
- `author_reply: false` turns off the author's reply.
- `any_comment: true` reruns it on any person's comment on an open issue. When the issue has an earlier report, the agent judges every comment since that report. If none of them adds anything that could change the triage, such as thanks or a +1, the run keeps the earlier triage: it posts nothing, adds no label, and leaves the earlier state label where it is. Such a run sets no `triage: in progress` when it loads the issue, so that label stays there while it works; a run whose judgment is new sets its state label as any run does, and a failed run sets `triage: failed`. After three runs in a row fail on an issue, such a comment starts no more runs until a run ends without failing. A command, the author's reply and a reopening are never stopped. An author's reply posted while the issue was `triage: needs info`, whose label is gone when its run starts, goes on as a comment's run where the repository reruns on any comment, and it is still the author's reply: the three-failures stop does not apply to it.

The factory reads the rules live, from the default branch: when the comment arrives, and again when its run starts, so a queued run stops once the repository no longer reruns on its comment. Triage ignores bots (the factory too), edited comments, closed issues, pull requests, and issues with a `plan:` or `implement:` label. The [plan](plan.md) agent handles those issues. The relay forwards every person's new comment on an issue, since only the factory can read the rules.

A run can find such a label that was added while it worked. The label may be on the issue now, or added since the run loaded the issue. For a run that the opening started, it may have been added since the issue opened (the plan agent removes `plan: run` when it starts). In that case the run stops, writes no comment and no state label, and removes `triage: in progress`. The run checks when it loads the issue, after the investigation, and, for a bug it hands over, again just before the hand-off. A direction issue opened without labels has this race: triage starts before a writer adds `plan: run`.

Each issue's runs queue. One run goes at a time, and the newest request waits its turn. A `/triage` from someone who cannot push is dropped and not queued, so it never takes or replaces a queued run. The factory checks live who can push. If GitHub cannot answer, the delivery fails. It is not dropped. A queued run whose start fails stays queued and is tried again. At most four issues are triaged at once.

## The comment

A run posts one comment, under a marker of its own, so a retried step updates it rather than posting it twice. The visible part reads in seconds:

- the headline, such as `Triage: bug confirmed`;
- the summary, cut after the last whole sentence within 60 words (`MAX_SUMMARY_WORDS`); when it was cut, the whole one is in the folded section;
- one status line: the kind, the reproduction status or the recommendation, the confidence, and the state label;
- one sentence each on what the factory did with the issue (the hand-off, who decides a feature request, or that assignment is off), on a possible duplicate, and on the next step, which is the label a writer adds, and that only a writer adds it;
- the reporter's questions in full, under `What I need`, when the run asks them.

Everything else goes into one folded section, `Evidence and reasoning`: the full summary when it was cut, the reproduction, its output, the root cause, the reasons behind a recommendation, and why the comment suggests that label. Agent text is escaped there, so it can neither close the section nor swallow the footer.

A quiet run posts no comment. Where the repository sets `triage.comment_on_writer_features: false`, a feature request from an author who can push gets its labels only, and its report goes to the run's log (`quiet-report`), which the website shows on the run's page. Only a command's run still comments on such a feature, and so does a run that ends `triage: needs info`, with its questions. A quiet run assigns nobody either, and its report says a maintainer decides.

## The bug fast path

A repository can have the factory build a bug with no writer in between. With `triage.fast_path: true` in its [config](environments.md), the hand-off of a bug approves the one-task board it writes, so the build starts. The run adds `plan: approved` itself, records the approval as the hand-off's own (`approval.json`, never a person's), posts the status comment, and the scheduler starts the task. So the issue ends with a `plan:` label, as any bug board does.

The fast path applies only when all of these hold. Otherwise the board waits for a writer's `plan: approved`, as usual. A rule that fails stops the rules after it, in the order below.

- The bug was reproduced, and the root cause is confident. That is the same rule as any hand-off (`shouldHandOff()`).
- An open pull request that closes the issue stops the hand-off. Triage reads the repository's open pull requests live (`openClosingPull()` in `src/pulls.ts`): an open pull request whose body closes the issue (`Closes #43`, and GitHub's other closing keywords) means the work is already under way, so the bug is handed to no one at all, whatever the fast path says. The issue's own build pull request does not count, and any other counts, whoever wrote it.
- The issue is unassigned. Triage reads the assignees live, before it writes the comment and again in each attempt of the hand-off, and it hands an assigned bug to no one.
- The issue is not the factory's own. Triage never approves a board for an issue the App wrote, or for one carrying a `factory:` label, whatever case the repository spells it in (`fastPathAllowed()`). Those are the factory's reports, filed for a person to decide.
- A writer's issue waits. Triage reads live whether the issue's author can push (`hasWriteAccess()`). When they can, the fix is theirs to approve, so the board waits.
- The files the investigation names lie in the repository's paths. With `triage.fast_path_paths` set, the investigation must name at least one file, and every file it names must lie in one of those patterns (`withinPattern()`, the matcher a board task's area uses). Without the key, every path counts.
- The repository is not at its cap. With `triage.fast_path_max_open` set, triage counts the unfinished fast-path boards, and approves no board once the count reaches the cap (`fastPathCap()`). A board counts when the bug hand-off approved it, its `status.json` does not say `done`, and its issue is still open; a board stopped on a person counts too. The count is the last rule, so it reads the boards only once every other rule passed. Without the key, there is no cap.

A read that fails leaves the board unapproved, and the log names the read: the open pull requests, the author's push access, or the boards. Nothing approves a board without its rules checked. The rules read GitHub live when triage decides, before it writes the comment; the hand-off itself reads only the assignees and the plan labels again.

The build looks once more before it opens the pull request. A fast-path board's change must lie in `triage.fast_path_paths`, and a run that would open a new pull request reads the issue again: it must still be open and unassigned, and still have no other open pull request that closes it. So a person who takes the issue while the build works keeps the fix, and the factory does not open a pull request over theirs ([build](build.md#bugs)).

The repository's `agents.plan` switch still applies: with the plan agent off, triage hands nothing over. A person still merges the pull request, unless the policy lets review merge it, as for any planned task. The run's log records `bug-approval`, with whether the repository turns the fast path on, whether the board was approved, the rule that stopped it if one did, and the reads that failed. A bug handed to no one, for its assignees or an open pull request, logs `bug-not-handed-off` with the reason instead. A [shadow run](#shadow-mode) records the same decision in its report: it says whether the fast path would approve the board, or names the rule that would stop it, such as `the issue's author can push to the repository` (`renderShadow()`).

## Shadow mode

With `triage.shadow: true`, triage only investigates and records. A shadow run reads the issue and works in its sandbox as any run does, but it writes nothing to GitHub: no comment, no state or classification label, no assignee, and no hand-off. It creates no label either (`shadowClient()`), so a repository that keeps triage in shadow mode does not get its `triage:` labels from it. A failed shadow run writes nothing too: no `triage: failed` label and no failure comment.

Its report goes to the run's log instead, as `shadow-report`, and the website shows it on the run's page. So you can read what triage would have said before you turn it on, or check a skill change against a repository's real issues.

### Beside another bot

A repository that compares the factory with a bot it already runs may find `.agents/skills/triage/` taken: the bot loads its own skill from there. Commit the factory's skill in a folder of its own, such as `.agents/skills/factory-triage/SKILL.md`, set `triage.skill` to that folder's name in `.agents/environment.json`, and give the skill's front matter a `name` of its own, so a tool that finds skills by name never mixes the two up. The factory then reads only that file as its core skill. Its extras still come from `.agents/skills/triage/<name>/SKILL.md` and `.agents/skills/shared/`. A folder the config names but the repository lacks fails the run, with no fallback to the factory's default skill.

## Using it on a repository

1. Commit a skill at `.agents/skills/triage/SKILL.md`, or in the folder `triage.skill` names ([beside another bot](#beside-another-bot)). [This repository's skill](../../.agents/skills/triage/SKILL.md) is an example.
2. Commit a [`CODEOWNERS`](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-code-owners) file, in `.github/`, the root or `docs/`, so that feature requests reach their owners while `triage.assign_owners` is on, as it is by default. Triage assigns only users, not teams. [This repository's](../../.github/CODEOWNERS) is an example.
3. Make sure the factory serves the repository: the factory's owner owns it, it is public, the App is installed on it, and its default branch has a valid [`.agents/environment.json`](environments.md) that leaves `agents.triage` on. Without the file, or with an invalid one, every agent is off there.
4. Add the [Factory relay workflow](../../.github/workflows/relay.yml), so the repository's issue events reach the factory (step 4 of [Deploy](../../README.md#deploy)).
5. Optionally, set what re-runs triage, the fast path, the comment on a writer's own feature request, assignment to code owners, shadow mode and the label prefixes in `.agents/environment.json` ([environments](environments.md)). Keys it leaves out keep the defaults: a writer's `/triage` and the author's reply re-run triage, no bug board approves itself, every path counts and no cap applies, a writer's feature request gets its comment and its code owners, and priority and area labels are classification labels like any other.
