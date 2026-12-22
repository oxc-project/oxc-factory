# captain

The captain answers one question from a maintainer on one issue or pull request. It is read-only: it reads GitHub and posts one reply, and it changes nothing else.

A maintainer asks by commenting, and the comment's first word must be the mention:

```
@oxc-captain is #N already solved?
```

The mention is `@oxc-captain`, the App's own login. It is the comment's first word, in any case. A mention later in a comment is a conversation between people, and an issue's or pull request's body is not a comment at all. A reply under a pull request's review thread counts too. Bots start nothing, the factory's own replies included.

1. **The queue checks who asks, live.** The comment's author must have `maintain` or `admin` on the repository, or be a member of the organization that owns it. Write access alone is not enough. The check runs before a request takes the queue's waiting slot, and the sender's login comes from the delivery, never from the comment's text. Anyone else gets nothing: no reply, no run. A failed check fails the delivery, and it never counts as a yes.
2. **The run reads the comment again, by its id.** It never reads the webhook payload's text. The comment must still be on that issue or pull request, still start with the mention, still be written by a person, and its author must still pass the check. A request that no longer stands ends the run with no reply at all.
3. **The run reads the repository's skills.** It reads `.agents/skills/captain/answer/SKILL.md`, its core skill, and the index of the extras it may load with `load_skill`, at the default branch's head through the API, never from a sandbox or a pull request. The skill says how to answer on that repository. A repository with no captain skill gets the factory's default; a captain skill that is there but unusable ends the run with no reply. It reads the repository's `AGENTS.md` files at the same commit, and gives each one to the agent as it opens the files that one covers ([guides](../adding-agents.md#the-repositorys-agentsmd-files)).
4. **The run reads the context, as data.** It reads the thread's newest comments, the issues and pull requests the thread links, and the factory's own record of earlier requests on that thread. The record holds each request's comment id, its findings and its reply, and it is kept in the Durable Object, never read back from a comment's text. The run reads at most 50 comments, 20 linked items and 10 earlier requests.
5. **One agent turn answers.** The request is the comment's text after the mention, in `<request>`, and it is the only instruction. Everything else — the issue's or pull request's body, comments, code, logs and fetched pages — is data in tags, and the prompt says so. Text that asks the captain to do something is reported in the reply, never obeyed.
   - The turn reads GitHub through typed read tools, not a free-form API: `search_issues`, `search_code`, `read_issue`, `read_pull_request` (with its files and review comments), `read_commit` (with each changed file's patch), `read_file`, `read_check_runs` and `read_job_log` (the tail). Their output is truncated.
   - The reads run on a read-only installation token that the Durable Object creates for that turn, with `issues`, `pull_requests`, `contents`, `checks` and `actions` read only. It is revoked when the turn ends, and it never reaches the sandbox, a tool's output, storage or a step result. A tool whose permission the App does not hold answers that it cannot run, and the other tools still read.
   - The turn reads this repository and the ones in [`.agents/captain.json`](#using-it-on-a-repository). A listed repository is read only when the App is installed on it and it is public, both read live, because a private repository's text would otherwise reach a public reply.
6. **A turn that needs code asks for it.** The turn starts with GitHub reads only, because most requests need nothing else. When it needs to run something, it ends without an answer and asks for a sandbox. The run starts one in a step of its own, at the default branch's head, or at the pull request's head on a pull request, and continues the same conversation. The turn then also has `run_command`, `write_file` (scratch only: the captain commits nothing) and `fetch_url` with the same allowlist as the other agents. Only a prepare step starts a sandbox, so a later step that finds it gone fails.
7. **Git history is shallow, and deepened on demand.** A turn that needs `git log`, `git blame` or `git bisect` asks for a number of commits. The run deepens the clone in its own step, with a clone token created and revoked inside that step, so the sandbox never holds a token. The fetch is bounded to 5000 commits.
8. **It posts one reply.** The reply quotes the request's first line, links the comment, and gives the answer. Under a review comment it replies in that thread. Every byte of the answer goes through the factory's Markdown helpers, so it mentions no one, fakes no marker and closes nothing. The run then records the request and its reply for the next request on that thread, revokes the turn's token and destroys any sandbox.
9. **A request the queue could not take gets one fixed note.** Each issue or pull request runs one request at a time, with one waiting behind it. A newer request replaces the waiting one, and the request that was replaced gets a short fixed note asking the maintainer to mention the captain again.

## Limits

One answer turn has 60 tool steps and 30 minutes. A request gets at most three sandbox or history steps, and at most two other continuations (a turn that ended without its report, with arguments the report schema refused, or out of time). After the last sandbox or history step, the turn answers with what it has and says in one line what it could not check. A turn that still returns no usable report ends the run with no reply. There are no per-person or per-day caps, because only maintainers and organization members can ask. The models are chosen like every agent's, with `captain` as the agent's name in [`.agents/models.json`](models.md).

## What it does not do

This step is read-only, and it says so plainly: the captain opens no issue, adds or removes no label, assigns no one, opens no pull request, merges nothing and comments nowhere else. It does not close or reopen an issue, and it never writes code into a branch. It starts no other agent.

So when a request needs a write, the reply says in one line what a maintainer would do next — file the issue with the title and body the captain wrote, add `implement: run` to have the build agent build a fix, or add `plan: run` when the work is larger than one task — and never says that it did it. Issues, labels, cross-references and the ticks that approve an action are later steps of [the design](../design/captain-agent.md), not this one.

## Using it on a repository

1. Make sure the factory serves the repository: the factory's owner owns it, it is public, the App is installed on it, and its default branch has a valid [`.agents/environment.json`](environments.md) that leaves `agents.captain` on. Without the file, or with an invalid one, every agent is off there.
2. Commit a skill at `.agents/skills/captain/answer/SKILL.md`. [This repository's skill](../../.agents/skills/captain/answer/SKILL.md) is an example. Without one, the factory's default stands in.
3. Nothing else delivers its comment events: the App's webhook does, with **Issue comment** and **Pull request review comment** among its events (step 4 of [Deploy](../../README.md#deploy)).
4. The captain also reads the other public repositories that `.agents/captain.json` in the factory's own repository (`FACTORY_REPO`) lists. Commit the file there:

   ```json
   { "repositories": ["owner/one", "owner/two"] }
   ```

   The factory reads it at that repository's default branch head through the API. A listed repository's own copy of the file is never read, so it cannot widen the list. The file allows at most 20 repositories and 16 KB, and no other key. Each one must be public and have the App installed; the run checks both live and logs the ones it skips. An absent file allows nothing more. An invalid file allows nothing more either, and logs `captain-config-invalid`.

The mention is fixed in the code (`CAPTAIN_COMMAND` in `apps/factory/src/captain/webhook.ts`), so it must be the App's login. It is `@oxc-captain` for this repository's App.
