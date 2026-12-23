# Adding skills and agents

This guide has two parts. Part A is for anyone who wants an agent to behave differently on a repository: you add or change a skill. Part B is for people who work on the factory and want a new agent: it lists every file to touch.

Read [AGENTS.md](../AGENTS.md) and the factory's [AGENTS.md](../apps/factory/AGENTS.md) first. Their rules are the source of truth; this page points to them and does not replace them.

## A. Adding a skill

### What a skill is

A skill tells an agent what to do on one repository. Each agent has one **core skill**, and it may also load **extra skills**:

- The **core skill** is pasted whole into the agent's prompt. Its path is the one the agent's `prompt.ts` names `SKILL_PATH`: `.agents/skills/<agent>/SKILL.md`, and `.agents/skills/captain/answer/SKILL.md` for the captain. For example, the review agent's core skill is `.agents/skills/review/SKILL.md`.
- An **extra skill** stays out of the prompt. Think lists its name and description at the end of the system prompt, and the agent calls Think's `activate_skill` for it when it fits the work. Three places hold extras:
  - `.agents/skills/<name>/SKILL.md` reaches every agent. This is the flat layout that common agent tools share, so the skills a repository already has work as they are;
  - `.agents/skills/<agent>/<name>/SKILL.md` reaches that agent only;
  - `.agents/skills/shared/<name>/SKILL.md` reaches every agent.

The agents are `build`, `captain`, `plan`, `rebase`, `review` and `triage`. A core skill's own path is never an extra: `.agents/skills/build/SKILL.md` is the build agent's core skill, and `.agents/skills/build/<name>/SKILL.md` is an extra only the build agent may load. A flat skill in a folder named after an agent, or in `shared`, is never an extra. Neither is `.agents/skills/bump-deps/SKILL.md`, which the weekly upgrade's build pastes, nor the folder that `triage.skill` names.

Every skill file uses the Agent Skills format. It starts with front matter that has a `name` and a `description`, then a body:

```markdown
---
name: workers-test
description: Write a Workers-runtime test in apps/factory/src/workers-test/. Use when wiring needs a real Workflow or Durable Object.
---

# Workers-runtime tests in my-repo

Read `AGENTS.md` first. ...
```

Think's parser (`parseSkill()` in `agents/skills`) reads the file, so any YAML the format allows works. It refuses a file with no front matter or no `description`. A file with no `name` gets its folder's, and a `name` that is not the folder's still loads. A skill with `disable-model-invocation: true` is not offered to an agent. A core skill is pasted whole into the prompt, front matter included, so only extras go through those checks. See the skills in this repository's [`.agents/skills/`](../.agents/skills/) for real examples.

### A skill with files beside it

A skill's folder may hold scripts or reference files that its body names, as `scripts/decode.mjs`. `activate_skill` gives the body, and says which folder the other files are in. The agent uses the copy in its workspace. On a pull request that copy may be the pull request's own, so the agent runs or reads it as data, never as its instructions.

### The limits

An agent is offered at most 30 extras, the factory's and the repository's together. One extra's file is at most 32 KB, and all of them together at most 256 KB, since one storage entry holds them. A file past a limit is left out, with the limit as its reason in the log, and the run goes on. The list cuts a description at 1,024 characters, the format's own limit.

There is no limit on how many skills a turn loads, but a second load of the same skill in a turn gets a short note instead of its text.

### Where a skill is read from

Every skill is read at the commit the run already trusts, through the GitHub API: never from a sandbox where a pull request's code has run, and never from a pull request's head. So a pull request cannot change how it is reviewed, rebased or built, and it cannot add a skill its reviewer may load. All the agents read through `readSkillsAt()` (`apps/factory/src/steps.ts`), in their `read-skills` step:

- the review and rebase agents read at the commit they work on top of (`prepared.baseSha`);
- the plan, build and triage agents read at the default branch's head (`headSha`);
- the captain reads at the commit its own reads are at, the default branch's head of the repository it answers on;
- the build's self-review turn reads the review agent's skills at the build's `headSha`, in `read-review-skills`, and its loads answer from the `review` set.

The build's bump task also reads `.agents/skills/bump-deps/SKILL.md` beside its core skill, at `headSha`, through `readCoreSkillAt()`: the week's upgrade is that skill's to say, and the factory ships no default for it.

A core skill that is there but unusable — empty, not a regular file, or over 1 MB — fails the run with a message that says so. A missing one is answered by the factory's default, when the factory ships one for that path. An extra skill never fails a run: a bad one is left out of the index and logged as `extra-skill-invalid`, with its path and its reason. A change to a skill takes effect only after it is merged into the default branch.

Committing a skill is the opt-in. There is no list to register: a file in one of the folders above is a skill the agent has, and a file removed is one it no longer has.

### The factory's defaults

A repository that commits no core skill still works. The factory ships one default for each core path, under [`apps/factory/skills/`](../apps/factory/skills/). Each file mirrors the repository path it stands in for, so `apps/factory/skills/captain/answer/SKILL.md` is the default for `.agents/skills/captain/answer/SKILL.md`. There are six, one per agent: `build`, `captain/answer`, `plan`, `rebase`, `review` and `triage`.

- The default is used only when the repository's read answers 404. The run logs `core-skill-default` with the path, so the log says which skill the agent really read.
- A file that is there is never hidden: an empty one, a directory, and one over 1 MB each fail the run, and no default stands in for them.
- A bundled file at an extra path (`apps/factory/skills/<agent>/<name>/SKILL.md` or `apps/factory/skills/shared/<name>/SKILL.md`) is a factory extra, and it reaches the agents its folder names, as a repository's extra does. The factory ships none today; a repository adds its own.

### Which file wins

Two skills can ask for one name, and an index holds one skill per name. The rules, side by side:

- A core skill: the repository's file wins. The factory's default answers only a path the repository does not have.
- An extra skill: the factory's file wins over the repository's.
- Within the repository: the agent's own folder (`.agents/skills/<agent>/<name>/`) wins over `shared/`, and `shared/` wins over a flat skill.
- Within the factory: the same order.

The file that loses is left out of the index, and the run logs `extra-skill-invalid` with `name clash` as its reason.

### The repository's `AGENTS.md` files

A repository's `AGENTS.md` files, the root's and the nested ones, need no setup. The factory calls them guides and gives them to every agent, as common agent tools do:

- The root's guide comes with the answer to the agent's first command or file.
- A nested one comes when a command or a `write_file` first names its folder or a path below it, with every guide between it and the root. The captain's `read_file` brings them too.
- Each comes once while the agent has it. A long conversation cuts old answers short, and a compaction folds them into a summary, so the next file that guide covers brings it back.

The factory reads the paths from the words of a shell command, and follows `cd`. It cannot see a path that a glob, a variable or a script works out. So the first answer also lists the guides that were not loaded, and the prompt tells the agent to name a folder before it works there.

The guides are read where the skills are read: at the commit the run trusts, through the API. So the reviewer of a pull request that changes an `AGENTS.md` follows the base branch's version, and reads the new one as a change to review. They reach the agent in the `repository_guides` field of a tool's answer, apart from the command's own output, so text that a command prints cannot pass itself off as a guide. A guide never changes the factory's own rules, and the agent's skill wins over it.

The limits:

- one guide at most 32 KB;
- at most 100 guides and 512 KB in one run, the shallowest first;
- at most 128 KB in one conversation, the nearest to the file first.

A guide past a limit, or one that is a symbolic link, is not loaded. The agent is told which one, why, and the commit to read it at. The run logs `guides-read` with the guides it holds, `guide-left-out` for each one it does not, and `guides-loaded` each time the agent gets some.

### Skill or `prompt.ts`?

- **The skill** holds what is true for one repository: its commands, its layout, what to upgrade, how to reproduce a bug, what a good review looks for, which paths matter.
- **The agent's `prompt.ts`** holds only rules that apply to every repository: the output format, what the agent must never do, how to treat untrusted text.

If a rule names a path or a command of one repository, it belongs in the skill (or in [`.agents/policy.json`](agents/policy.md) if it is a path an agent may not change). Never put it in `prompt.ts` or `src/protected.ts`.

### Who merges a skill change

Everything under `.agents/` needs a person to merge it. `.agents/` is in `TRIAGE_FORBIDDEN_PREFIXES` (`apps/factory/src/protected.ts`), and the review agent's `mergeDecision()` never merges a change there.

- bump-deps never commits under `.agents/`.
- The plan agent may give a task inside `.agents/skills/` (`PLANNED_SKILLS_PREFIX`) to the build agent. The build agent may build it and open the pull request, but a person still merges it.
- `.agents/policy.json` and `.agents/environment.json` are never built by the factory.

### Adding a skill to your repository

1. Create the file: `.agents/skills/<agent>/SKILL.md` for an agent's core skill, `.agents/skills/<agent>/<name>/SKILL.md` for an extra only that agent may load, or `.agents/skills/<name>/SKILL.md` for one every agent may load. `<agent>` is one of `build`, `captain`, `plan`, `rebase`, `review` or `triage`.
2. Add the front matter, then write what the agent should do on your repository. Start by pointing it to your `AGENTS.md` or contributing guide.
3. Keep it short and concrete: commands to run, files to read, what "done" means.
4. Merge it into the default branch. The next run uses it.
5. Check the run's log (`vpx apps/factory/scripts/logs.ts <id>`): `skill` shows the core skill's path, commit and size, `skills-indexed` names the extras the prompt listed, and `skill-loaded` names each skill the turn loaded.

For each agent's own needs, read its page in [docs/agents/](agents/README.md). To set up the sandbox or limit the paths an agent may change, see [environments](agents/environments.md) and [policy](agents/policy.md).

## B. Adding an agent

An agent is three parts: a Durable Object that holds its conversation and sandbox, a Workflow that runs it step by step, and something that starts it (a webhook, the cron or `POST /run`). Copy the closest existing agent. Triage (`src/triage/`) is the simplest event-driven one; the weekly upgrade's start (`src/filing/`) is the cron one.

Paths below are under `apps/factory/` unless they start with `apps/website/`, `docs/` or `.github/`.

### 1. The agent's folder: `src/<agent>/`

1. `agent.ts`: the Durable Object class.
   - For a run per issue or pull request with a queue, extend `QueuedSandboxAgent<Trigger>` (`src/run-queue.ts`). Set `snapshotName`, `workflow` (the Workflow binding name) and `agentName`, and implement `repository()`, `runId()`, `authority()` and `describeTrigger()`. `src/triage/agent.ts` is a short example.
   - For a run with no queue, extend `SandboxAgent` (`src/sandbox-agent.ts`) directly, and start the Workflow with `this.runWorkflow(...)`.
   - Override `getSystemPrompt()` to return the prompt from `prompt.ts`.
2. `workflow.ts`: the run, a `ThinkWorkflow<Agent, Trigger>` from `@cloudflare/think/workflows`. Start with a reset-conversation step, then prepare (`prepareSandbox()` in `src/steps.ts`), read-skills (`readSkillsAt()`: the core skill and the index of the extras; `storeGuidesAt()`: the `AGENTS.md` files, at the same commit), the agent's turn through `promptTurn()` (`src/turn-prompt.ts`), or, when the factory checks the turn's report, through `promptReportAgain()` (`src/report-again.ts`), which runs the turn through `promptTurn()` and asks for the report again, at most twice, naming the fields the schema refused, then the checks and writes, and cleanup. Never call `step.prompt()` yourself: the helper records the turn's start in a `<name>-turn-start` step, waits with `cancelOnTimeout: false`, and cancels in a `<name>-turn-cancel` step only once the turn passed its own time limit, so a long turn is not cancelled when the Workflows engine puts the waiting instance to sleep. `src/turn-prompt-drift.test.ts` fails a Workflow that calls `step.prompt()` directly.
3. `prompt.ts`: `SYSTEM_PROMPT`, `SKILL_PATH` and the functions that build each step's prompt. The system prompt states `SKILL_RULES` and `GUIDE_RULES`.
4. `report.ts`: the output schema the agent's report tool must match, and the rendering of what reaches GitHub.
5. `webhook.ts`, if GitHub events start it: `route()`, which returns `{ trigger }` or `{ ignore }`, the run id function, and the exported `*_LABEL`, `*_LABELS` or `*_COMMAND` values it routes on. Use the shared helpers in `src/webhook.ts` (`isBot()`, `labelNames()`, `hasLabel()`, `isValidDeliveryId()`).
6. Unit tests beside each pure module, as `*.test.ts` (see step 7).

### 2. The Worker entry and accessor

1. `src/index.ts`: export the agent class and the Workflow class. If events start it, add its `route()` to the dispatch in `POST /webhook` and enqueue on its agent. For a scheduled agent, use `scheduled()` or `POST /run`.
2. `src/agents.ts`: add an accessor that gets the Durable Object by name, for example one per repository (`repo`) or per issue (`` `${repo}#${issue}` ``), and add its switch to `AgentName` and `.agents/environment.json`'s `agents` (`src/environment.ts`). No binding lists the repositories an agent works on: the factory serves every repository of `FACTORY_REPO`'s owner with the App installed and a valid config (`src/served.ts`), so the route checks the repository's switch (`agentEnabled()`), and a cron's loop lists the served repositories with its switch on (`listServedRepositories()`).

### 3. Cloudflare config: `cloudflare.config.ts`

1. A `defineContainer({ name: "factory-<agent>-sandbox", ... })`, if it has a sandbox.
2. Under `exports`: the agent with `exports.durableObject({ storage: "sqlite", container })`, and the Workflow with `exports.workflow({ name: "<agent>", concurrency: { limit: N }, defaultRetention: RETENTION })`. The concurrency limit is how many sandboxes run at once.
3. Under `env`: the Durable Object binding, named after the class in upper snake case (`FooAgent` → `FOO_AGENT`), since the Agents SDK finds a Workflow's agent by that name; and the Workflow binding (`FOO_WORKFLOW`). It needs no repository binding.
4. Each new binding or secret gets a comment in this file and a line in [README.md](../README.md)'s Configuration section, and any workflow that passes it (`.github/workflows/deploy.yml`) changes in the same change. Follow the naming rule in AGENTS.md (Repository).

### 4. Names other code keeps in lists

These lists are by hand. A new agent missing from them still deploys, but some things break or hide it.

1. `src/model.ts`: add the agent's `snapshotName` to `AGENT_NAMES`, or `FACTORY_MODELS` and `.agents/models.json` cannot name it. Update [docs/agents/models.md](agents/models.md), which lists the names, and the `FACTORY_MODELS` comment and README row.
2. `scripts/logs.ts`: add the Workflow name to `WORKFLOWS`, and its run id prefixes to `RUN_ID_PREFIXES`, so `logs.ts` finds its runs.
3. `apps/website/src/agents.ts`: add an entry to `AGENTS` (`id`, `name`, `description`, `workflow`, and `schedule` for a cron agent). The pages under `/agents/$agent` need nothing else.

### 5. The relay, if events start it

1. `.github/workflows/relay.yml`: make sure the events the agent acts on pass its `on:` and `if`. Read the Relay rules in [`apps/factory/AGENTS.md`](../apps/factory/AGENTS.md#relay) first: no checkout, no event text in commands, no `uses:` line.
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
3. `src/<agent>/AGENTS.md`, if the agent has rules of its own, with a line for the folder in the root `AGENTS.md`.
4. `README.md`: what it does, in brief, and its bindings in Configuration.
5. `.agents/skills/<agent>/SKILL.md`, if the factory should run it on this repository (a person merges it; see Part A).

### Security rules to keep

Each of these is in the root [AGENTS.md](../AGENTS.md) or the factory's [AGENTS.md](../apps/factory/AGENTS.md); a new agent must follow all of them.

- **No credentials outside steps.** Never pass a token to the sandbox or the agent's tools, and never return one from a step: step results are stored.
- **The Workflow does every write.** The agent returns data through its report tool. Steps comment, label, push and merge.
- **Log inside `step.do`.** Code outside steps runs again on every replay. Use `log(event, fields)` from `src/log.ts`. Log a turn's result in the next step. Run every turn through `promptTurn()` in `src/turn-prompt.ts`, and never call `step.prompt()` yourself: a turn whose report the factory checks goes through `promptReportAgain()` (`src/report-again.ts`) instead, which runs it through `promptTurn()` and asks again at most twice, naming the fields the schema refused; the helper cancels a turn only once it passed its own time limit, so a wait the engine put to sleep never kills a turn that was working.
- **Fresh conversation.** Every run starts with a reset-conversation step.
- **Untrusted text is data.** Wrap issue, comment and pull request text in a tag, pass it through the prompt's `escapeWrapperTags()`, and add any new tag to `WRAPPED_TAGS` in `src/compaction.ts`, so compaction never copies it into a summary.
- **Text to GitHub goes through `src/markdown.ts`**: `neutralize()` or `agentMarkdown()` for prose, `neutralizeTitle()` for titles, `inlineCode()` and `fence()` for code and paths.
- **Check permissions live.** Never trust the webhook payload for who may run something. Use `hasWriteAccess` in the queue and again in the run. An untrusted trigger never displaces a pending one (`decide()` in `src/run-queue-decision.ts`).
- **Writes to repositories obey the floor.** If the agent commits, check its paths against `src/protected.ts` and the repository's policy (`src/policy.ts`, read with `readPolicy()` at `headSha` through the API), and move branches only by compare-and-swap (`moveBranch()` in `src/changes.ts`).
- **Merges stay with review.** Only `mergeDecision()` in `src/review/report.ts` decides what merges. A new agent hands its pull request to review rather than merging it.
