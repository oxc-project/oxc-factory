# Design: plan questions first

Status: accepted on 2026-12-08 with its own recommendations for the four open questions ([improvement plan §5, Q4](factory-improvement-plan.md#5-decisions)). Item 5, the short status comment, was built in #95, and phase 3 of the [improvement plan](factory-improvement-plan.md#4-sequenced-plan) is built: the questions round, answers on a questions revision, detail patches, and the size and dependency rules. It follows the #43 live test (finding F8) and changes the plan agent ([M1](self-development-m1.md), [M2 §7a](self-development-m2.md#7a-answering-questions), [docs](../agents/plan.md)).

## Problem

In #43 the planner wrote an 8-task board on the recommended answer to q1 (rebase on every push). The maintainer answered d (a merge label and a merge queue), which discarded every task and cost a second 6-minute planner run in a fresh sandbox. F8's other findings come from the same flow: every answer or feedback re-runs the whole planner, a pre-ticked recommendation cannot be confirmed (ticking it is no edit), and the status comment is about 24 KB (23,746 bytes on #43), with the boxes and the `Task tNN:` lines buried among eight task briefs.

Writers' comments that already answer a question (F7) and a progress signal are being fixed separately; this note assumes both.

## The flow a maintainer sees

**With design questions** (#43's case):

1. A writer adds `plan: run`. The planner reads the code and returns only what it must ask: a summary, the design questions with options and a recommendation, and a one-line outline of the tasks it expects for the recommended answers. No tasks are planned. The factory publishes a **questions revision** and the status comment shows the questions, the outline and a box **Plan the tasks with these answers**.
2. Writers tick options or quote-reply `Question qN:`. Each answer is recorded by a short run with no sandbox and no planner (seconds), like an approval run, and the comment is rendered again. Nothing is re-planned yet.
3. The tasks run starts when every design question has a writer's answer, or when a writer ticks the plan box, which also records each untouched recommendation as accepted by that writer (the lock-in gap). The planner gets the answers in the previous board, as today, and returns the tasks, with detail questions only. The factory publishes a **tasks revision**, as today's board.
4. Writers answer detail questions (patched in, no planner run, below), give task feedback (a re-plan, as today) and add `plan: approved`.

**Without design questions**: step 1 continues straight into the tasks, in the same run and the same conversation, and publishes a tasks revision. One run, as today, plus one short turn.

| #43, by run                 | Today                                           | Proposed                                              |
| --------------------------- | ----------------------------------------------- | ----------------------------------------------------- |
| First board                 | plan run, ~6 min, 8 tasks                       | questions run, ~2-4 min, no tasks                     |
| Answer q1 = d               | answer run: record, then a full re-plan, ~6 min | answer run, no sandbox, seconds; starts the tasks run |
| Tasks for the chosen design | (the re-plan above)                             | tasks run, ~6 min                                     |
| Sandbox runs / planner time | 2 / ~12 min, 8 tasks thrown away                | 2 / ~8-10 min, nothing thrown away                    |
| A later detail answer       | full re-plan, ~6 min                            | patch, seconds                                        |

The times are rough: today's are from #43; the questions run's are a guess (it reads the code but writes no briefs) to be checked on the first live run. The gain is less in minutes than in nothing being planned on a guess, and in each answer no longer costing a sandbox.

## Design versus detail

The planner classifies each question, and the prompt gives it one test: **would a different option give a different task list?** That is, different tasks, different file areas, or different dependencies. If so it is a design question; it asks those first, and plans no tasks. If the options change only how a task does its work inside its area (a name, a default, a threshold, a wording), it is a detail question: it recommends, plans on the recommendation, and names the tasks it affects (`tasks: ["t03"]`).

Also design questions, whatever the test says: a conflict between the direction and a writer's comment that F7's rule cannot settle (#43's q1 was one), and a choice of which agent or package owns the work.

Rules the factory checks (`validatePlan()` and a new `validateQuestions()`):

- At most 3 design questions per round, and at most 2 questions rounds per direction (`MAX_QUESTION_ROUNDS`). A tasks run that finds a new design question may publish a second questions revision; the third time it must recommend and plan.
- A tasks revision carries every answered design question in the same words (id, text, options, recommendation), so its answer stays; it may ask no new design question once the cap is reached.
- A detail question names 1 or more tasks of its board in `tasks`; a design question names none.

Misclassification is the main risk. A design question asked as a detail costs what it costs today (a re-plan, below); a detail asked as a design costs one short round. The prompt says to lean toward detail when unsure, because the cost of a wrong guess is the same as today's.

## Board and comment format

`board.json` gains (absent means today's behaviour, so every existing board, `implementBoard()` included, still parses):

- `phase: "questions"` on a questions revision, with `tasks: []` and `outline` (up to 12 one-line strings, the planner's text, shown as data); absent on a tasks revision.
- `questions[].kind: "design" | "detail"` and `questions[].tasks` (detail only). Absent `kind` reads as `detail` with no `tasks`, so an old board re-plans on every answer as today.
- `questions_round` (1 or 2) on a questions revision; a tasks revision carries its direction's rounds (the same title and body), so the cap counts per direction.
- A new answer kind `accepted`: the recommendation, with `by` and `at` of the writer who ticked the plan box. `answerErrors()` accepts it like `option`.

The **status comment** shrinks to what a writer acts on (item 5). The board's full text, which the website board page (`/plans/$issue`) already renders from `board.json` (briefs, files, done conditions), moves there:

- the markers, one line with the revision and a link to the board page;
- the summary (up to 2,000 characters, as today);
- on a questions revision: the outline, the questions with their boxes, and the plan box;
- on a tasks revision: one line per task, `- Task tNN: <title> (M, depends on t01; factory builds)`, which stays quotable for feedback and replaces both the table and the `<details>` blocks; then the detail questions; then a short "How to answer, give feedback and approve" in one `<details>`;
- once building: the state per task on the same lines, and the close-out boxes.

On #43 that is about 4 KB instead of 24 KB. The planner's text then reaches GitHub in fewer places; the website shows the rest with React's escaping and no raw HTML, as now. The board page needs the phase, the outline, question kinds and the `accepted` answer.

## Answers, re-plans and patches (item 4)

What an answer run does, by board and answer:

| Board     | Answer                            | Today           | Proposed                                                                          |
| --------- | --------------------------------- | --------------- | --------------------------------------------------------------------------------- |
| questions | tick or Other                     | —               | record only; start the tasks run when every design question has a writer's answer |
| questions | plan box                          | —               | record `accepted` for the rest; start the tasks run                               |
| tasks     | tick on a detail question         | record, re-plan | **patch**: record, no re-plan                                                     |
| tasks     | Other on a detail question        | record, re-plan | record, re-plan (free text may change the design)                                 |
| tasks     | tick on a carried design question | record, re-plan | record, re-plan (unchanged)                                                       |
| tasks     | task feedback                     | record, re-plan | unchanged                                                                         |

A **patch** is a revision the answer run commits with the new answer and `replan: false`: the Workflow writes it from the board it read and the box the writer ticked, so no agent text is added and no sandbox runs. The tasks' briefs still say what the planner wrote; the build agent gets the board's answers for its task's detail questions inside `<plan>`, and the build prompt says a recorded answer wins over the brief. The planner prompt says to write a detail question's affected briefs as "per qN" rather than baking the recommendation in.

Risks of patching, and what bounds them:

- A brief that contradicts the answer in ways "per qN" did not cover: the build prompt's precedence rule, and review reads the same answers. A writer who sees it can quote-reply the task, which re-plans.
- A detail question that was really design: the answer is recorded but the tasks stay; a writer adds `plan: run` (re-plan with the answer) or gives task feedback. No worse than today, which re-plans anyway.
- Approval: unchanged. A patch is a revision like any other, so `committedBefore()`, the live comment check and `pendingAnswers()` hold as they are.

## Rules kept and rules changed

Kept as they are: only writers' answers, ticks and labels count, checked live by the queue and again by the run (the plan box is a tick, through `tickChanges()`, under the same checks, the revision marker and the one-box-per-edit rule); issue, comment, answer and planner text stay data, wrapped for the planner and passed through `neutralize()` to GitHub; the Workflow does every write; the board branch, `checkBoard()` against today's policy, the direction hash, `committedBefore()`, `planningAt()` and `pendingAnswers()` for an approval; the scheduler and build checks.

Changed, each named:

1. **M2 §7a, "an answer run ... plans again in the same run".** On a questions revision, and for an option tick on a detail question, the answer run records without planning. Why: those answers do not change the task list, or there is none yet.
2. **`replan` semantics.** A questions revision is not `replan: true`; it waits for answers, not for a run already started. `checkBoard()` and the approval refuse `phase: "questions"` as they refuse `replan: true`, with "answer the questions; the factory plans the tasks next".
3. **A recommendation is no longer only `recommended`**: the plan box records `accepted` with the writer's login from the event's sender, checked live. Why: the lock-in gap. Approval still approves every ticked answer, so on a tasks revision the label is the lock-in, as today.
4. **The status comment no longer shows briefs, files and done conditions.** The approver approves the board revision, whose full text is on the board page and the branch. Why: item 5. The approval comment links the board page at the approved SHA.
5. **`checkApprovedBoard()` and the website** treat `phase: "questions"` as never approvable and render it; the scheduler needs no other change, since it only reads approved boards.

## Open questions

1. **When does the tasks run start?** a) when every design question has a writer's answer, or a writer ticks the plan box; b) only on the plan box; c) after a quiet period. Recommend a: #43's single answer would start it with no extra click, and the box covers accepting recommendations.
2. **Patch detail answers, or keep re-planning?** Recommend patching option ticks only, with Other and feedback re-planning, as above. The fallback is to ship the questions round alone (PR 1-3) and keep today's re-plan for every tasks-phase answer.
3. **How small should the comment be?** a) task lines plus questions and actions, details on the board page; b) keep briefs in `<details>`. Recommend a, since the board page exists; the cost is one click to read a brief, and a board page that must stay up (it is read-only and credential-free).
4. **Caps.** Recommend 3 design questions per round and 2 rounds; revisit after the first few directions.

## Build estimate

Five PRs, each passing `vp run ready`, in order; about 3-4 days of agent time with reviews.

1. **Board format** (S): `phase`, `outline`, `questions_round`, question `kind`/`tasks`, the `accepted` answer; `checkBoard()`, `checkApprovedBoard()` and `answerErrors()` updated; old boards parse unchanged. Tests in `board.test.ts`.
2. **Questions round** (M): the planner's scope turn and output schema, `validateQuestions()`, the plan run's branch into a questions revision or straight on to tasks, the prompt's design test, the round cap.
3. **Answers on a questions revision** (M): record-only answer runs, the plan box in `tickChanges()`/`resolveAnswers()`, the start rule, the tasks run's carried design questions. Docs: `docs/agents/plan.md`, M2 §7a amended.
4. **Detail patches** (S-M): patch revisions, the build prompt's answers and precedence rule, the planner's "per qN" rule.
5. **Smaller comment and board page** (S): `renderStatus()` task lines and the actions block; the website's phase, outline and answer kinds.

PR 5 does not depend on 2-4 and could go first, since the comment size is the cheapest win.
