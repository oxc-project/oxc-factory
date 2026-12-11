# Adding skills and agents

This guide has two parts. Part A is for anyone who wants an agent to behave differently on a repository: you add or change a skill. Part B is for people who work on the factory and want a new agent: it lists every file to touch.

Read [AGENTS.md](../AGENTS.md) first. Its Rules sections are the source of truth; this page points to them and does not replace them.

## A. Adding a skill

### What a skill is

A skill tells an agent what to do on one repository. It is one Markdown file:

```
.agents/skills/<agent>/SKILL.md
```

Each agent reads exactly one path, named `SKILL_PATH` in its `prompt.ts`. For example, the review agent reads `.agents/skills/review/SKILL.md`. The factory has no list of skills to register: if the file is at that path, the agent uses it.

The file uses the Agent Skills format. It starts with front matter that has a `name` and a `description`:

```markdown
---
name: review
description: Review a pull request in my-repo. Use when checking a change for bugs, tests and style.
---

# Reviewing pull requests in my-repo

Read `AGENTS.md` first. ...
```

The factory does not parse the front matter. It puts the whole file in the agent's prompt, wrapped as data. Keep the front matter anyway, so other tools can find the skill. See the skills in this repository's [`.agents/skills/`](../.agents/skills/) for real examples.

### Skill or `prompt.ts`?

- **The skill** holds what is true for one repository: its commands, its layout, what to upgrade, how to reproduce a bug, what a good review looks for, which paths matter.
- **The agent's `prompt.ts`** holds only rules that apply to every repository: the output format, what the agent must never do, how to treat untrusted text.

If a rule names a path or a command of one repository, it belongs in the skill (or in [`.agents/policy.json`](agents/policy.md) if it is a path an agent may not change). Never put it in `prompt.ts` or `src/protected.ts`.

### Where the skill is read from

The agent reads the skill from the default branch, never from a pull request and never from a sandbox where a pull request's code has run. So a pull request cannot change how it is reviewed or rebased.

- The review, rebase, plan and build agents read it through the GitHub API with `readSkillAt()` (`apps/factory/src/steps.ts`), in their `read-skill` step. Review and rebase read it at the commit they work on top of (`prepared.baseSha`); plan and build at the default branch's head (`headSha`).
- The bump-deps and triage agents read it with `SandboxAgent.readSkill()`, from a fresh clone of the default branch's head, where no pull request's code has run.

A missing skill fails the run with a message that says so. Through the API, so does an empty one, one that is not a regular file, or one over 1 MB. A change to a skill takes effect only after it is merged into the default branch.

### Who merges a skill change

Everything under `.agents/` needs a person to merge it. `.agents/` is in `TRIAGE_FORBIDDEN_PREFIXES` (`apps/factory/src/protected.ts`), and the review agent's `mergeDecision()` never merges a change there.

- bump-deps never commits under `.agents/`.
- The plan agent may give a task inside `.agents/skills/` (`PLANNED_SKILLS_PREFIX`) to the build agent. The build agent may build it and open the pull request, but a person still merges it.
- `.agents/policy.json` and `.agents/environment.json` are never built by the factory.

### Adding a skill to your repository

1. Create `.agents/skills/<agent>/SKILL.md`, where `<agent>` is one of `bump-deps`, `triage`, `review`, `plan`, `build` or `rebase`.
2. Add the front matter, then write what the agent should do on your repository. Start by pointing it to your `AGENTS.md` or contributing guide.
3. Keep it short and concrete: commands to run, files to read, what "done" means.
4. Merge it into the default branch. The next run uses it.
5. Check the run's log (`vpx apps/factory/scripts/logs.ts <id>`): the `skill` event shows the text the agent got.

For each agent's own needs, read its page in [docs/agents/](agents/README.md). To set up the sandbox or limit the paths an agent may change, see [environments](agents/environments.md) and [policy](agents/policy.md).

## B. Adding an agent

An agent is three parts: a Durable Object that holds its conversation and sandbox, a Workflow that runs it step by step, and something that starts it (a webhook, the cron or `POST /run`). Copy the closest existing agent. Triage (`src/triage/`) is the simplest event-driven one; bump-deps (`src/bump-deps/`) is the cron one.

Paths below are under `apps/factory/` unless they start with `apps/website/`, `docs/` or `.github/`.

### 1. The agent's folder: `src/<agent>/`

1. `agent.ts`: the Durable Object class.
   - For a run per issue or pull request with a queue, extend `QueuedSandboxAgent<Trigger>` (`src/run-queue.ts`). Set `snapshotName`, `workflow` (the Workflow binding name) and `agentName`, and implement `repository()`, `runId()`, `authority()` and `describeTrigger()`. `src/triage/agent.ts` is a short example.
   - For a run with no queue, extend `SandboxAgent` (`src/sandbox-agent.ts`) directly, as `BumpAgent` does, and start the Workflow with `this.runWorkflow(...)`.
   - Override `getSystemPrompt()` to return the prompt from `prompt.ts`.
2. `workflow.ts`: the run, a `ThinkWorkflow<Agent, Trigger>` from `@cloudflare/think/workflows`. Start with a reset-conversation step, then prepare (`prepareSandbox()` in `src/steps.ts`), read-skill, the agent's turn (`step.prompt`), the checks and writes, and cleanup.
3. `prompt.ts`: `SYSTEM_PROMPT`, `SKILL_PATH` and the functions that build each step's prompt.
4. `report.ts`: the output schema the agent's report tool must match, and the rendering of what reaches GitHub.
5. `webhook.ts`, if GitHub events start it: `route()`, which returns `{ trigger }` or `{ ignore }`, the run id function, and the exported `*_LABEL`, `*_LABELS` or `*_COMMAND` values it routes on. Use the shared helpers in `src/webhook.ts` (`isBot()`, `labelNames()`, `hasLabel()`, `isValidDeliveryId()`).
6. Unit tests beside each pure module, as `*.test.ts` (see step 7).

### 2. The Worker entry and accessor

1. `src/index.ts`: export the agent class and the Workflow class. If events start it, add its `route()` to the dispatch in `POST /webhook` and enqueue on its agent. For a scheduled agent, use `scheduled()` or `POST /run`.
2. `src/agents.ts`: add an accessor that gets the Durable Object by name, for example one per repository (`env.TARGET_REPO`) or per issue (`` `${repo}#${issue}` ``).

### 3. Cloudflare config: `cloudflare.config.ts`

1. A `defineContainer({ name: "factory-<agent>-sandbox", ... })`, if it has a sandbox.
2. Under `exports`: the agent with `exports.durableObject({ storage: "sqlite", container })`, and the Workflow with `exports.workflow({ name: "<agent>", concurrency: { limit: N }, defaultRetention: RETENTION })`. The concurrency limit is how many sandboxes run at once.
3. Under `env`: the Durable Object binding, named after the class in upper snake case (`FooAgent` → `FOO_AGENT`), since the Agents SDK finds a Workflow's agent by that name; the Workflow binding (`FOO_WORKFLOW`); and a repository binding such as `FOO_REPO` if it needs one.
4. Each new binding or secret gets a comment in this file and a line in [README.md](../README.md)'s Configuration section, and any workflow that passes it (`.github/workflows/deploy.yml`) changes in the same change. Follow the naming rule in AGENTS.md (Repository).

### 4. Names other code keeps in lists

These lists are by hand. A new agent missing from them still deploys, but some things break or hide it.

1. `src/model.ts`: add the agent's `snapshotName` to `AGENT_NAMES`, or `FACTORY_MODELS` and `.agents/models.json` cannot name it. Update [docs/agents/models.md](agents/models.md), which lists the names, and the `FACTORY_MODELS` comment and README row.
2. `scripts/logs.ts`: add the Workflow name to `WORKFLOWS`, and its run id prefixes to `RUN_ID_PREFIXES`, so `logs.ts` finds its runs.
3. `apps/website/src/agents.ts`: add an entry to `AGENTS` (`id`, `name`, `description`, `workflow`, and `schedule` for a cron agent). The pages under `/agents/$agent` need nothing else.

### 5. The relay, if events start it

1. `.github/workflows/relay.yml`: make sure the events the agent acts on pass its `on:` and `if`. Read the Relay rules in AGENTS.md first: no checkout, no event text in commands, no `uses:` line.
2. `src/relay.test.ts`: import the new `webhook.ts`, add it to `ROUTE_MODULES`, and add its route to `routes()`. It collects exported `*_LABEL`, `*_LABELS` and `*_COMMAND` values by itself, but only from modules it imports.

### 6. The Workers-runtime test config

1. `src/workers-test/cloudflare.config.ts`: declare the agent without a container, and add the same bindings as production.
2. `src/workers-test/worker.ts`: subclass the agent to override only the `container` accessor, returning `fakeSandbox()`, and re-export the Workflow.

### 7. Tests

1. Node unit tests, `*.test.ts` next to pure modules (routes, report schemas, decisions), importing from `vite-plus/test`.
2. Workers-runtime tests in `src/workers-test/workflows/` (or `queues/`, `webhook/`) for the Workflow's steps, the Durable Object and the webhook path. See [docs/workers-tests.md](workers-tests.md) for `startRun()`, `trackRun()` and the fakes.
3. Run `vp run ready` before you finish. It runs both groups.

### 8. Docs

1. `docs/agents/<agent>.md`: how it works, step by step, and what a repository commits to use it.
2. `docs/agents/README.md`: a line linking it.
3. `AGENTS.md`: the agent's entry in the code map, with its steps, and a Rules section if it has rules of its own.
4. `README.md`: what it does, in brief, and its bindings in Configuration.
5. `.agents/skills/<agent>/SKILL.md`, if the factory should run it on this repository (a person merges it; see Part A).

### Security rules to keep

Each of these is in AGENTS.md's Rules; a new agent must follow all of them.

- **No credentials outside steps.** Never pass a token to the sandbox or the agent's tools, and never return one from a step: step results are stored.
- **The Workflow does every write.** The agent returns data through its report tool. Steps comment, label, push and merge.
- **Log inside `step.do`.** Code outside steps runs again on every replay. Use `log(event, fields)` from `src/log.ts`. Log a `step.prompt` result in the next step.
- **Fresh conversation.** Every run starts with a reset-conversation step.
- **Untrusted text is data.** Wrap issue, comment and pull request text in a tag, pass it through the prompt's `escapeWrapperTags()`, and add any new tag to `WRAPPED_TAGS` in `src/compaction.ts`, so compaction never copies it into a summary.
- **Text to GitHub goes through `src/markdown.ts`**: `neutralize()` or `agentMarkdown()` for prose, `neutralizeTitle()` for titles, `inlineCode()` and `fence()` for code and paths.
- **Check permissions live.** Never trust the webhook payload for who may run something. Use `hasWriteAccess` in the queue and again in the run. An untrusted trigger never displaces a pending one (`decide()` in `src/run-queue-decision.ts`).
- **Writes to repositories obey the floor.** If the agent commits, check its paths against `src/protected.ts` and the repository's policy (`src/policy.ts`, read with `readPolicy()` at `headSha` through the API), and move branches only by compare-and-swap (`moveBranch()` in `src/changes.ts`).
- **Merges stay with review.** Only `mergeDecision()` in `src/review/report.ts` decides what merges. A new agent hands its pull request to review rather than merging it.
