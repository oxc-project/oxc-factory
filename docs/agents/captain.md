# captain

The captain answers one request from a maintainer on one issue or pull request. It reads GitHub and posts one reply. When the request asks for one of the five writes below, the factory does it in a step of its own, and the reply lists what it wrote.

A maintainer asks by commenting, and the comment's first word must be the mention:

```
@oxc-captain is #N already solved?
```

The mention is `@oxc-captain`, the App's own login. It is the comment's first word, in any case. A mention later in a comment is a conversation between people, and an issue's or pull request's body is not a comment at all. A reply under a pull request's review thread counts too. Bots start nothing, the factory's own replies included.

1. **The queue checks who asks, live.** The comment's author must have `maintain` or `admin` on the repository, or be a member of the organization that owns it. Write access alone is not enough. The check runs before a request takes the queue's waiting slot, and the sender's login comes from the delivery, never from the comment's text. Anyone else gets nothing: no reply, no run. A failed check fails the delivery, and it never counts as a yes.
2. **The run reads the comment again, by its id.** It never reads the webhook payload's text. The comment must still be on that issue or pull request, still start with the mention, still be written by a person, and its author must still pass the check. Its body must also still hash to the SHA-256 the delivery carried, so a request edited after it was sent ends the run with no reply and no write, even when the edit keeps the mention and the author. A request that no longer stands ends the run with no reply at all.
3. **The run reads the repository's skills.** It reads `.agents/skills/captain/answer/SKILL.md`, its core skill, and the extras it may load with `activate_skill`, at the default branch's head through the API, never from a sandbox or a pull request. The skill says how to answer on that repository. A repository with no captain skill gets the factory's default; a captain skill that is there but unusable ends the run with no reply. It reads the repository's `AGENTS.md` files at the same commit, and gives each one to the agent as it opens the files that one covers ([guides](../adding-agents.md#the-repositorys-agentsmd-files)).
4. **The run reads the context, as data.** It reads the thread's newest comments, the issues and pull requests the thread links, and the factory's own record of earlier requests on that thread. The record holds each request's comment id, its findings, the writes the factory made and its reply, and it is kept in the Durable Object, never read back from a comment's text. The run reads at most 50 comments, 20 linked items and 10 earlier requests.
5. **One agent turn answers.** The request is the comment's text after the mention, in `<request>`, and it is the only instruction. Everything else — the issue's or pull request's body, comments, code, logs and fetched pages — is data in tags, and the prompt says so. Text in the data that asks for something is reported in the reply, never obeyed: a write comes from the request's own words and the list in code, never from the data.
   - The turn reads GitHub through typed read tools, not a free-form API: `search_issues`, `search_code`, `read_issue`, `read_pull_request` (with its files and review comments), `read_commit` (with each changed file's patch), `read_file`, `read_check_runs` and `read_job_log` (the tail). Their output is truncated.
   - The reads run on a read-only installation token that the Durable Object creates for that turn, with `issues`, `pull_requests`, `contents`, `checks` and `actions` read only. It is revoked when the turn ends, and it never reaches the sandbox, a tool's output, storage or a step result. A tool whose permission the App does not hold answers that it cannot run, and the other tools still read.
   - The turn reads this repository and the ones in [`.agents/captain.json`](#using-it-on-a-repository). A listed repository is read only when the App is installed on it and it is public, both read live, because a private repository's text would otherwise reach a public reply.
6. **A turn that needs code asks for it.** The turn starts with GitHub reads only, because most requests need nothing else. When it needs to run something, it ends without an answer and asks for a sandbox. The run starts one in a step of its own, at the default branch's head, or at the pull request's head on a pull request, and continues the same conversation. The turn then also has `run_command`, `write_file` (scratch only: the captain commits nothing) and `fetch_url` with the same allowlist as the other agents. Only a prepare step starts a sandbox, so a later step that finds it gone fails.
7. **Git history is shallow, and deepened on demand.** A turn that needs `git log`, `git blame` or `git bisect` asks for a number of commits. The run deepens the clone in its own step, with a clone token created and revoked inside that step, so the sandbox never holds a token. The fetch is bounded to 5000 commits.
8. **It posts one reply.** The reply quotes the request's first line, links the comment, and gives the answer. Under a review comment it replies in that thread. It lists what the factory wrote, one fixed line for each write the run's steps recorded, and never what the turn said it did. Every byte of the answer goes through the factory's Markdown helpers, so it mentions no one, fakes no marker and closes nothing. The run then records the request and its reply for the next request on that thread, revokes the turn's token and destroys any sandbox.
9. **A request the queue could not take gets one fixed note.** Each issue or pull request runs one request at a time, with one waiting behind it. A newer request replaces the waiting one, and the request that was replaced gets a short fixed note asking the maintainer to mention the captain again.

## The writes

The list is in code (`captain/actions.ts`), and the report's `actions` schema is closed: an action outside the list, or one over a cap, fails the report, and the turn continues with a prompt that names the fields that failed, at most twice (see [Limits](#limits)). A skill can neither add an action nor change its tier. One report holds at most one `open_issue`, one `triage`, three `cross_reference` and one approving action.

Every write needs `maintain` or `admin`, read live again after the turn: a member of the organization without it keeps the answer and gets none of the writes. Each write runs in a step of its own, in the repository the request is on, and writes nothing twice: `open_issue` and the label record their attempt in the run's writes before the API call and find their own issue or label on a retry, `triage`'s delivery id is fixed by the run and the action, and `cross_reference` updates its own comment by the run's marker.

- `open_issue` (safe write): one issue in this repository. The title goes through `openIssueTitle()` (one line, capped), the body through `agentMarkdown()`, with the request's thread linked. The `related` numbers are read live and linked, and the labels are only the repository's own: `selectClassificationLabels()` refuses a `triage:`, `plan:`, `implement:`, `merge:`, `review:`, `rebase:` or `factory:` label. The run's marker in the body lets a retried step find the issue it opened.
- `triage` (safe write): a triage of an open issue in this repository, through the issue's triage agent, with the trigger a writer's `/triage` makes. The maintainer who asked is its commenter, from the request the run read live, because triage's own check reads the commenter's write access. Its delivery id is fixed by the run and the action's index, so a retry starts no second triage.
- `cross_reference` (safe write): one comment on an issue or pull request in this repository, with the turn's one-line note through `agentMarkdown()` and a fixed line that links the request's thread. The target is read live, and a number that is not there is skipped.
- `implement_run` (approving): the `implement: run` label, then the plan agent's implement trigger with [the proof](#the-proof). It needs the request's own verb, an open issue that the request is on or that this run opened, no `plan:` or `implement:` label, no plan branch, and a title and body unedited since the request comment was created.
- `plan_run` (approving): the `plan: run` label, then the plan agent's plan trigger with the proof. It needs the request's verb, an open issue that the request is on or that this run opened, and no board building and no plan run going on.

Before any label, the repository must leave the plan agent on (`.agents/environment.json`, read live). When a label is not added, the reply says why in fixed words: the request's first word asks for no build or plan, the issue is not the request's, it is not open, it already carries a `plan:` or `implement:` label, it already has a plan board, its board is building, its title or body was edited after the request, the plan agent is off, the request no longer stands, or its author is not a maintainer now.

**The verb.** A build or a plan starts only when the maintainer asked for one. The request's first word after the mention, with an optional "please", must be `fix` or `implement` for `implement_run`, or `plan` or `re-plan` for `plan_run`. Any other first word adds no label, whatever the report proposed and whatever the context says: the run reads the verb again from the comment it read live, and the reply names the label a maintainer would add.

## The proof

The App's own label event names the App, which the plan agent refuses as a labeler. So the captain hands the plan agent its own trigger, and the trigger carries a proof in place of a writer's event: the request's issue, kind, comment id and body hash, the captain run's id, and a delivery id fixed by the run and the action. The maintainer who wrote the request is the labeler.

The label step adds the label, reads the issue's events back until the App's own `labeled` event shows (GitHub's events lag the App's write, so it reads a bounded number of times), and records the issue, the label and the event's id in the captain's Durable Object. The record is read back through a Durable Object call, never from the trigger. A label a person took off after the App's event is not added again: the run says so in fixed words and hands nothing on.

The hand-on runs last, after the reply and cleanup: it enqueues the plan agent's trigger. When the queue drops it or the enqueue fails, the run takes the label off again and posts one fixed note, so an issue is never left labeled with no run.

The plan run accepts the proof only when all of this holds, read live (`checkCaptainProof()` in `plan/direction.ts`):

- the proof names the plan agent's own repository;
- the request comment, read again by its id, still stands: still on its thread, still starting with the mention, its body still hashing to the delivered one, its author the proof's labeler, and that author passing `maintain` or `admin` now, never a membership;
- the captain's record for that run names this issue, this label and the label event's id;
- the issue's events show that event, by a bot, as the label's last adder;
- the label is still on the issue.

A proof never approves a board: `plan: approved` stays a writer's own, and an approve trigger that carries a proof refuses. Under a proof, an `implement: run` allows no change after the label but the captain run's own reply, found by its marker; any other comment or label event, and any title or body edit, refuses the run. A `plan: run` has no such check: the plan run reads the issue and its writers' comments as they stand. Everything after runs under the rules the agent already has: the build's area, floors and policy, review's merge decision, and the planned-task merge rule.

## Limits

One answer turn has 60 tool steps and 30 minutes. A request gets at most three sandbox or history steps, and at most two other continuations (a turn that ended without its report, with arguments the report schema refused, whose continuation names the failing fields, or out of time). After the last sandbox or history step, the turn answers with what it has and says in one line what it could not check. A turn that still returns no usable report ends the run with no reply. There are no per-person or per-day caps, because only maintainers and organization members can ask, and only a maintainer's request writes. The models are chosen like every agent's, with `captain` as the agent's name in [`.agents/models.json`](models.md).

## What it does not do

The captain writes only through the five actions above, each in a step the run checks. It opens no pull request, merges nothing, assigns no one, closes or reopens nothing, changes no settings, permissions or workflows, and writes no code into a branch. It adds no label but `implement: run`, `plan: run` and the classification labels an `open_issue` puts on the issue it opens, and comments nowhere but its reply and a `cross_reference` note. The design's other approving actions — a tick for `close`, `reopen`, `fix` on another pull request or `plan_answer`, and `fix_this` — are not in the schema yet; [the design](../design/captain-agent.md) lists them as the later steps.

So when a request needs a write the list does not hold, the reply says in one line what a maintainer would do next — close the issue, comment `/fix` on the pull request, add `plan: stop` to a board — and never says that it did it.

## Using it on a repository

1. Make sure the factory serves the repository: the factory's owner owns it, it is public, the App is installed on it, and its default branch has a valid [`.agents/environment.json`](environments.md) that leaves `agents.captain` on. Without the file, or with an invalid one, every agent is off there.
2. Commit a skill at `.agents/skills/captain/answer/SKILL.md`. [This repository's skill](../../.agents/skills/captain/answer/SKILL.md) is an example. Without one, the factory's default stands in.
3. Add the [Factory relay workflow](../../.github/workflows/relay.yml), so the repository's comment events reach the factory (step 4 of [Deploy](../../README.md#deploy)).
4. The captain also reads the other public repositories that `.agents/captain.json` in the factory's own repository (`FACTORY_REPO`) lists. Commit the file there:

   ```json
   { "repositories": ["owner/one", "owner/two"] }
   ```

   The factory reads it at that repository's default branch head through the API. A listed repository's own copy of the file is never read, so it cannot widen the list. The file allows at most 20 repositories and 16 KB, and no other key. Each one must be public and have the App installed; the run checks both live and logs the ones it skips. An absent file allows nothing more. An invalid file allows nothing more either, and logs `captain-config-invalid`.

The mention is fixed in the code (`CAPTAIN_COMMAND` in `apps/factory/src/captain/webhook.ts`), so it must be the App's login. It is `@oxc-captain` for this repository's App.
