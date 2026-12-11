# Factory text audit: plans, PR bodies, reviews, issue comments

Sampled 2026-12-11 via REST: issues #121, #155, #159, #169; build PRs #163, #165, #166, #168, #170; review of #174.

## Findings

**Comment volume.** All `oxc-captain[bot]` comments vs people's comments (two in total, both Dunqing):

| Issue | Status (`direction`, edited) | Progress (`build-progress`, edited, 1 per task) | Draft (`build-draft`) | Run comments (`plan run=…`, new every time) | Total |
|---|---|---|---|---|---|
| #121 | 1 | 8 | 1 | 13: 2 plan-ready, 1 approved, 10 "needs attention" | 23 |
| #155 | 1 | 3 | 0 | 8: 3 plan-ready, 1 approved, 3 notices, 1 plan-invalid | 12 |
| #159 | 1 | 5 | 0 | 11: 3 plan-ready, 1 approved, 6 notices, 1 plan-invalid | 17 |
| #169 | 1 | 1 | 0 | 2: implementing, 1 notice | 4 |

Only the run comments are new each time, and they are the bulk. 7 of the 10 on #121 say only "`tNN` is ready to merge: #NNN", for example [#121 c-7582441569](https://github.com/oxc-project/oxc-factory/issues/121#issuecomment-7582441569). Each one is a 2-line header plus 1 line. The status table already shows the same fact.

**Repetition in build PR bodies** ([#165](https://github.com/oxc-project/oxc-factory/pull/165) 6.9 KB, [#166](https://github.com/oxc-project/oxc-factory/pull/166) 10.8 KB, [#170](https://github.com/oxc-project/oxc-factory/pull/170) 4.3 KB):
- The title appears 3 times: as the PR title, as the bold line under `### Task`, and as the progress comment's heading.
- The full task brief is pasted under `### Task`, even though the board page and `board.json` already hold it. Then the model's `### Changes` restates the same thing ("The board page now shows a task's `changes` — the paths its build creates or edits, which the planner returns…", #170).
- `### Done when` lists the conditions. The model's "## Done conditions" then repeats each one word for word in bold before saying how it is met (#170).
- "`vp run ready` passes" appears 3 times: in Done when, in the model's Done conditions, and in the footer "`vp run ready` passed in the factory sandbox".
- There are three path lists: `### Area`, `### Tests` (a subset of Files), and `### Files`.
- The headings are inconsistent: the template writes `### Changes`, then the model writes `## What the change does` under it, so a larger heading sits inside a smaller one.
- The preamble "Automated by the oxc-factory **build** agent… Review it as you would a contribution from a stranger." is identical on every PR.

**Repetition and filler in reviews** (bodies 2–4 KB):
- The summary describes the PR again, after the PR body already did. It also narrates process ("I read the whole diff and the code around it, checked the security path carefully, and ran the repo's own gates", [#165](https://github.com/oxc-project/oxc-factory/pull/165#pullrequestreview-6293720283)). On [#174](https://github.com/oxc-project/oxc-factory/pull/174#pullrequestreview-6296041684) it is a ~250-word list of every symbol the reviewer grepped.
- The summary repeats what is said elsewhere in the review. #174 says "Two suggestions, neither of which holds the merge: …", and those two suggestions are already the inline comments. #174 also mentions "I ran `vp run -r typegen` then `vp check`", which is the Checks section again.
- Some findings contain nothing to act on. For example, #165 has a **Suggestion** that ends "so nothing to do here — just make sure that task lands".
- The `**Merge:**` line on every planned task lists the changed files again ("changes `apps/factory/src/review/planned.test.ts`, …, and 4 more, which the repository's policy does not list under `auto_merge.planned-task`"), [#166](https://github.com/oxc-project/oxc-factory/pull/166#pullrequestreview-6294525823).
- In "Checks I ran", each entry is a whole sentence wrapped in inline code, so prose renders as monospace: `` `vp run ready at the root (typegen, vp check, both apps' tests, both builds — 8/8 tasks successful)` ``.
- Every review ends with the same footer ("It is a language model and can be wrong. Maintainers can rerun it…").
- Inline comments are not duplicated into the body: `placeFindings` already splits findings into inline and general.

**Status comment** ([#159](https://github.com/oxc-project/oxc-factory/issues/159#issuecomment-7605798007), 6.2 KB):
- The board is linked 4 times: each task id, the "Each task's brief, files and done-when list are on the board page…" sentence, the "Board: `board.json` at … on `factory/plan-159`. Board page." line, and inside the Approved line.
- After approval, every question still shows all of its options, and each row carries a `progress` link.

**Progress comments** end with the same 45-word paragraph every time: "The factory edits this comment as each run of `t01` goes: preparing the sandbox, implementing, verifying… Last updated…". Once the PR is open, the comment's only remaining line ("Opened #165… the review agent reviews it next") repeats the status table.

**Draft comment** (#121 t08): it opens with two paragraphs of preamble before the diff.

## Where it comes from

| Text | Template (code) | Model (prompt/skill) |
|---|---|---|
| Build PR body | `renderBuildPrBody()` in `build/report.ts`: preamble, Task + brief, Done when, Area, Tests, Files, footer | `summary` (`buildSchema`, "what the change does and how it meets each done condition"). `.agents/skills/build/SKILL.md` §"Your report" asks for "one line per done condition", which is what produces the repeated conditions |
| Review body | `renderReviewBody()` in `review/report.ts`: headline, Merge line (`decision.reason` from `plannedTaskRefusal()`/`policyRefusal()`), `inlineCode()` around each check, footer | `summary` ("what the pull request does and your assessment, in a few sentences"), `findings`, `checks` in `reviewSchema`. `review/prompt.ts:112` ("a short summary"). The review skill gives no guidance on writing the summary |
| Status comment | `renderStatus()` in `plan/report.ts` (board-link sentence at l.368, `Board:` line at l.221) | Plan `summary` and outline (plan skill, `planOutputSchema`) |
| Run comments | `renderPlanReady`, `renderApproved`, `renderNotices` (`plan/report.ts`); the notices come from `nextActions()` in `plan/schedule.ts` (`ready` at l.217) | none |
| Progress | `renderProgress()` in `build/progress.ts:568` | none, apart from the not-implemented reason |
| Draft | `renderDraft()` in `build/draft.ts` | implementer summary |

Most of the repetition comes from the templates: the PR body sections, the review footer and Merge file list, the status links, the notice header and the progress paragraph. Most of the length and process narration comes from the model, and the schema descriptions invite it: "what the PR does" in the review summary, and "how it meets each done condition" in the build summary.

## Comments on an issue

How each kind is posted today:

| Kind | How it is posted |
|---|---|
| Status | One comment, upserted by `direction` marker |
| Progress | Upserted per task by `build-progress` marker |
| Draft | Upserted per task |
| Problem | Upserted by `problemMarker()` |
| Failure notice | Upserted inside the status comment, or as a run comment |
| Run comments (plan-ready, approved, refused, plan-invalid, answer notes, implementing, bug-ready/building, notices) | A new comment per run, keyed by `runMarker(runId)`, which only dedupes replays |

**Folding everything into the status comment is the wrong fix.**
- Edits do not notify anyone. A writer needs a ping when something needs them: a plan to approve, a PR to merge, a task that needs a person, or a draft to apply.
- The status comment is capped at `MAX_STATUS_BYTES` = 32 KB minus `COMMENT_MARGIN` (`plan/fit.ts`). This is half of GitHub's 65,536-character limit, because #89 showed a ~33 KB comment stops taking ticks. Progress history per task would eat that budget, which is sized for the worst case of the table.
- Ticks and quote-replies are bound to that one comment. Making it longer and edited more often makes ticking fragile, and edits that race a person's tick are more likely.

**Recommended model**
1. **One status comment** (as now), slimmer: one link to the board, and questions collapsed to the chosen answer once approved.
2. **Only comments that need someone.** Post a new comment only when a person must act: approve, answer, merge, apply a draft, a task needing a person, a failure, or board done. Drop "Approved by" (the status comment already shows it). When a new needs-you comment supersedes an earlier one, delete the earlier one (REST `DELETE /issues/comments/{id}`; the App already owns them) or minimize it (GraphQL `minimizeComment` as OUTDATED; the Worker already uses GraphQL). Then the issue shows only the current asks, and the notification still fires. Batch all of one advance's notices into one comment, as is already done.
3. **No progress comment per task.** Either use one "Builds" comment per issue, upserted with one line per task run (8 comments become 1 on #121), or move progress to the board page and keep only the status cell. Once the PR is open, the PR is the progress record. Note that the status cell links `progressComments()`, so the link target changes.
4. The draft comment stays: it is something a person must act on.

Under this model, #121 would have had about 1 status, 1 builds, 1 draft, and about 4 live needs-you comments, instead of 23.

## Recommendations

Ordered by impact on readers. Template changes are factory direction. Skill and prompt changes need a person to merge (skills under `.agents/`).

1. **Build PR body without path lists** (template + review prompt). In `renderBuildPrBody()`:
   - Drop `### Task` (brief), `### Done when`, `### Area`, `### Tests`, `### Files`.
   - Keep the `Task tNN of #N` link line, a one-line disclosure, the sensitive-file warning, and the run id.
   - **First**, give the review prompt the approved task (brief, done conditions, area) from the board as wrapped `<task>` data. Today the PR body is the reviewer's only copy of the spec (see Second pass).
   - Size **M**.
2. **Build report: why / behavior / risk / verified** (skill/prompt). In `build/SKILL.md` "Your report" and `buildSchema.summary`, replace the request for "one line per done condition" with:
   - why;
   - what behaves differently, before and after;
   - risks and limits, including what was not checked in the sandbox;
   - verification in one line.

   Tell it: no file or test lists, no per-file walk-through, no restating the task, no `#` headings. Make `tests` optional now and remove it later, so in-flight turns still validate. Size **S**.
3. **Review summary as an assessment** (prompt/skill). Change `reviewSchema.summary` to: "≤3 sentences: whether it is right and does what the task asks, the main risk, and what would change your verdict (or what a person merging must check by hand). Do not describe the change, list files or tests you read, or repeat findings or checks." `review/prompt.ts:36` already says "do not restate the diff", and the model ignores it, so the schema text is where this belongs. In `review/SKILL.md`, add: "a finding asks for a change; drop notes that need none". Size **S**.
4. **Review template** (template). In `renderReviewBody()`:
   - Collapse checks to one "Verified:" line, by splitting `checks` into `{command, result}`. Never list per-file reads.
   - Shorten the planned-task refusal reason in `policyRefusal()` so it names no paths (it currently shows 5 of them plus "and N more").
   - Footer: "<sub>oxc-factory review agent (a language model; it can be wrong) · run `id` · `/review` to rerun</sub>".
   - Size **S**, plus updating the `report.test.ts` wording.
5. **Run comments** (template). Remove the "Approved by" comment. Delete or minimize superseded plan-ready and notice comments. Drop "ready to merge" notices for PRs a person was already asked to review, or keep them and delete the previous notice. Change `PlanWorkflow` comment steps and `renderNotices()`. Size **M**, because it needs comment-id tracking per kind, which the run already does for markers.
6. **Progress** (template). Replace per-task comments with one upserted builds comment per issue, or move progress to the board page. Remove the explanatory paragraph either way. Change `build/progress.ts` and the `progressComments()` readers. Size **M**.
7. **Status comment** (template). In `renderStatus()`:
   - Use one board link: drop the l.368 sentence and keep the l.221 `Board:` line, which `QUOTED_STATUS` matches.
   - After approval, show each question as "q1: *chosen option* (by X)" instead of every box.
   - Size **S**. It also frees `MAX_STATUS_BYTES` headroom.
8. **Draft preamble** (template). Shorten it to two sentences in `renderDraft()`. Size **S**.

Not sampled: triage comments (`triage/report.ts`). Apply rule 3's "assessment, no narration" there too after a look. This is unverified.

## Second pass: what depends on each cut

The rule applied throughout: PR bodies and reviews list no changed files or tests.

### Who reads what

| Text | Readers in code |
|---|---|
| PR body | The review agent reads it as `<pull_request><body>` (`review/pr.ts:100`, `review/prompt.ts:74`). The rebase prompt does too. |
| `report.tests` | Only rendered (`build/report.ts:95`). |
| Area check | Reads the diff (`areaViolations()`, `plannedTaskRefusal()`, `pulls.listFiles`), never the body. |
| Reviewer's file list | The prompt already gives it one (`renderFiles()`). |
| Eval | Builds its review input from the case's issue body (`changePullRequest()` in `eval/change.ts`), not from `renderBuildPrBody()`. |
| Review `summary` | `fixFindings()` passes it, with the findings, to the next fix round. |

### Each cut, classified

| Cut | Depends on it | Verdict |
|---|---|---|
| PR `Tests`, `Files` lists; model's per-file narration | nothing | **safe**. `buildSchema.tests` becomes optional, then is removed. |
| PR `Task` brief, `Done when`, `Area` | The reviewer's only copy of the spec: on #165 it read `board.json` by hand to check the area. | **safe with a code change**: read the approved task in load-pr (`readApprovedBoard()`, as `readPlannedTask()` does) and pass it to `reviewPrompt()` as `<task>`, trusted board data, better than the untrusted body. |
| PR `Builds task tNN of #N…` line | The only link to the issue. It carries no closing keyword by design. | **keep** |
| Sensitive-file `[!WARNING]` (`isSensitivePath`) | The only "check closely" signal for CI and deploy files. It names paths as a risk, not as a change list. | **keep** |
| PR preamble and footer | The PR body can become the squash commit message, so shorter is better. | **safe**. Keep "built by the oxc-factory build agent from an approved plan" and the run id. |
| Review `#### Checks I ran` list | nothing | **safe**: replace with one "Verified:" line |
| Review summary trimmed | `fixFindings()` feeds it to fix rounds | **safe** if a changes-requested summary still says why it does not approve. |
| Review Merge line's file list | `decision.reason` comes from `policyRefusal()`. The not-merged reasons are documented. | **safe with a code change**: same reason, without paths. Update `report.test.ts`. |
| Review footer | `/review` reruns, `docs/agents/review.md:25`; the footer is the only in-PR hint. The run id leads to the log. No doc requires the language-model disclosure, but it is the PR's only AI disclosure. | **keep** all three, shortened |
| `reviewMarker` / `<!-- oxc-factory:… -->` markers | Used to find and upsert comments | **keep** |
| Status: "Each task's brief…" sentence | nothing parses it | **safe** |
| Status: `Board:` line | `QUOTED_STATUS` uses it to detect a quote of the whole comment (`plan/answers.ts:118`) | **keep** (or change the regex) |
| Status: `Task tNN:` lines | `quoteFeedback()` and `sameTitle()`. Shown only before approval already. | **keep** |
| Status: "To change a task, quote-reply…" | The only instruction for task feedback. Already shown only before approval. | **keep** |
| Status: question options after approval | `boxes()`/`tickChanges()` read them, and `pendingAnswers()` compares them, but only up to approval. The `answered by` attribution comes from `answeredBy()`. | **safe with a code change**: after approval, render `q1: chosen (answered by X at T)`, keeping the attribution. Check that an answer run on an approved board ignores missing boxes. This is unverified. |
| Status: close-out boxes (`doneBoxes()`), status marker (`shownStatus()`) | Close-out ticks | **keep** |
| Status: `progress` link per row | Costs bytes in `worstLinks()`/`worstStatusBytes()` | **keep** while progress comments exist |
| "Approved by" run comment | nothing. The status comment shows the approver, the label time and the recording commit. | **safe** |
| Plan-ready / notice comments | Notifications, and audit of which revision was asked for | **keep the comments**. Minimize superseded ones (GraphQL `minimizeComment`) rather than delete. The board branch keeps every revision. |
| "ready to merge" notices | The App's own review is a COMMENT and requests no reviewer, so this is the only ping to a person who must merge. | **keep**, batched |
| Progress comments | `progressComments()` (status links). They are the only place showing failure reasons, per-attempt history and log links (the status cell never shows the reason, `docs/agents/build.md:20`). | **keep the content**. **Safe with a code change**: one upserted builds comment per issue, with the marker, `progressComments()`, the link targets and the docs changed together; check its worst size against 64 K (unverified). The 45-word trailing paragraph is **safe** to cut. |
| Draft preamble | The "apply only a revision the factory wrote" warning protects against an edited diff. The `git apply` and close-out steps are how a person acts. | **keep** those three. The rest is **safe** to cut. |

### What the trimmed texts are missing

- **PR body**:
  - Why the change exists (the brief's first sentence, which the cut removes).
  - Behavior before and after, in user terms.
  - What a person merging should check by hand.
  - What was not checked (#165's "Not checked in the sandbox" paragraph is the best thing in the sampled bodies; keep it).
- **Review**:
  - What would change the verdict.
  - For an approval that a person must merge, the one or two things to look at.
  - Whether the task's done conditions are met, as one line naming any that are unmet. Today this is buried in narration.
- **Notices**: who must act. The factory cannot mention anyone (`neutralize()`), so the ping reaches only subscribers. Say "a writer merges" so a subscriber knows it is for them.

## Examples

**Build PR body (#170), proposed.** No file or test lists:
```
Task `t04` of #159 ([brief](…/plans/159#t04), approved board `a66b645`), built by the oxc-factory build agent; review it as a stranger's change.

Why: the planner's `changes` list (t03) was kept in `board.json` but shown nowhere.
Behavior: the board page shows a task's `changes` after its files. A board without them renders as before, and a malformed list is still refused.
Risk: none outside the website; the page reads GitHub only.
Verified: `vp run ready` passed in the factory sandbox.
<sub>Run `build-159-t04-a66b645d7ada-a1`</sub>
```
(about 0.5 KB, down from 4.3 KB)

**Review (#165), proposed:**
```
### Review: approved
Correct, and meets the task's done conditions. The risk was model text reaching the notice: only `path`/`code`/`expected` are read, and model-chosen keys show as `?`. A degraded error on replay falls back to the bare phrase. A person merging need only confirm t05 documents it.

**Merge:** a person merges this; the policy does not auto-merge these paths.
Verified: `vp run ready`; adversarial Zod issues through `failureDetail()`.
<sub>oxc-factory review agent (a language model; it can be wrong) · run `review-165-build-679c67668c0b` · `/review` to rerun</sub>
```

**Notice, proposed.** One live comment that replaces the previous one:
```
Needs a writer: merge #153 (`t07`) and #150 (`t06`). [Plan](…)
```
This replaces separate "The plan's build needs attention (see the plan): - `t07` is ready to merge" comments, one per advance.
