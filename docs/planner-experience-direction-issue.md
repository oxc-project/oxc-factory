# Planner experience: name a plan's schema failure, and keep each brief's changes inside its task's area

Draft of a direction issue, to file with the Direction form (`.github/ISSUE_TEMPLATE/direction.yml`) once #123's board is done. Everything below the line is the issue body.

---

### Goal

When the planner fails, its notice says where; and a task's brief never sends its build to change a file outside the task's area.

Two failures on #124 cost a writer time:

- **A schema failure said nothing.** A plan run failed at step `plan`, and the notice can say no more than "the planner did not finish (the plan did not match its schema)" (`failureSummary()`, `plannerText()`). The run's own log held the reason, a list of Zod issues starting at `questions[0].options[0]: expected string`, and a maintainer had to read the log and paste it on the issue to see that the planner had written each option as an object. The notice could have named that path: it is schema data, not model text.
- **A brief's change reached outside its area.** On the first board (`8e4aa9f` on `factory/plan-124`), t02 widened `BuildTrigger` and the scheduler's fix `Action`. Its area was `apps/factory/src/plan/`, `build/trigger.ts` and the new `fix-command.ts`, but the widened types are read in `build/builder.ts`, `build/progress.ts` and `build/workflow.ts`, outside it, so the build could not pass `vp check` without them. Attempt 1 failed "in a way a retry cannot change", and the maintainer commented to widen t02's area and re-planned (`f79279f`), whose t02 lists those files and says why.

What it should do:

- **The schema path in the notice.** When the planner's step fails with `ThinkPromptValidationError` (`schema` in `plannerDetail()`, `apps/factory/src/plan/report.ts`), the failure notice names up to three of the failing paths with the expected type and the issue's code, such as `questions[0].options[0]: expected string`, and how many more there were. They come from the Zod error's `issues` (`path`, `code`, `expected`), read in the record-failure step like `failureDetail()`'s other details, never from any message text, which can quote the model's output. A path segment is shown only when it is an array index or a key the output schema itself declares at that point; any other segment (a key the model chose) shows as `?`. The questions round's steps (`questions`, `fix-questions`) get the same treatment as `plan` and `fix-plan`: today `failureDetail()` and `failureSummary()` name only the latter two, so a questions turn that fails reads "the run stopped unexpectedly".
- **Callers in the area (planner rule).** The plan skill (`.agents/skills/plan/SKILL.md`) and the system prompt (`apps/factory/src/plan/prompt.ts`) tell the planner that a task's area holds every file its change must touch, including the callers of a type, function or export it changes, which it finds by searching the clone it has; when that pulls in another task's files, it merges the tasks or adds a dependency. This sits next to #123's dependency rule (a dependency's brief says what it provides), which covers the opposite direction.
- **Named changes in the area (factory check).** `validatePlan()` (`apps/factory/src/plan/board.ts`) refuses a task whose brief names a file it must change that its area does not match, naming the task, the file and the area, so the fix-plan round fixes it before a board is published. Files a brief names only to read stay allowed. How the check tells the two apart is the plan's design question below. Like `rootError()` and #123's file count, it is a planning check: `checkBoard()` does not run it on an approval.

### Constraints

- A notice shows only the factory's own words and data it reads itself (`AGENTS.md`, plan: the notice's detail): never an error's message, model text, a URL or command output. Schema keys come from the factory's schemas, indices are numbers, codes and expected types are Zod's fixed vocabularies; anything else is not shown. The detail is read inside a step so a replay shows the same notice, and it reaches GitHub through `src/markdown.ts` (`inlineCode()`).
- The brief check over-approximates nothing it cannot prove: a path it cannot resolve to a file at the commit the planner read, or to a new file the brief says it creates, is not an error. Briefs often write paths relative to `apps/factory/src/` (`build/builder.ts`), so resolve them against the tree the plan run reads (#123's `count-files` step) rather than as written.
- The skill change under `.agents/skills/plan/` is built by the factory and merged by a person; plan it as its own task, or with the prompt, so the person merges a small diff.
- Every existing board, `implementBoard()`'s included, still parses and approves: anything added to the planner's output schema is optional, and `checkBoard()` is unchanged.
- Builds may not change pnpm's settings (`checkBuildManifestChange()`). A person merges every planned task.

### Questions for the plan

- **How the check finds a brief's changes.** (a) A new optional `changes` list per task (paths the build creates or edits), checked against `files`, with the brief free to mention anything; (b) the brief's backticked paths, with a fixed "Read first:" line exempt; (c) no factory check, the skill rule alone. Recommended: (a), since it is structured data `validatePlan()` can check without reading prose, and the board page can show it.

### Done when

- A plan run whose planner output fails its schema posts a notice naming the step, up to three paths with the expected type, and the count of the rest; a unit test feeds `failureDetail()` a `ThinkPromptValidationError` whose issues include a model-chosen key and an object where a string belongs, and the notice shows `?` for the key and no message text.
- A failure in `questions` or `fix-questions` names the planner's cause as `plan` and `fix-plan` do (test).
- `validatePlan()` refuses a task whose named change lies outside its area, and accepts #124's re-planned t02 (`f79279f`); `board.test.ts` covers both.
- The plan skill and `prompt.ts` state the callers rule.
- `docs/agents/plan.md` (the failure notice and the checks) and `AGENTS.md` (the plan rules and the code map) describe the changes. `vp run ready` passes.

Measured afterwards: no build attempt fails on a file outside its task's area that the planner could have found, and no maintainer pastes a run's log to read a plan's failure.

### Out of scope

- Retrying the planner's turn with its schema errors (the schema failure is still reported, not fixed).
- The build agent's `-invalid` turns and the progress comment's failure phrases.
- #123's size and dependency rules and its `count-files` step, which this builds on.
- Widening an area after approval without a re-plan.

### Design doc

docs/design/factory-improvement-plan.md
