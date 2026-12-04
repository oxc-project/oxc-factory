# Decisions: factory-foundation run

The user's decisions, quoted, with the setup session's reasons. The setup session was session_018ogydZx6npmFHTRdriY9Ft, on 2026-12-03.

## Why this run

The user wants the factory to develop itself. A review of main at a9013cd found several breaks of the repository's own stated rules (AGENTS.md, README.md). It also found that each agent re-implements the same pipeline. This run fixes those breaks and builds the shared foundation that future agents, such as #24's self-improver, will use. The run does not re-architect anything: Workflows, sandboxes without credentials, every write made by the factory, and code-decided merges all stay.

## The user's decisions (picked options, quoted)

- Branches: "Yes, those names (Recommended)". This allows pushes to oxc-project/oxc-factory of:
  - `coord/factory-foundation` (this board);
  - `wip/factory-foundation-<task>`;
  - one PR branch per task, named `factory-foundation/<id>-<slug>`.
- Landing: "PR labeled review: skip (Recommended)", described as: "Worker opens one PR per task, labeled `review: skip` so the buggy merge gate can't auto-merge it; you (or Boshen) merge by hand. You approve each PR's creation in the worker's session."
- bump-deps scope: "Bar it in code (Recommended)", described as: "Enforce the README's promise: same forbidden paths as triage plus the factory's own safety files; a bump that needs them fails and waits for a human."
- Scope: "Security + foundation (Recommended)", described as: "Fresh sandbox per run, change pipeline (bump-deps then triage), review merge gate, one publish path, run base and queue. About 7 tasks."

- Per-repo sandbox environments (added 2026-12-03, relayed by the report session): the user asked for them "Claude code cloud env style, different repos can have different env", and picked:
  - "In the target repo (Recommended)": a file in the repository, read from the default branch only, like the skills, so a PR cannot change its own environment;
  - "New task after t01 (Recommended)": task t09, stacked on Stack A (on top of t06), in t08's PR set.
- t01's out-of-brief changes (2026-12-03, relayed by the report session): "yes, keep both". This keeps (1) the snapshot expiry: snapshots older than a week are no longer restored, so the weekly retake starts from the image; and (2) the new apps/factory/src/sandbox-start.ts with its tests, plus the edit to README's snapshot paragraph.
- Reviews (2026-12-03, relayed by the report session): "Start a session to review each PRs work". Each implementation task tNN gets a read-only review task, rNN (r01–r06, r09), which depends on tNN. t07 depends on every rNN and stays the final cross-stack review. When a review finds a must-fix issue, it blocks, and the user decides on a fix task. The stack layers above a fixed layer then need a rebase.
- Run limit (2026-12-03, relayed by the report session): "Yes set limit to ten". board.json's limit is 10.
- r01's follow-up (2026-12-03, relayed): the user picked "Add t10 (Recommended)" for "Add t10 to fix it (start generation checked by #exec/destroySandbox, step timeout matched), stacked on Stack A after t09?". t10 stacks on t09, and r10 reviews it.
- r02's nit (2026-12-03, relayed): the user picked "Fix in code (Recommended)": "t11 on top of Stack B (after t05): 'unstable' counts as ready only when the base branch has required status checks; otherwise wait for all checks. Own review r11." t11 stacks on t05, and r11 reviews it.
- r04's question (2026-12-03, relayed): the user picked "Fix in t04, after t06 (Recommended)": "Task f04 waits for t06 to land (so it doesn't race t06's worker), commits the fix on t04's branch, rebases t06's branch onto it, then t09 builds on that. Each PR stays self-contained. Own review rf04." t09 now depends on f04.
- r05's nit (2026-12-03, relayed): the user picked "Fix it (Recommended)": "t12 on top of Stack B after t11: defuse every close/fix/resolve keyword whatever follows it, with tests. Own review r12."

- Review findings (2026-12-03, relayed): "Fix all bugs they found". This replaces the f04 setup above.
- t06's credentials exception (2026-12-03, relayed): the user picked "Keep, narrowed (Recommended)": "Keep the exception, but mint a metadata:read-only token and revoke it right after the call (like createReadToken), and word AGENTS.md as two narrowly scoped exceptions." f06 does this.
- t09's root setup (2026-12-03, relayed): the user picked "Accept and document (Recommended)": "The gain to an attacker is read access to the same repo for minutes. Keep root setup (needed for apt installs, like Claude Code environments) and state the trust model in README/AGENTS.md." f09b documents this on t09's branch, and rf09 #2 counts as an accepted won't-fix.
- rf03b's finding (2026-12-03, relayed): the user picked "Bar all factory source (Recommended)": "bump-deps may not change anything under apps/factory/src/ (tests stay editable), vite.config.ts or cloudflare.config.ts. A bump that needs Worker code changes fails and waits for a human — matching your earlier \"Bar it in code\". Dependency upgrades themselves stay allowed." This is done in f03c, a user-approved round on t03 with its own review rf03c.
- rf11b's finding (2026-12-03, relayed): the user picked "Refuse unreadable checks (Recommended)": "Restore the first version: if checks can't be read, never merge and say why. Fails closed; installs lacking that permission must grant it to get auto-merges. Small fix on t11's branch." This is done in f11c, a user-approved round on t11 with its own review rf11c.
- The four open findings (2026-12-03, relayed): the user answered "all as recommended", accepting:
  1. rf12b (t12): "keep the `fix(scope):` exemption for PR titles only, so PR bodies are always fully defused." This is f12c.
  2. rf05b (t05): "drop the code-block skipping in `neutralize()` and defuse everything. The only cost is cosmetic: invisible characters in code blocks." This is f05c.
  3. rf03c (t03): "close every way around it, so bump-deps can only change registry versions and the lockfile: bar test files; refuse changes to `package.json` scripts; refuse `link:`, `file:` and `workspace:` dependencies, new workspace packages and patched dependencies; bar `wrangler.*` files, and add `vite.config.js` to the triage fix's sensitive-file check." This is f03d.
  4. rf04b (t04): "fix it, so triage only updates PRs the App itself opened." This is f04c, on t03's branch, after f03d.
  These are user-approved rounds. Must-fix findings from their reviews go to the user, with no further automatic round. The restack waits for all eight tasks.
- rf12c and rf04c (2026-12-03, relayed): the user answered "both recommended", accepting:
  (1) rf12c: "A (recommended): apply the title exemption only when the first word after the colon is plain letters, digits and hyphens." This is f12d.
  (2) rf04c: "A (recommended): when the second check finds someone else's PR, move the branch back with a compare-and-swap: to the previous tip, or delete the branch if it didn't exist before. This is cheap, and it also fixes the AGENTS.md wording." This is f04d.
  Both are user-approved rounds with reviews rf12d and rf04d; must-fix findings from those reviews go to the user.
- rf04d and rf12d (2026-12-03, relayed): the user answered "A yes", accepting:
  (1) rf04d: "A (Recommended): f04e, a fast-forward on t03. It brings moveBranch's compare-and-swap into t03 for the forward move and the restore; a stale ref then reports left-moved. It also fixes nits 2-6, and rf04e reviews it. The restack then keeps t04 on t03's moveBranch." updateRefs stays untested against the live API (GraphQL is blocked in these sessions).
  (2) rf12d's suggested widening, "yes": the title rule also allows an inner apostrophe and one trailing `,` `.` `;` or `:` before whitespace or the end. This is f12e.
  Both are user-approved rounds with reviews rf04e and rf12e; must-fix findings from those reviews go to the user.
- #24 design (2026-12-03, relayed): the user asked, "Start a session to explore and draft". This is t13: a design proposal for a self-improving agent (issue #24) in docs/design/self-improve.md, on wip/factory-foundation-t13 only. It is independent of the restack, t07 and t08. It posts nothing to #24 and opens no PR.
- Per-repository protected paths (2026-12-03, relayed): the user picked "A": "a new top layer on Stack A, after t10, before the restack. It moves the repository-specific rules into the new `.agents/` policy file and makes the bump-deps prompt generic again. With its review, it adds about 30–45 minutes." Reason: the bump-deps bar and FACTORY_SOURCE_PREFIX hard-code oxc-factory's layout and apply to every target repository. The report session amended the timing: the restack is not paused; t14 starts from wip/factory-foundation-restack-t10 once the restack has pushed every wip branch and is blocked on its plan. This is t14 with review r14 under the standing fix rule (f14/rf14, capped as before; must-fix findings after the cap go to the user). t07 also depends on t14, r14 and any f14/rf14; t08's Stack A includes t14 as its top.
- Self-development design (2026-12-03, relayed): the user said "Yes" to drafting it, framed as: "I think this something different with self-development, which we should put our thought and point direction and features directly, but self-improvement basically improve a already running in production with feedback." This is t15: docs/design/self-development.md, next to t13's draft, on wip/factory-foundation-t13 only. It is independent of t07 and t08, posts nothing to #24 and opens no PR.
- Self-development direction (2026-12-03, relayed): the user said, "I am really like the shape like or coordinator skills, but different is we make a skill as a coodnatior(or call it as a feature discussion) and we communicate factory in there". This is t16: revise self-development.md so its center is a coordinator agent, with its behavior in a skill, that humans talk to in one feature-discussion thread per feature.
- t16 changed (2026-12-03, relayed): the user said, "Verify first, I'm not sure if it is a good solution". t16 was stopped before it pushed anything, and its brief now asks for an evaluation of the coordinator-per-thread option against alternatives, in docs/design/self-development-evaluation.md. self-development.md is left unchanged.
- Self-development as the factory's architecture (2026-12-03, relayed): the user said, "I guess it is no longer as a skill, and become the design. And becomfoundation as the factory". t16's evaluation adds option C as its main option: the coordination model is the factory's core architecture, and bump-deps, triage and review become task types under it.
- t16 is user-directed (2026-12-03, relayed): the user said, "I'll talk to session for this until the final plan comes out". The dispatcher leaves t16 running: it doesn't treat it as failed when idle and doesn't interrupt, archive or message it. t16 doesn't block t07, t08 or the run's finish; if it is still open at the end, the final report lists it as with the user.
- t07's findings (2026-12-03, relayed): the user answered "A a". (A) "one fix layer on top of each stack, t17 on Stack A after t14 and t18 on Stack B after t12": there is no second restack and no force-push. (a) "keyword defusal skips URLs and fenced code and suggestion blocks, while @mentions are still defused everywhere": this amends f05c's "defuse everything" for closing keywords only, and it fails closed (defuse everywhere) when the fence structure is ambiguous. t17 also adds the check t16 found missing: the triage merge gate refuses paths that the base commit's .agents/policy.json forbids for triage. Reviews r17 and r18 run under the standing fix rule and cap. t08 depends on both layers and their fix rounds.
- rf17b and rf18b must-fixes (2026-12-04, relayed): the user answered "A": "one last pair of rounds, f17c on t17 (refuse YAML merge keys, anchors and aliases, and unknown top-level keys in a changed lockfile) and f18c on t18 (truncate before neutralizeTitle, plus the 4 nits). Each gets a review, rf17c and rf18c, running in parallel in about 15 minutes. Must-fixes from those go to you again." t08 depends on rf17c and rf18c.
- rf17c's must-fixes (2026-12-04, relayed): the user answered "A": "one final round, f17d. Instead of chasing each YAML quirk, it accepts only a canonical byte form for pnpm-lock.yaml and pnpm-workspace.yaml (UTF-8 with no BOM; `\n` or `\r\n` line endings only, with no lone `\r`; no NEL, U+2028, U+2029, tabs or other control characters; no `%` directives, tags, anchors, aliases or merge keys, including the Symbol form). Anything else is refused before parsing." It adds rf17c's reproductions and a real `pnpm update --latest` lockfile change as tests, fixes nits 3-7, and is reviewed by rf17d. t08 is held until the report session replies, even if rf17d is clean.
- Triage merge-gate gap (2026-12-04, relayed): the user answered "A": "triage fixes to `apps/factory/src/` open a PR, but a person must merge it (one more small round on t17)". The reason: .agents/policy.json has "triage_forbidden": [], so a triage fix could change mergeDecision() and still auto-merge after the review agent approves. This is f17e: a `triage_human_merge` policy key, set to ["apps/factory/src/"] for this repository, reviewed by rf17e. It runs after rf17d. t08 depends on rf17e.
- rf17d's must-fix (2026-12-04, relayed): the user answered "A": "f17f after f17e, on t17, fast-forward, reviewed by rf17f. It treats package.yaml and package.json5 at any depth as manifests that bump-deps may not add, change or delete. It refuses any lockfile importer that was added or removed. It fixes the BOM nit. Both reproductions become tests." f17f depends on rf17e. t08 depends on rf17f.
- rf17e's must-fix, and the ship rule (2026-12-04, relayed): the user answered "A sjip", which the report session reads as "A + ship": "A, and then t08 opens the PRs regardless, with any further findings from f17f's or f17g's reviews listed as known gaps." This is f17g, after rf17f, reviewed by rf17g. The ship rule supersedes the fix cap from here on. Findings from rf17f and rf17g, must-fix included, are not fixed in this run; each becomes a known gap in the matching PR description, with file:line and the suggested fix. t08 is released once rf17g lands. The exception: a must-fix showing that the run's own work made something worse than main at a9013cd goes to the user.
- Direction for the next run, not a task in this one (2026-12-04, relayed from t16's session): the user said, "I'm not sure how it works today, but I probably will change to like opt-in.", then "A", for this option: a per-repository, per-path allowlist in .agents/policy.json (e.g. "auto_merge": {"triage-fix": ["docs/"]}), empty by default, so App PRs auto-merge only under the paths a repository lists for their type. This run ships under "A + ship", with f17e's triage_human_merge as the interim deny-list. t08 names the allowlist as planned follow-up work in one line under t17's "Known gaps".
- The interim test-file gap (2026-12-04, relayed): the user said "ok to fix". The gap: a triage fix adding a test file outside apps/factory/src can auto-merge, and its test runs at deploy. This is f17h, a policy-only change that adds every test and build-time file to this repository's triage_human_merge, reviewed by rf17h, whose findings fall under the ship rule. t08's plan is superseded; it refreshes t17's head and body after rf17h and blocks again.
- Correction (2026-12-04, relayed): "ok to fix" meant the PRs. Asked to clarify, the user picked "Open PRs now, fix later": "Cancel f17h; t08's current plan stands and you approve it in t08's session now. The test-file gap stays listed in t17's PR and gets fixed as a follow-up commit/PR after review." f17h had already pushed 206ed65 to t17 (02:25) and rf17h had landed, so the dispatcher held t08 and asked the user to keep 206ed65 (A), revert it with a fast-forward commit (B) or force-push t17 back to 35ff130 (C). Follow-ups after the PRs: the test-file policy (if not kept), the PostCSS/tailwind BUILD_CONFIG gap (rf17h #1), and the opt-in auto-merge allowlist.
- Resolution (2026-12-04, the report session's coordination choice, not a quote from the user): option A, keep 206ed65. t08's revised plan (board 30e2746) stands, and the user approves it in t08's session. Follow-ups after the PRs: (1) the PostCSS/tailwind BUILD_CONFIG gap (rf17h #1); (2) the opt-in auto-merge allowlist; (3) keep triage and bump-deps auto-merge off in production until (1) lands.

## Standing rule for review findings

- A review (rNN) with must-fix findings or bug nits no longer blocks for the user. It lands, and the dispatcher adds a fix task fNN.
- fNN fixes every finding in results/rNN-a<n>.json, except:
  - findings already given to their own task (r01 #1 → t10, r02 #1 → t11, r05 #1 → t12);
  - findings the reviewer marked "noting only" or not a defect.
- For each finding, the fix worker reports one of: fixed (SHA), refuted (with evidence), or won't-fix (with a reason).
- A fix goes on the branch of the layer that owns the code. For example, a fix in t03's code that r04 found goes into f03. If the owning file belongs to the other stack, the fix goes there.
- A fix task commits on its layer's branch and reruns the gate. Then it rebases every landed layer above it in the same stack, in order, rerunning the gate on each and pushing with --force-with-lease. It checks %an/%cn throughout and reports every new SHA. The user's branch approval covers these factory-foundation/* branches.
- Never rebase a branch whose worker is running: the fix task depends on that layer instead.
- Fix tasks in one stack run one at a time, bottom-up: each depends on the previous fix in its stack.
- A layer that hasn't started yet bases on its parent's branch after that parent's fixes. A layer that was running when a fix below it landed gets rebased by the next fix task after it lands.
- Each fNN gets a review rfNN, which checks only the fix commits and that the rebases changed nothing but the base. rfNN findings are not auto-fixed: they go to the report session for the user.
- t07 depends on every fNN and rfNN.
- Fix chains: Stack A: f01 → f03 → f04 → f06 (f06 also waits for r06 and t09, and rebases t09); t10 waits for f06. Stack B: f02 (waits for r11 and t12) → f05 → f11.

## One restack at the end (amends the standing rule)

The user's answer to the force-push denial (2026-12-03, relayed): they picked "One restack at the end (Recommended)": "Fix tasks only fast-forward their own layer's branch, no rebases. Before t07, one restack task rebases both stacks onto the fixed layers, reruns each gate, and asks you to approve its exact force-pushes once, in its own session. t07 then reviews the restacked result; t08's PR approval comes after."

- Every fNN only adds commits to its own layer's branch and pushes by fast-forward. It never rebases or force-pushes anything.
- Fix tasks are not serialized. Each depends only on the review it answers.
- rfNN reviews check only the fix commits.
- A fix to code owned by another layer still goes on that layer's branch.
- f01 counts as landed for its fast-forward fix on t01 (e958b60). Its rebased layers on wip/factory-foundation-f01 (9477be7) were never pushed.
- t10 bases on t09's branch as it is. t12 stays as it is.
- The task "restack" depends on every implementation, fix and fix-review task. It rebases both stacks bottom-up, pushes each rebased layer to wip/factory-foundation-restack-<id>, and blocks with its exact force-push plan for the user to approve in its own session.
- t07 depends on restack and reviews the restacked branches.

## "Fix all review bugs please" (widens the standing rule, 2026-12-03, relayed)

- Findings from fix reviews (rfNN) are auto-fixed too, by fNNb with review rfNNb. Same rules apply: fast-forward commits on the owning layer's branch only, and a review of only the new commits.
- At most 2 fix rounds per layer. If the review after the second round still finds must-fix bugs, they go to the report session for the user, with no third round.
- Every finding counts: must-fix, nits that are bugs, and pre-existing bugs in the code a layer touches. Exceptions: findings already given to their own task, findings marked "noting only" or not a defect, and won't-fix items with a stated reason (e.g. an API limit).
- t07's findings follow the same rule after the restack: fixes go fast-forward on the restacked branches, each with its own review.
- The restack depends on every fix and fix review, including fNNb and rfNNb.

## Rules for every task, set by the setup session from the decisions above

- **Never push to main.** main is Boshen's, and every push to it deploys production with secrets.
- **What "landed" means in this run.** A task lands when its PR branch `factory-foundation/<id>-<slug>` is pushed with the gate passing. The branch must be rebased onto its stack parent's latest branch, or onto origin/main for a stack's first layer. Workers do not open PRs. The result's `plan` field holds the PR's title and body, written per `writing-commits-and-prs`.
- **Opening PRs.** Only t08 opens PRs. It needs the user's approval of its exact plan, given in t08's own session, because relayed approvals do not work for opening PRs.
- **Stacks.** There are two linear stacks; each layer's branch is based on the one before it:
  - Stack A, sandbox and changes: t01 → t03 → t04 → t06 → t09 → t10.
  - Stack B, review and publishing: t02 → t05 → t11 → t12.
  - The two stacks share no files. If one would have to touch the other's files, report it in your result instead.
- **Gate.** Run `vp run ready` with the repository's own Vite+ (`node_modules/.bin/vp`, v1.8.0); the global `vp` is a different version and fails. Add unit tests next to new pure logic, as AGENTS.md describes. CI (`ci`) only runs on PRs and main, so it is first seen at t08.
- **Repository rules.** AGENTS.md's Rules section holds throughout; never loosen a security rule. When a change alters behavior or the code map, update AGENTS.md and README.md in the same task. Expect rebase conflicts in those two files, and resolve them by keeping both sides.
- **Commit identity.** Commit as the user, never as an agent:
  - `GIT_AUTHOR_NAME=Dunqing`, `GIT_AUTHOR_EMAIL=dengqing0821@gmail.com`, and the same for `GIT_COMMITTER_*`;
  - never change git config;
  - check `%an` and `%cn` after every rebase;
  - follow the user's guide (~/.agents/AGENTS.md) and `writing-commits-and-prs`, with no agent attribution lines.

## Gotchas (dated facts)

- 2026-12-03: `setup-repo` can fail with `ERR_PNPM_BROKEN_LOCKFILE`. The image's pnpm 10 cannot read this repository's pnpm 12 lockfile, and `vp install` with pnpm 10 rewrites `pnpm-lock.yaml`. The fix:
  1. Run `git checkout pnpm-lock.yaml`.
  2. Install the right pnpm: `npm i -g pnpm@12.25.1`.
  3. Run `pnpm install --frozen-lockfile`.
  4. Use `node_modules/.bin/vp`.
- 2026-12-03: GraphQL is blocked in these cloud sessions. Use `gh api` (REST), and the REST build of `gh stack` for stacks.

## Findings this run closes (from the review of a9013cd)

All paths below are under apps/factory/src/.

| Finding | Where | Task |
|---|---|---|
| The bump-deps `.github/` pin check reads the sandbox's movable HEAD. An agent or a dependency script commits a malicious workflow edit, then re-pins one line in that file, and the PR auto-merges with the edit. | bump-deps/workflow.ts:60, sandbox-agent.ts:521 | t03 |
| `#startSandbox` reuses a running container and returns null. prepare() then snapshots that used container as the class-wide snapshot, and a retry's clone token can be read from /proc. | sandbox-agent.ts:224, :383-405 | t01 |
| bump-deps is restricted only under .github/, yet it merges without review. "Do not edit the skill" exists only in its prompt. | protected.ts, bump-deps/prompt.ts:41 | t03 |
| PRs write whole files onto the current main, which reverts concurrent commits. They also drop the +x mode and turn symlinks into regular files. | bump-deps/workflow.ts:145, triage/workflow.ts:354, github.ts:116 | t03, t04 |
| bump-deps opens an empty PR when main already has the changes (createWhenEmpty is unset). | bump-deps/workflow.ts:145 | t03 |
| Triage diffs against whatever HEAD the agent left. resetWorkspace resets to HEAD, not headSha, and the fix prompt claims the workspace is at headSha. | sandbox-agent.ts:480, :498, triage/prompt.ts:84 | t04 |
| Triage force-updates factory/triage-N over other people's commits when no open PR exists. | triage/workflow.ts:336-351 | t04 |
| The review skill is read after `vp install` has run the PR's own lifecycle scripts in the sandbox. | review/workflow.ts:173, sandbox-agent.ts:429-451 | t02 |
| The merge file list comes from `pulls.listFiles`, which is capped at 3000 files. It is also read after the head check, so a push in between can race it. | review/workflow.ts:207-227 | t02 |
| `mergeable_state` `unstable` (an optional check failing) never merges, and the message wrongly blames the required checks. The README says the review waits for "the required checks". | review/workflow.ts:312-315 | t02 |
| The merge step does not re-check `review: skip` or draft. A post-review retry can recompute a different decision than the one already posted. | review/workflow.ts:220-240, :346-358 | t02 |
| `link()` uses encodeURI, which leaves `)` and `@`, so a finding path like `x)@org/team` mentions the team. | review/report.ts:211-216 | t05 |
| The bump-deps PR body never calls neutralize(). | bump-deps/report.ts:44-83 | t05 |
| inlineCode() keeps newlines, so a path can break out of the code span. This affects merge reasons and triage paths. | review/report.ts:89, :227, triage/report.ts:270, :275 | t05 |
| Closing keywords in agent text ("Closes #12") close unrelated issues on merge. | triage/report.ts:232, :261, :264 | t05 |
| bump-deps never resets its conversation. | bump-deps/workflow.ts:89-115 | t06 |
| An outsider's `/triage` replaces a maintainer's queued run. The run is rejected later, in load-issue. | run-queue.ts:36, triage/webhook.ts:69 | t06 |
| A queued run is lost when starting it fails. | run-queue.ts:71-85 | t06 |
| `log("run-end")` sits in catch blocks outside steps. | bump-deps/workflow.ts:201, triage/workflow.ts:109 | t06 (review's own: t02) |

## Not in this run (for later)

- A narrow GitHub client that makes raw write calls impossible.
- Reporting bump-deps failures on GitHub.
- Workflow tests with a fake GitHub and a fake sandbox.
- A staging deploy with a smoke test and rollback.
- An outcomes store (D1).
- An outbound Worker for sandbox egress.
- Serving several repositories.
