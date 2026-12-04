# Working on oxc-factory

oxc-factory is an autonomous software factory: Cloudflare Workers that run maintenance agents against GitHub repositories. Read `README.md` for what it does. This file covers working on the code.

## Commands

- Run `vp run ready` before you finish. It generates Worker types, runs `vp check` (format, lint, types), runs every app's `test` script, and builds every app. CI runs the same command, and it is the required `ci` check.
- Unit tests live next to the code as `*.test.ts`, import from `vite-plus/test`, and cover pure modules only. `apps/factory/vite.config.ts` leaves the Workers plugin out in test mode, so they run in Node.
- Run `cf` as `vpx cf <command>`; it is a local dev dependency.
- `.github/workflows/deploy.yml` deploys on push to `main`, uploading the code and the Worker secrets together.
- To test an agent end to end after a deploy, follow the steps in the README's "Running and inspecting" section:
  - start a bump-deps run with `vpx cf workflows instances create bump-deps --body ...`, a triage run with `POST /triage` (or a `/triage` comment on an issue), or a review run with a `/review` comment on a pull request;
  - watch it with `vpx cf workflows instances get <id> --workflow-name <bump-deps|triage|review>`;
  - read its log with `vpx apps/factory/scripts/logs.ts <id>`.

## Code map

- `apps/factory`, the agents, deployed as the `factory` Worker:
  - `src/index.ts`: the Worker entry. It handles the cron, `POST /run`, `POST /triage`, and `POST /webhook`, which it routes to triage (issues) or review (pull requests).
  - `src/agents.ts`: each agent's Durable Object, by repository, issue or pull request.
  - `src/sandbox-agent.ts`: `SandboxAgent`, the Think agent base class whose Durable Object owns a sandbox Container.
    - The sandbox bootstrap and snapshots.
    - The model tools: `run_command`, `write_file`, `fetch_url`.
  - `src/tools.ts`: the pure helpers behind the sandbox and the tools: workspace paths, the fetch allowlist, truncation, `git status` parsing.
  - `src/steps.ts`: what the Workflows share: step retry settings, and `prepareSandbox()`, the prepare step, which creates and revokes the clone token.
  - `src/run-queue.ts`: `QueuedSandboxAgent`, the base of the triage and review agents. It queues runs: one active, at most one pending.
  - `src/snapshots.ts`: `SnapshotRegistry`, where each agent class keeps its sandbox snapshot.
  - `src/github.ts`: the GitHub App client and shared GitHub helpers.
  - `src/branches.ts`: the branches bump-deps and triage push to, by which the review agent tells the factory's own pull requests apart.
  - `src/codeowners.ts`: CODEOWNERS parsing and matching, for assigning feature requests.
  - `src/webhook.ts`: webhook signature verification, delivery ids, labels and bots, shared by the agents' `route()`s.
  - `src/markdown.ts`: the only path for agent text to GitHub: `neutralize()` and `agentMarkdown()` for prose, `neutralizeTitle()` and `neutralizeAfterKeyword()` for pull request titles, `inlineCode()` and `fence()` for paths and code, `blobLink()` for links to repository files, and `absolutize()`, which makes relative repository links absolute.
  - `src/protected.ts`: the paths the factory refuses to commit or merge.
  - `src/log.ts`: structured logs.
  - `src/bump-deps/`, the dependency-upgrade agent:
    - `workflow.ts`: `BumpDepsWorkflow`, the run.
      - Steps: prepare → read-skill → upgrade (the agent's turn, `step.prompt`) → verify → pull-request → auto-merge, or close-stale-pr when nothing changed → cleanup.
    - `agent.ts`: `BumpAgent`, one per target repository.
    - `prompt.ts`: the system prompt and `SKILL_PATH`.
    - `report.ts`: the report schema and the PR body.
  - `src/triage/`, the issue-triage agent:
    - `webhook.ts`: `route()`, which decides what starts a run.
    - `agent.ts`: `TriageAgent`, one per issue.
    - `workflow.ts`: `TriageWorkflow`, the run.
      - Steps: load-issue → reset-conversation → prepare → read-skill → investigate (`step.prompt`) → record-investigation → for confirmed bugs, reset-workspace → fix (`step.prompt`) → verify → pull-request → request-review; for feature requests, find-owners → assign → then comment → labels → cleanup, or mark-failed → cleanup.
    - `issue.ts`: loading the issue and setting its state label.
    - `labels.ts`, `report.ts`, `context.ts`, `prompt.ts`: state labels, output schemas and rendering, the issue as the prompt shows it, and the system prompt.
  - `src/review/`, the pull-request review agent:
    - `webhook.ts`: `route()`, which decides what starts a run.
    - `agent.ts`: `ReviewAgent`, one per pull request.
    - `workflow.ts`: `ReviewWorkflow`, the run.
      - Steps: load-pr → reset-conversation → prepare (checks out the pull request's head) → read-skill (from the base commit, through the API) → review (`step.prompt`) → record-review → compare (a failure leaves the list incomplete) → merge-decision → post-review → cleanup → if `mergeDecision()` allows, merge-check-N and merge-wait-N until the required checks pass (every check, without required ones) → merge, or report-not-merged when it cannot → finish.
    - `pr.ts`: loading the pull request, deciding who may have it merged (`Eligibility`), and reading the checks a merge waits for (`loadCheckGate()`).
    - `merge.ts`: the merge gate's pure logic: the compared files, `stopReason()`, `mergeReadiness()`.
    - `report.ts`, `prompt.ts`: the output schema, `mergeDecision()`, review rendering, and the prompts.
  - `cloudflare.config.ts`: bindings, secrets, cron, containers.
- `apps/website`, a TanStack Start app deployed as the `oxc-factory` Worker:
  - `src/routes/`: the pages.
  - `src/agents.ts`: the agent registry.
  - `src/server/`: Cloudflare API calls and server functions.
  - `src/run-view.ts`: the serializable view models.
- `.github/workflows/relay.yml`: forwards the repository's issue and pull request events to `POST /webhook`, signed like an App webhook delivery, with an Access service token when one is set.
- `.agents/skills/{bump-deps,triage,review}/SKILL.md`: the skills the agents follow on this repository. Changing them changes what the agents do here.

## Rules

### Security

- Credentials stay in Workflow steps. Never pass a token to the sandbox or to the agent's tools, and never return one from a step, because step results are persisted.
- The clone token is the only exception. It is contents:read only, it is created and revoked inside the prepare step (`prepareSandbox()` in `src/steps.ts`), and it reaches git only through `GIT_CONFIG_*` env vars.

### Workflows

- Emit Workflow logs inside `step.do` callbacks. Code outside steps reruns on every replay, so logs there would be duplicated. `step.prompt` is not a `step.do`: log its result in the next step.
- Log through `log(event, fields)` in `src/log.ts`, so the website and `scripts/logs.ts` can show the event name and its fields.
- What an agent does on a repository belongs in that repository's skill, not in the factory code. Each agent's `prompt.ts` holds only rules that apply to every repository.

### bump-deps

- Under `.github/`, the factory commits only re-pinned `uses:` lines whose `# <tag>` resolves to the pinned SHA in the action's repository (`src/protected.ts`, enforced in the pull-request step). Do not loosen it: those workflows run with deploy secrets after auto-merge.

### triage

- Issue text is untrusted. The prompt wraps it in `<issue>` and says so, but the real protection is structural:
  - the agent holds no credentials;
  - the Workflow does every write;
  - the fix merges only through the review agent, under `mergeDecision()`.
    Keep it that way.
- A triage fix never touches `.github/`, `.agents/` or `.vite-hooks/` (`TRIAGE_FORBIDDEN_PREFIXES` in `src/protected.ts`, checked in verify and again in pull-request). Workflows pushed to a branch run with the repository's secrets before review.
- Agent text reaches GitHub only through `src/markdown.ts`, for every agent: prose through `neutralize()` (or `agentMarkdown()`), pull request titles through `neutralizeTitle()` (or `neutralizeAfterKeyword()` for a title's subject), paths and code through `inlineCode()` or `fence()`, and links to files through `blobLink()`. So it cannot mention people, forge the factory's comment markers, close issues with a closing keyword (every `close`, `fix` or `resolve` form gets a zero-width space, whatever reference follows it, in code too; the exceptions are a keyword inside a URL or path, such as `fix.rs`, or ending one before `)`, `&name=` or a safe `>`, such as `src/fix)`, or at the end of text that the caller follows with its own text (`{ ownTextAfter: true }`), and, in comments and reviews only (`{ comment: true }`), one ending a URL or path at the end of the text or before an inline code span's closing backtick, one in a fenced code block when `neutralize()` is sure where every fence is, and every one in `inlineCode()`; only `neutralizeTitle()` keeps a title's leading conventional-commit `fix` type, when the word after it is plain letters, digits and hyphens, with at most an inner apostrophe and one trailing `,` `.` `;` or `:`), or break out of a code span or a link. The factory's own `Fixes #<issue>` line is the only closing keyword it writes.
- The factory decides the state label (`finalState`). Classification labels are applied only if the repository already has them, and never `triage:` ones.
- A feature request is assigned only to users that CODEOWNERS names, at the commit the agent read, for the files the agent lists, who pass `hasWriteAccess` live (find-owners). The agent names files, never people: never take an assignee from agent or issue text.
- Who may rerun triage is checked in `load-issue` against live data (`hasWriteAccess`), not from the webhook payload: webhooks report private organization members as contributors.
- `step.reportComplete` comes after the cleanup step, so the issue's next queued run never meets this run's sandbox.
- The relay workflow runs with secrets on events anyone can cause, `pull_request_target` from forks included. It never checks out code and never puts event text into a command: the payload reaches curl as a file, and secrets stay off command lines. Its `if` may only skip events both `route()`s always ignore; they decide.

### review

- A merge to `main` deploys with secrets, so the factory, not the agent, decides what merges: `mergeDecision()` in `src/review/report.ts`. It merges only:
  - an approval with no blocking finding;
  - of a pull request whose author can push (checked live with `hasWriteAccess`) from a branch only they or the repository's writers can push to (`headControlledByAuthor`), or of a triage fix opened by the App from `factory/triage-<n>` with only its own commits;
  - whose changed paths are all known: they come from comparing the base commit with the reviewed head, and a list at the compare API's cap, or a comparison that fails, never merges;
  - that changes nothing under `TRIAGE_FORBIDDEN_PREFIXES`;
  - and, for a triage fix, no `isSensitivePath` file.
    Do not loosen these, and keep outside contributors' pull requests out of them.
- Pull request text, code and changed files are untrusted. The prompt wraps the title and body in `<pull_request>`, but the protection is structural: the agent holds no credentials, the Workflow does every write, and the gates above hold whatever the verdict.
- The skill is read from the base commit through the GitHub API (`readSkillAt(github, repo, baseSha)`), never from the pull request or the sandbox, where the pull request's own code has run (`vp install`), so a pull request cannot instruct its own reviewer.
- The sandbox holds exactly the head that load-pr read: prepare fails as superseded if `refs/pull/N/head` moved. The merge is pinned to that commit (`pulls.merge` with `sha`), and every merge check, the merge step included, stops on a push, a close, a base branch change, a draft or `review: skip` (`stopReason()`). A base branch change starts no run, so it ends as not merged, with a comment, and `mergeDecision()` refuses one seen before the review is posted.
- The merge decision is its own step, before post-review, so a retried post-review posts, and the run acts on, the one decision recorded there.
- The merge waits for the required checks only: `unstable` (an optional check failing) merges, but only when the base branch requires status checks, read live in every merge check from its branch protection and rulesets (`loadCheckGate()`, where a 403 or 404 reads as none). Without them, `unstable` also means a check pending or failing, so the merge waits until every check run and commit status on the reviewed commit has passed. It waits out a failed check in case it is re-run, waits `NO_CHECKS_GRACE_CHECKS` merge checks that read the checks for a first one when it sees none, and refuses a commit whose checks it cannot read (a 403 or 404), whatever its state, naming the Checks and Commit statuses read access the App lacks. It reads the checks only for the states that can merge (`needsCheckGate()`), and a rate-limited 403, or any 429, is not retried: that merge check waits, keeping the last state and check it read, and is not read as none. The not-merged comment names what GitHub last reported, or the check it waited for (`mergeReadiness()`, `waitedReason()`).
- The merge waits after the cleanup step, so no sandbox is held while checks run.
- GitHub lets no one approve their own pull request, so on the App's own the review is a COMMENT (`reviewEvent`); the merge decision does not depend on the review event.

### Sandbox

- The sandbox uses the Cloudflare-managed `cloudflare/debian-trixie` image, and `prepare()` installs git, Vite+, and libatomic1 (which Vite+'s Node.js 26 needs) into it. The bootstrap ends with `vp node --version`, so a sandbox whose Node.js cannot start fails in prepare.
- Do not add a Dockerfile. Building one needs Docker, and `vp run ready` must keep working inside the agent's own sandbox, which has none.
- `prepare()` saves a Container snapshot right after the bootstrap, before cloning, so the snapshot holds tools only. Its key hashes the image and `BOOTSTRAP_SCRIPT`. It is stored in `SnapshotRegistry` under the agent's `snapshotName`, so every Durable Object of that class (every issue, for triage) restores the same one.
  - Bump `SNAPSHOT_VERSION` to retire a snapshot for any other reason.
- Only `prepare()` starts the sandbox. Later steps must fail if it is gone, never start an empty one.

### Website

- `src/routeTree.gen.ts` is generated by the build. Commit it; never edit it.
- Pages under `/agents/$agent` are generic over `src/agents.ts`, so a new agent needs only an entry there.
- Server functions must return plainly serializable types. Pass free-form values as JSON strings; see `src/run-view.ts`.
- Render times in UTC, so server and client markup match during hydration.

### Repository

- README.md's Configuration section lists every Actions secret and variable, Worker secret and binding, and what each becomes. When you add, rename or repurpose one, update that section, the binding's comment in `cloudflare.config.ts`, and the workflows that pass it, in the same change.
- Each value has one name, the same as an Actions secret and as a Worker secret, with a prefix for its owner: `AI_GATEWAY_*` (the AI Gateway), `CLOUDFLARE_*` (the account the Workers run in), `CF_ACCESS_*` (Cloudflare Access), `FACTORY_*` (the factory). Name a new value the same way, and never rename it on the way from Actions to the Worker. The one exception is the GitHub App's shared organization secrets, `CAPTAIN_ID` and `CAPTAIN_KEY`, which `deploy.yml` uploads as `FACTORY_APP_ID` and `FACTORY_APP_PRIVATE_KEY`.
- Pin GitHub Actions to full commit SHAs with a `# vX.Y.Z` comment. The organization rejects tag pins.
- Shared dependency versions live in the `catalog:` of `pnpm-workspace.yaml`. Packages refer to them as `"catalog:"`.
- Keep `README.md` about the project. Do not document one organization's custom setup there.

<!--VITE PLUS START-->

# Using Vite+, the Unified Toolchain for the Web

This project is using Vite+, a unified toolchain built on top of Vite, Rolldown, Vitest, tsdown, Oxlint, Oxfmt, and Vite Task. Vite+ wraps runtime management, package management, and frontend tooling in a single global CLI called `vp`. Vite+ is distinct from Vite, and it invokes Vite through `vp dev` and `vp build`. Run `vp help` to print a list of commands and `vp <command> --help` for information about a specific command.

Docs are local at `node_modules/vite-plus/docs` or online at https://viteplus.dev/guide/.

## Built-in Commands vs Scripts

`vp <name>` runs a built-in command. `vp run <name>` runs a `package.json` script or a `vite.config.ts` task. Scripts cannot overwrite built-ins, so `vp dev` and `vp run dev` may do different things. Check `package.json` and `vite.config.ts` first, and run `vp run <name>` when the project defines a script or task with that name.

## Running Scripts

Run TypeScript and JavaScript files with `vpx <file>`, for example `vpx ./scripts/seed.ts --dry-run`. It handles enums, decorators, JSX, and tsconfig `paths`, so do not add `tsx` or `ts-node` to run scripts. `vpx --watch <file>` reruns the file when a file it uses changes, in place of `tsx watch`. `vp node <file>` runs plain Node.js.

## Tool Versions

Run `vp toolchain` to show versions and relationships in the active Vite+
release. Add a tool name to select part of the graph. For example, run
`vp toolchain vite`. Use `--global` to ignore the local `vite-plus` package. Use
`vp why <package>` to show the package-manager dependency graph.

## Review Checklist

- [ ] Run `vp install` after pulling remote changes and before getting started.
- [ ] Run `vp check` and `vp test` to format, lint, type check and test changes.
- [ ] Check if there are `vite.config.ts` tasks or `package.json` scripts necessary for validation, run via `vp run <script>`.
- [ ] If setup, runtime, or package-manager behavior looks wrong, run `vp env doctor` and include its output when asking for help.

<!--VITE PLUS END-->
