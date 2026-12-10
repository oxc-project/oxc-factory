Measure models with an eval set and choose the model per agent

### Goal

The factory can measure how well a model does each agent's work, and an operator or a repository chooses the model per agent from that evidence. Long turns stop failing on a full context.

This is phase 2 of `docs/design/factory-improvement-plan.md` (§3A, §4). On #43, four of the planner's nine runs failed or were refused, and t05 failed twice, each found on the live board and fixed one at a time (§1A). On #107, both Workers AI models ended build turns without the report tool until #110 and #111 (`tool-call-nudge`) worked around it. Phase 0 added per-turn metrics (`turn-end`, #98) and transient resumes (#99), but there is still no set of tasks to compare a model, prompt or limit change on, and the model per agent is fixed in code (`DEFAULT_MODELS` and `BUILD_MODELS` in `apps/factory/src/model.ts`).

Three parts, as the note decided:

- **Context compaction (A3).** Turn on Think's reactive compaction for the agents, and classify Workers AI's 413 as a context overflow (`classifyTurnError()` in `src/turn-error.ts`), so a turn that fills its context is compacted and goes on instead of failing. #65's reading of F11 names this as the likeliest cause of the planner's "did not finish" runs.
- **An eval set (A5).** Ten to twenty cases with known good outcomes from the factory's own history (#43's t01–t04, #107's tasks, the #72 fix, earlier triage fixes, and directions for the planner), run against a model, prompt or limit by a manually started Actions workflow in this repository. Each run is scored on: run finished, board passed `validatePlan()` first time, task built within its step budget, review verdict, `vp run ready` passed. It reports per case and per model, comparable between runs.
- **Per-agent model choice (#73).** The model each agent uses is configuration rather than code: a factory default per agent, and a repository's choice per agent from a file read through the API at the default branch's head, limited to models the factory allows. #73 lists the open questions (where the file lives, what an invalid choice does); the board should ask them. The defaults it ships with are the ones the eval picks.

### Constraints

- The eval workflow is a manual `workflow_dispatch` under `.github/workflows/`. The factory only drafts `.github/` changes, which a person applies, so plan the workflow file as its own draft task and keep the runner script and the cases outside `.github/`, where the factory can build and test them.
- The eval reaches models only through the AI Gateway, with the existing `AI_GATEWAY_ACCOUNT_ID` and `AI_GATEWAY_API_TOKEN` Actions secrets. No secret, token or account id in any file in the repository. It writes nothing to GitHub or Cloudflare beyond its own run's summary and artifacts; it does not deploy, and it does not run on push or pull requests.
- Models are Workers AI models through the AI Gateway (`createAI` in `src/model.ts`); models from other providers are out of scope.
- Compaction must not lose what the factory relies on: a turn's required report and the data the prompt wraps (`<issue>`, `<plan>`, `<task>`, `<review>`) stay data. Each agent keeps its primary and fallback, and the build agent its fallback swap (`fallbackFirst()`).
- A repository's model file is read like `.agents/policy.json` and `.agents/environment.json`: through the API, at the default branch's head, never from the workspace or a pull request, and it may only narrow to models the factory allows.
- Builds may not change pnpm settings: a new dependency is a `catalog:` entry in `pnpm-workspace.yaml`, and a task that adds one lists `pnpm-lock.yaml`.
- Use the Workers-runtime tests (`docs/workers-tests.md`) for anything that meets the runtime: compaction in a turn, the 413 path, the model read in a run.
- A person merges every planned task. Keep `AGENTS.md`'s rules.

### Done when

- A Workers AI 413 is classified as `context-overflow`, and a turn that overflows is compacted and continues; a Workers-runtime test shows it with the fake model.
- The eval runner and at least ten cases are in the repository, the runner and its scoring are tested in `vp run ready` without a real model, and the drafted workflow, once applied, runs it against a named model and reports the scores per case.
- Each agent's model comes from configuration with the precedence #73 sets (repository, then factory per agent, then factory default), with tests for the precedence, the allowlist and an invalid file, and each run logs the model it chose.
- README's Configuration section, `docs/agents/` (the repository file and the eval) and `AGENTS.md` describe the new variable, file and workflow.

Measured afterwards, on the next boards: planner runs finishing first time ≥ 90 %, build attempts failing on the model ≤ 10 %.

### Out of scope

- Models outside Workers AI, and any provider key.
- Choosing a model per step within an agent.
- Recording and replaying real runs.
- Running the eval on every commit or pull request, or gating merges on it.
- Widening `auto_merge["planned-task"]` (phase 4).
- Changes to the planning flow (phase 3, a separate direction).

### Design doc

docs/design/factory-improvement-plan.md
