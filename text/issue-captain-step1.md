Title: Captain step 1: a read-only `@oxc-captain` that answers maintainers

## Goal

A maintainer can mention `@oxc-captain` in an issue or pull request comment and get one reply that answers the request: find related issues, say whether something is already solved, explain code, or investigate a regression (with a sandbox and git history when it needs them). This step only reads and replies. It opens no issue, adds no label and takes no other action; those are steps 2 and 3.

The design is `docs/design/captain-agent.md`. This direction covers its step 1 (§11 rows 1a and 1b) as one board: §1 Shape, §2 Trigger, §3's Read tier, §5 The turn, §6 Prompt injection, §7 Reuse, §8 Security, and decisions A–F and H in §10.

## Constraints

- Only a mention of `@oxc-captain` triggers a run, and only from someone with the `maintain` or `admin` role on the repository, checked live (`hasMaintainAccess()`), in the queue and again in the run. The request comment is re-read by its id; nothing is taken from the webhook payload. Anyone else's mention does nothing.
- The only instructions are the text of that comment. Everything else the captain reads (issue and pull request bodies, other comments, code, logs, fetched pages, other repositories) is data, wrapped as data in the prompt.
- GitHub reads use a read-only token created per turn and kept in the Durable Object, never in the sandbox, a tool result or a step result. It covers this repository plus the repositories listed in `.agents/captain.json` read from the factory's own repository; each listed repository must have the App installed and be public, checked live.
- The turn starts without a sandbox. It asks for a sandbox or more history only when it needs them; the Workflow prepares the sandbox (or deepens the clone, within a bound) in its own step and continues the turn. `prepare()` stays the only thing that starts a sandbox.
- The reply goes through `src/markdown.ts`. It mentions no one and writes nothing but the one reply comment.
- No per-day caps (maintainers only); the turn keeps step and time limits.
- `.github/workflows/relay.yml` needs a clause for the mention. The factory cannot commit under `.github/`, so that change is a draft for a writer to apply; `relay.test.ts` covers the new event shape.
- Follow every rule in AGENTS.md, and `docs/adding-agents.md` for the new agent (bindings, Workflow, Durable Object, route, website registry, docs page, tests in both groups).

## Done when

- A maintainer's `@oxc-captain is #N already solved?` gets one reply that names the commit or pull request that solved it, or says it is not solved and why.
- A regression request makes the turn ask for a sandbox and history, and the reply names the commit that introduced it.
- A mention by a writer without `maintain`, by an outsider, or inside an issue body does nothing; an issue body that tells the captain to do something is treated as data. Each has a test.
- The read token never reaches the sandbox, a tool result or a step result (a test checks it).
- `vp run ready` passes, Workers-runtime tests included.

## Out of scope

Opening issues, adding labels, `/fix`, ticks, closing or reopening (steps 2 and 3); skills routing beyond the one default skill; budgets.
