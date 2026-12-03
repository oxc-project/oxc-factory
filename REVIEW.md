# t07: review of both factory-foundation stacks

This is a read-only review of the restacked stacks against origin/main a9013cd. No code was changed.

- **Stack A:** t01 390b104 → t03 e21a3a5 → t04 7b35ce7 → t06 95fc064 → t09 ecd55a5 → t10 5a42b7b → t14 cb7af03 (f14 9f83d5f, f14b cb7af03).
- **Stack B:** t02 79cc9b0 → t05 b92bcdc → t11 c1d426b → t12 a4610de.

Each stack was reviewed with the `code-review` skill at high effort, and every candidate was checked against the code. Some were also checked with node probes. Candidates that could not be substantiated were dropped. In Stack A, that was a block-style lockfile `tarball:` case and the snapshot-pollution claim as it was worded.

Unless a path starts with `apps/`, `.agents/` or `AGENTS.md`, it is under `apps/factory/src/`. Line numbers are at the stack top, cb7af03 for Stack A and a4610de for Stack B.

## Verdict

**Negative.** Five must-fix bugs and two open findings remain:

- The two must-fix bugs in Stack B are both new in t12.
- The three must-fix bugs in Stack A are in t09, t04 and t03.
- The two open findings are "closing keywords" (partly closed) and the cross-stack follow-up r05 #8, which is not closed.

## Gate (`node_modules/.bin/vp run ready`, Vite+ 1.8.0, pnpm 12.25.1)

| Top | Result |
|---|---|
| Stack A cb7af03 | Passes: 17 test files, 208 tests, 6/6 tasks. There is one lint warning, `no-unused-vars` for `merged` at apps/factory/src/changes.test.ts:163. It is known from t04 and was on t04's original head. |
| Stack B a4610de | Passes: 11 test files, 129 tests, 6/6 tasks. There are no warnings. |

All 65 commits on origin/main..cb7af03 and origin/main..a4610de have Dunqing as author and as committer.

## Findings this run closes

| Finding | Task | Status | Evidence |
|---|---|---|---|
| The bump-deps `.github/` pin check reads the sandbox's movable HEAD. | t03 | Closed | bump-deps/workflow.ts:142 reads the old file with `fileAt(…, headSha)`. Changes are read with `readChanges(agent, headSha)` at :221 and :233, which diffs against that base (sandbox-agent.ts:1104). |
| `#startSandbox` reuses a running container. That container becomes the class snapshot, and the retry token is readable from /proc. | t01 | Closed | A running container is destroyed and waited out (sandbox-agent.ts:353-379). Only a start from the image is snapshotted (sandbox-start.ts:33, sandbox-agent.ts:439). The generation checks are at :674 and :379. The token goes only into the env of the git process that uses it (:686-689). |
| bump-deps is restricted only under `.github/`, and "don't edit the skill" exists only in its prompt. | t03 | Closed, one gap | protected.ts:60 bars `.agents/` and `.vite-hooks/`. :52 bars package-manager files and patches. :112-124 add the policy and the test and build-config bar. Manifests may change registry versions only. The gap is `vitest.config.*` (A3). |
| PRs write whole files onto main, lose +x and turn symlinks into files. | t03, t04 | Closed | changes.ts:102-131 commits on `headSha` with each file's mode, 120000 included. Modes and link targets are read at sandbox-agent.ts:1126-1141. |
| bump-deps opens an empty PR. | t03 | Closed | changes.ts:124 returns null for an unchanged tree, and bump-deps/workflow.ts:249 handles that with `alreadyOnBranch` and close-stale-pr. |
| Triage diffs against the agent's HEAD, and its reset goes to HEAD. | t04 | Closed | sandbox-agent.ts:1059-1071 checks out `headSha` detached and asserts it. triage/workflow.ts:364, :404 and :606 diff against `headSha`, with `#movedHead` at :401 and :604. triage/prompt.ts:84-86 matches. |
| Triage force-updates `factory/triage-N` over other people's commits. | t04 | Closed | triage/workflow.ts:427 returns human-pr. :434-442 checks `branchState` for foreign commits, and :476 moves the branch by CAS. 7b35ce7's restore path was reviewed and found correct. |
| The review skill is read after `vp install`. | t02 | Closed | review/workflow.ts:196-201 reads it with `readSkillAt()` through the contents API (:536-567) at `prepared.baseSha`. That SHA is taken before the PR's checkout and before install. |
| The merge file list comes from `listFiles`, which is capped and races a push. | t02 | Closed | `compareCommits(baseSha…headSha)` at review/workflow.ts:215-230. `comparedFiles()` (review/merge.ts:54-60) marks 300 or more files as incomplete, and `mergeDecision` refuses them (review/report.ts:105). |
| `unstable` never merges, and the message blames the required checks. | t02 → t11 | Closed, one nit | review/merge.ts:232-288 (`mergeReadiness`, `checksReadiness`) and :295-316 (`waitedReason`). README is updated. The remaining wording issue is B5. |
| The merge step does not recheck `review: skip` or draft, and a retry can recompute the decision. | t02 | Closed | `stopReason()` (review/merge.ts:85-98) runs in every merge check (review/workflow.ts:410) and in the merge step (:473). The decision has its own step (:233), and `#post` reuses it on a retry (:317-319). |
| `link()` uses encodeURI, so `)` and `@` can mention a team. | t05 | Closed | `blobLink` (markdown.ts:224-239) encodes each path segment. Probe: `x)@org/team` becomes `x%29%40org/team`. |
| The bump-deps PR body is not neutralized. | t05 | Closed | bump-deps/report.ts:42-44, :62, :77 and :83. |
| `inlineCode()` keeps newlines. | t05 | Closed | markdown.ts:203 turns CR/LF into spaces, and the fence is longer than any run of backticks inside. |
| Closing keywords close unrelated issues. | t05 → t12 | **Partly** | In prose this is closed: `neutralize` (markdown.ts:70-80) and `neutralizeTitle`/`neutralizeAfterKeyword` (triage/report.ts:237, :246). It is still open in inline code (B3), and the fix overreaches into URLs and code (B1, B2). |
| bump-deps never resets its conversation. | t06 | Closed | bump-deps/workflow.ts:174-177. |
| An outsider's `/triage` replaces a maintainer's queued run. | t06 | Closed | run-queue-decision.ts:78-90, `triggerAuthority` in triage/webhook.ts, and the live check at run-queue.ts:73-85. |
| A queued run is lost when its start fails. | t06 | Closed | run-queue.ts:233-242, :248-259 and :306-316 keep it pending and retry. |
| `log("run-end")` is outside steps. | t06 (t02 for review) | Closed | record-failure steps at bump-deps/workflow.ts:328-334 and triage/workflow.ts:139-145. Review logs it in `step.do("finish")` at review/workflow.ts:136-138. |

## Cross-stack follow-ups

| Item | Status | Owner |
|---|---|---|
| rf01 #3: `SandboxAgent.readSkill`'s `at` | **Open, to resolve when the stacks merge.** On Stack A alone, review still calls `readSkill(SKILL_PATH, prepared.baseSha)` (review/workflow.ts:174). AGENTS.md:122 there claims that call means "a pull request cannot instruct its own reviewer". The doc comment (sandbox-agent.ts:1034-1041) correctly says the opposite. The sandbox's PATH also puts `/opt/vite-plus/bin` first, so a `git` shim works as well. Stack B replaces the call with `readSkillAt()`, and its AGENTS.md:107 states the right rule. Once the stacks are combined, `at` has no caller: drop it and keep one AGENTS.md wording. `mergeDecision()` still gates merges in the meantime, so only the review's verdict and text are exposed. | t01 (sandbox-agent.ts), after both stacks |
| r05 #8 / f05: bump-deps `renderPrBody` lacks the repo and commit | **Not closed.** bump-deps/report.ts:51 is `renderPrBody(report, runId)`. `codeChanges` goes through `neutralize()` (:83), not `agentMarkdown()`, so its relative links resolve against the PR page and 404. The fix is to pass the repo and the PR head SHA and use `agentMarkdown()`. | t05 (Stack B) |

## Bugs: Stack B (a4610de)

1. **Must-fix: keyword defusal breaks URLs.** markdown.ts:27, :74, :118. Owner: t12 (f6e3f24, 5025dcf).
   - `agentMarkdown` makes links absolute and then neutralizes them, so a ZWSP lands inside the URL.
   - Probe: `[x](https://github.com/o/r/blob/abc/src/fix.rs)` comes out as `…/src/f​ix.rs`.
   - Failure: any agent link to a path or URL that contains fix, close or resolve 404s. That covers triage comments, review bodies, inline comments and the triage PR body.
2. **Must-fix: keyword defusal edits code, `suggestion` blocks included.** markdown.ts:70-80, via review/report.ts:191. Owner: t12.
   - Probe: `` `Promise.resolve()` `` comes out as `` `Promise.r​esolve()` ``.
   - Failure: a maintainer clicks "Commit suggestion" and commits an invisible character into an identifier.
   - f05c's accepted cosmetic cost was for mention defusal, which rarely matches code. These keywords are common in code.
   - One fix covers B1 and B2: skip URLs and code when defusing keywords. Mentions in code may stay as f05c decided.
3. **Nit, conditional: keywords inside `inlineCode()` are not defused.** triage/report.ts:287 and :289, bump-deps/report.ts:62 and :77. Owner: t05 (d576a91).
   - This only matters on a repository whose squash commit message is the PR body: `pulls.merge` passes no `commit_message` (review/workflow.ts:480).
   - Failure: a test named `fixes #4123 regression` closes #4123.
   - This must stay consistent with the fix for B1 and B2.
4. **Nit: the compare step does not retry transient errors.** review/workflow.ts:226-229. Owner: t02 (3f2351f).
   - A 5xx or rate-limit response becomes `compareError`.
   - Failure: one 502 posts "I won't merge this: GitHub could not compare it…". This fails closed.
5. **Nit: two messages still say "the required checks".** review/report.ts:240 and triage/report.ts:276. Owner: t02.
   - Both say the merge waits for "the required checks". On a base with no required checks, it waits for every check.

## Bugs: Stack A (cb7af03)

1. **Must-fix: the repository's env stays applied after an environment restore fails.** sandbox-agent.ts:826-842. Owner: t09 (ecd55a5). t10's bd9ace0 added the reset only to the build catch.
   - `#buildEnvironment` sets the env at :909. t10 bd9ace0 added `#setSandboxEnv({}, attempt)` to the build catch (:801), but the restore catch has none and returns "failed".
   - Failure: after a build succeeds and its restore fails, everything still runs with the repository's env: the fallback `#startTools` bootstrap (and its tools snapshot), `vp install`, the agent's commands and verify. This contradicts :757 and AGENTS.md.
   - The `#setSandboxEnv` generation check itself is correct. A stale attempt cannot write, because the check and the set run synchronously.
2. **Must-fix: a submodule or embedded repo in a triage fix fails the whole run.** triage/workflow.ts:606 against :404. Owner: t04 (92f28f6).
   - Verify's `changedPaths` ignores modes. The pull-request step's `readChanges` then throws `NonRetryableError` on mode 160000, the run goes to mark-failed, and the investigation comment is never posted.
   - Probe: `git add --all` stages an embedded clone as 160000.
   - Verify should reject the gitlink as a discarded fix, or `readChanges` should drop it.
3. **Must-fix: bump-deps may add a `vitest.config.*`.** protected.ts:36-37 (`BUILD_CONFIG`). Owner: t03 (5b06776).
   - `vitest.config.[cm]?[jt]s` is not barred, and this repository's policy bars only `apps/factory/src/`.
   - Failure: an auto-merged bump adds `apps/factory/vitest.config.ts` with a `globalSetup`. The deploy's `vp run ready` runs it before the build, and it can rewrite the shipped source.
4. **Nit (rf14b #1, still open): a symlink → file typechange has `link=false`.** changes.ts:57 and triage/workflow.ts:408. Owner: t14.
   - Both use `FileChange.mode = newMode ?? oldMode`. Triage's verify (:608) passes both modes.
5. **Nit (rf14b #2, still open): a doc comment is not re-wrapped.** steps.ts:120-124. Owner: t14.
6. **Nit: a registry or destroy error fails prepare instead of falling back.** sandbox-agent.ts:828-829 and :800. Owners: t09 (519e11d) and t10 (bd9ace0).
   - `deleteIf` and `#destroy` are awaited unguarded inside the fallback catches, against AGENTS.md's "any failure falls back".
7. **Nit: bump-deps overwrites or closes a maintainer's commits on `factory/bump-deps`.** changes.ts:376-385, via bump-deps/workflow.ts:261 and :288-305. Owner: t03.
   - Unlike triage, neither path checks for foreign commits.
8. **Nit: an `npm:` alias passes as a registry version.** manifests.ts:22-23. Owner: t03.
   - `"react": "npm:evil@1.0.0"` swaps a package. The impact is low, because new dependency names are allowed anyway.
9. **Nit: the steps.ts:81 clone token is also used for REST reads.** Owner: t09 (519e11d).
   - It reads the environment file with Octokit. This happens inside the prepare step and never reaches the sandbox, but AGENTS.md's "reaches git only through `GIT_CONFIG_*`" is now inaccurate.

## AGENTS.md rules

No gate was loosened.

- **Credentials** stay in steps. The queue's metadata:read token is the documented narrowed exception (run-queue.ts:358-383). For the wording issue, see A9.
- **The `.github/` pin rule** is intact (bump-deps/workflow.ts:137-156).
- **`TRIAGE_FORBIDDEN_PREFIXES`** is checked in verify (:613) and in pull-request (:409).
- **`mergeDecision()`** is only tightened, by the draft, skip, retarget, compareError and incomplete-file-list refusals. Eligibility is unchanged.
- **The merge** is pinned to the read head and waits after cleanup.
- **Agent text** goes through `neutralize`/`agentMarkdown`/`inlineCode`/`fence`, and `<!--` is defused everywhere.
- **Logs** are inside `step.do`.
- **The sandbox** is started only from prepare (sandbox-agent.ts:382). There is no Dockerfile.
- **The snapshot rules** hold, except for A1.
