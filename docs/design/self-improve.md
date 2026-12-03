# Design: a self-improve agent

Status: proposal for [#24](https://github.com/oxc-project/oxc-factory/issues/24), for the maintainers to decide on. Nothing here is built.

Each statement is marked as one of these:

- **[code]**: checked against `main` at a9013cd, or against a `factory-foundation/*` branch where that is named. Those branches are not merged yet.
- **[proposed]**: part of this design.
- **[unverified]**: an assumption that still needs checking.

## 1. What it does

The agent reads what the factory did in the last week, finds what went wrong more than once, and proposes a fix. It works on this repository only.

### Signals

| Signal                                                                                                                | Where it lives today                                                                                  | Retention                                        |
| --------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| Failed, retried and errored runs: status, steps, error, output                                                        | Workflows API, which the website reads (`apps/website/src/server/cloudflare.ts`) **[code]**           | 30 days (README) **[code]**                      |
| Step logs: `log(event, fields)`, command output tails                                                                 | Workers Logs, through the telemetry query API (`scripts/logs.ts`, `server/runs.ts`) **[code]**        | A few days on Cloudflare's side **[unverified]** |
| Review findings and verdicts on factory PRs                                                                           | GitHub reviews; the review run's output (`status`, `verdict`, `decision`) **[code]**                  | Permanent                                        |
| Human edits to factory PRs: commits by others on `factory/*`, PRs closed unmerged, review comments                    | GitHub API. `foreignCommits()` already tells App commits from others' commits (t04 branch) **[code]** | Permanent                                        |
| Triage outcomes: `triage: failed` and `triage: not reproduced` labels, and maintainers reopening or relabeling issues | GitHub labels and timeline (`triage/labels.ts`) **[code]**                                            | Permanent                                        |
| Issues that maintainers file about the factory                                                                        | GitHub issues                                                                                         | Permanent                                        |

The factory has no outcomes store of its own. The decisions log lists a D1 store as later work **[code]**. In v1 the Workflow therefore collects the signals itself, once per run **[proposed]**.

### Outputs, in phase order **[proposed]**

1. A report: one issue per run, or an update to a pinned tracking issue. It lists recurring failures with links to the runs and logs, and it gives a suspected cause for each.
2. Skill PRs: edits to `.agents/skills/<agent>/SKILL.md` when the cause is in what an agent was told.
3. Code PRs: changes to the factory itself, under `apps/factory/src/`, `apps/website/` and the docs.

## 2. Trigger and cadence **[proposed]**

- A weekly cron, on the day after bump-deps (bump-deps runs at `0 2 * * 1` **[code]**). The week's runs have finished by then, and their logs are still in retention.
- A second cron entry. Today `scheduled()` starts bump-deps whatever the cron, and `POST /run` takes no body and runs only bump-deps (`src/index.ts`) **[code]**. Both would dispatch on `controller.cron` and a new `POST /improve`, behind the same `authorized()` check, for manual runs **[proposed]**.
- One run at a time, with a daily run id (`improve-<date>`), so a re-delivered cron joins the same run. bump-deps already does this **[code]**.
- No webhook trigger: nothing outside the factory can start the agent.

## 3. Safety model

The agent works on the factory's own repository, so its PRs are the most dangerous ones the factory could open: one of them could weaken the gates that check it. The design therefore gives it no new merge path.

- **Every write is made by the Workflow, and the agent holds no credentials.** The same rule already holds for the three existing agents **[code]**. The signal-collection step reads the Workflows API, Workers Logs and GitHub with the Worker's own credentials. It hands the agent a digest as data, never a token **[proposed]**.
- **Run data is untrusted.** Logs and outputs contain issue and PR text that anyone can write. The prompt wraps the digest the way triage wraps `<issue>`, and every text the agent writes goes through `neutralize()` / `agentMarkdown()` (t05 branch) **[code + proposed]**.
- **Nothing it opens auto-merges.** This follows from rules that exist today; v1–v3 add none of their own:
  - `mergeDecision()` merges an App-opened PR only as a triage fix from `factory/triage-<n>` (`review/pr.ts`: "the factory opened it, but not as a triage fix"). Its PR, on a new `factory/self-improve-<date>` branch, is therefore never eligible **[code]**.
  - Skill PRs change `.agents/`, which `mergeDecision()` refuses for anyone (`TRIAGE_FORBIDDEN_PREFIXES`) **[code]**.
  - Code PRs under `apps/factory/src/` would be barred anyway. On the t03 branch, bump-deps may not touch `FACTORY_SOURCE_PREFIX`, because "every module bundled into the Worker runs in the same isolate as the merge gate … a list of safety files always misses one" **[code, t03 branch]**. The same argument holds for this agent.

  The review agent still reviews these PRs and posts its review as a COMMENT on the App's own PR **[code]**. A maintainer merges by hand.

- **A path bar, enforced in the pull-request step.** The step reuses t03's `policyViolations()` (t03 branch) with a new `isSelfImproveForbiddenPath`. The bar covers `.github/`, `.vite-hooks/`, every build config (`BUILD_CONFIG`) and the run-at-build files (`RUNS_AT_BUILD`) as bump-deps has them, as well as `.agents/skills/self-improve/` and `.agents/environment.json` **[proposed]**.
  - A violation fails the run, and the report names the change instead. Its own skill and gates are then never something it can propose, even for a human to merge. The prompt reminder is a courtesy; the bar is enforced in code.
  - Whether code PRs may touch `apps/factory/src/` at all is a phase-3 question (§6).
- **Its own skill comes from the default branch** through the API, as review's does with `fileAt()` (t02 branch) **[code]**. A proposed skill edit therefore never steers the run that proposed it.
- **Rate limits** **[proposed]**:
  - at most one PR open at a time; the run updates that PR instead of opening another, as bump-deps does with one branch;
  - at most one report issue per run;
  - no comments on other issues or PRs.
- **What needs a human:** every merge, any change to the bar above, and enabling each phase. Each phase is a separate code change, not a flag that the agent could flip.

## 4. What it reuses

- **t06's run base** (t06 branch) **[code]**:
  - `QueuedSandboxAgent` with `decide()`, using `{ kind: "event" }` authority for the cron and manual runs;
  - the reset-conversation step;
  - `record-failure`, so a failed run logs `run-end` once;
  - the scheduled retry of a failed start.

  It runs in a `SandboxAgent` Durable Object like bump-deps, one per repository **[proposed]**.

- **The sandbox** **[code]**: t01's fresh start and t09's `.agents/environment.json`, from the default branch, give it a checkout where `vp run ready` works. It needs that to check a code PR before opening it.
- **t03's change pipeline** (`changes.ts`, t03 branch) **[code]**:
  - `changedFiles(headSha)` (`sandbox-agent.ts`) lists the changes against the cloned commit, not the movable HEAD;
  - `policyViolations()` applies the path bar;
  - `commitChanges` commits through the Git Data API on `headSha`, keeping modes and symlinks;
  - `alreadyOnBranch` avoids empty PRs;
  - `moveBranch` (compare-and-swap) and `openOrUpdatePullRequest`.

  Nothing in the pipeline is new; the agent adds a policy and a branch name **[proposed]**.

- **One publish path** (t05 branch) **[code]**: report and PR bodies go through `agentMarkdown()`, so closing keywords and mentions are defused.

## 5. Phases **[proposed]**

Each phase is one PR, and a maintainer enables it.

1. **v1, reports only.**
   - Steps: collect-signals → prepare (read-only checkout for context) → read-skill → analyze (`step.prompt`, with an output schema of recurring problems, evidence links, suspected cause and suggested owner file) → publish-report → cleanup.
   - No branch, no PR.
   - Done when two consecutive weekly reports have been filed, and a maintainer agrees that at least one finding was real and not already known.
2. **v2, skill PRs.**
   - Adds a fix step (`step.prompt`) → verify (`vp run ready`, the path bar) → pull-request on `factory/self-improve-<date>`. Only `.agents/skills/{bump-deps,triage,review}/SKILL.md` may change.
   - The PR body links the runs that motivated each edit.
   - Done when a skill PR has been merged by a maintainer, and the targeted failure has not recurred in the next two weeks of runs.
3. **v3, code PRs.**
   - The allowlist widens to the factory's code and docs, minus the bar.
   - A run opens a code PR only when its report names a reproducible cause and `vp run ready` passes with a test for it.
   - Done when a code PR has been merged without a maintainer having to change its logic, and no gate file was proposed.

A later option, not planned: an outcomes store (D1) that each run appends to, so the agent learns from more than 30 days, and from trends rather than snapshots.

## 6. Open questions

1. **Output channel for v1:** a new issue each week, or one pinned tracking issue that each run edits? Either way, the bot-opened issue does not trigger triage, because triage ignores bot senders (`triage/webhook.ts`) **[code]**.
2. **Code scope in v3:** may it propose changes under `apps/factory/src/` at all, given the same-isolate argument? If yes, the proposal is to merge them only by hand, with a CODEOWNERS entry.
3. **Log retention:** Workers Logs keeps only a few days **[unverified]**. Is that enough, or should the collect step snapshot the logs of failed runs into R2 or D1 first?
4. **Other repositories:** today the factory serves one repository **[code]**. Should the agent only ever improve the factory, or also suggest skill edits to other repositories later?
5. **Cost cap:** what is the limit per weekly run, in model tokens and sandbox minutes? The proposal is a fixed cap on the number of runs and log lines in the digest.
6. **Ownership:** who is the human reviewer of its PRs, the CODEOWNERS of the paths, or a fixed maintainer?

## 7. Relation to self-development

[self-development.md](self-development.md) covers the other loop: people set a direction, and the factory plans, builds and reviews it. If both are built, this agent stops at reports and task proposals. A small fix becomes a task on a standing `maintenance` direction, which a person approves. A larger one becomes a draft direction issue. That pipeline then builds it, under the same path bar as §3 **[proposed]**.
