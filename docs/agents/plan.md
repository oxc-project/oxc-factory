# plan

Plan turns a direction issue into a plan. A direction issue is a larger goal written as an issue. The plan is a task board that a maintainer approves. After approval, plan schedules the tasks of the board for the [build](build.md) agent until each one is merged. This is self-development ([M1 spec](../design/self-development-m1.md) for planning, [M2 spec](../design/self-development-m2.md) for building).

Someone who can push adds the `plan: run` label to an open issue. Then:

1. It checks live that the issue still has the label. It checks that the issue's events name the person who added it, as the webhook reported them, as the last adder of the label. It checks that this person can push (the triage role can add labels without push access). If any check fails, it removes the label and says why.
   - It removes `plan: run`, so adding it again plans again.
   - It reads the issue and the comments of people who can push. The planner treats those comments, oldest first, as amendments to the issue body, and follows them. Only a conflict that it cannot resolve becomes a question. It recommends what the newest comment says.
   - The board pins only the title and body of the issue (their hash). So a comment posted after a board is published does not block its approval. To plan it in, add `plan: run` (or quote-reply a task).
   - Triage leaves every issue with a `plan:` label alone.
2. It clones the default branch. It reads the repository's [policy](policy.md) and its skills from the default branch through the GitHub API, never from its sandbox: the core skill, [`.agents/skills/plan/SKILL.md`](../../.agents/skills/plan/SKILL.md), and the extras it may load with `activate_skill`. An invalid policy ends the run. A repository with no plan skill gets the factory's default; a plan skill that is there but unusable ends it. It reads the repository's `AGENTS.md` files at the same commit, and gives each one to the agent as it opens the files that one covers ([guides](../adding-agents.md#the-repositorys-agentsmd-files)).
3. Before it plans any task, the agent decides whether the plan depends on a design decision. See [Design questions](#design-questions).
4. The agent reads the code and returns a plan. See [The plan](#the-plan).
5. The factory checks the plan. See [Checks on the plan](#checks-on-the-plan).
6. It commits `board.json` to `factory/plan-<number>`, a branch whose history holds only board revisions. It updates one status comment on the issue with the plan and the commit SHA of the board. It removes `plan: approved`, and labels the issue `plan: ready`. From the moment it starts planning until the run ends, published or not, the issue carries `plan: planning`, so a run in progress shows. Answer runs that plan again set it too, and so does the tasks run.

An answer run that records only task feedback does not plan the whole board again. It keeps the previous board and plans only the tasks the feedback changes. See [Changing a task](#changing-a-task).

## Design questions

A design question is a question where a different option would give a different task list. That means different tasks, different file areas or different dependencies. Two kinds of question are design questions whatever that test says:

- a conflict between the direction and a writer's comment that the amendment rule cannot settle;
- a choice of which agent or package owns the work.

A detail question is a question whose options change only how a task does its work inside its area. For a detail question, the agent recommends an option and plans on it. It writes the briefs of the tasks that it names as `per qN`, where the text of the option would go. It does not bake the recommendation in. A writer's answer to it is recorded without planning the tasks again, and the build reads it beside the brief, where it wins. When the agent is unsure, it leans toward detail.

An answered question does not stay open. Every revision the factory publishes moves each answered question out of `questions` and `answers` and onto the board's `settled` list: the question whole, with its id, text, options, recommendation and kind, and the answer it got. So the caps of 5 open questions and 3 design questions count only what is still open, and a questions revision carries the settled list beside the design questions it asks. A settled question has no boxes in the status comment. A writer reopens one by quote-replying its `Question qN:` line (see [Answering questions](#answering-questions)). The build reads a settled detail question's answer beside every brief, as it reads an open one.

A board holds at most 16 settled questions. The plan step refuses a plan whose carried settled list plus its open questions pass that cap, with an error that says how many questions are left to ask. Only a reword a writer asked for turns a settled entry back into an open question: the planner changes its text or options, and a comment by someone who can push, written after the answer, quotes or names it. That question is open again, so it still counts toward the cap. So at the cap a direction asks no new question, and the planner plans on recommendations.

Question ids are `q1`, `q2` and so on, of one or two digits. A new question takes an id that no open question and no settled entry uses, so a planner that starts again at `q1` cannot collide with a settled answer.

If the agent asks design questions, it returns:

- a summary;
- up to 3 questions, each with 2 to 4 options and a recommendation;
- an outline of up to 12 one-line tasks that it expects to plan.

The factory checks them: the ids, the options, the recommendations, the caps, and the round. The round is 1, or the `questions_round` of the previous board plus 1. It refuses a round past 2 rounds per direction. A tasks revision carries the rounds that the direction has had. So a re-plan after one still counts them, until the title or body of the issue changes. If the check fails, the agent gets up to three fix turns. Past the cap, the fix turn asks for no design question, so the planner recommends and plans.

Then the run commits a questions revision instead of a plan. The revision has `phase: "questions"`, no tasks, the outline, the round, and each question with `kind: "design"`. Its recommendation is recorded as the answer. It has `replan: false`. The run shows it in the status comment. It labels the issue `plan: ready` as for a board, so answer triggers route. It plans no task, and the run ends there.

`plan: approved` is refused on a questions revision ("answer the questions; the factory plans the tasks next"). The tasks come once the questions are answered. An answer run records the answers with no sandbox and no planner. Then the tasks run plans the tasks (see [Answering questions](#answering-questions)).

With no design question, the same run and the same conversation go on to plan the tasks. A round that asks only design questions a writer already answered on the previous board, in the same words (id, text and options) and for the same title and body, asks nothing new, so it goes on to plan the tasks too, whatever the round.

## The plan

The agent returns:

- a summary;
- up to 12 tasks, each with a file area, a brief, done conditions and a size;
- up to 5 open questions with options. Answered questions ride the board's `settled` list beside them, and the caps count only the open ones (see [Design questions](#design-questions));
- picks: values that the planner chose for an ask it could not ask about.

A pick has an id (`p1`, `p2`, ...), the id of the task it is for, the value, the ask it follows from in the direction, and a reason. The value is at most 100 characters; the ask and the reason are at most 200 each. There is no limit on how many picks a plan holds: the 64 KiB plan and the status comment's budget bound them. The planner records a pick only when it cannot ask: the open questions already reach their cap, or a fix turn asks no question. A value that the direction or a writer already gave is used as given, with no question and no pick. A pick that no comment touched is decided again on the next re-plan, which records it again or not; a pick a writer answered is a value a writer gave, so the planner plans by it and records no new pick. A pick's id never restarts at `p1`: a new pick takes an id that no pick on the previous board used. Every revision the factory publishes carries the previous board's answered picks, a questions revision too, each with the time it was asked and the answer a writer gave it, so a value a writer gave never lives only in a brief.

A re-plan that only task feedback asks for returns only the tasks the feedback changes, the tasks it adds and drops, or a declaration of a broader change. It never returns the whole board. See [Changing a task](#changing-a-task).

The skill and the system prompt tell the agent two things. A task's area also holds every file that its change must touch, the callers of what it changes included. The agent finds them by searching the clone. When that pulls in the files of another task, the agent merges the two tasks or makes one depend on the other.

A task may also name the paths that its build creates or edits (`changes`, at most 20). Each is a file at the commit that the planner read, or one that the build creates.

The model may return an option as an object and not a string. Before the plan is checked, the factory takes the option by its `text`, `label`, `option`, `title` or `value` (the first that is a string). It adds the `description` or `detail` of the option when it has one. An object that is lettered out of its place, or that has none of these, fails the step.

## Checks on the plan

The factory checks these things:

- the ids;
- the dependencies (no cycle);
- the file patterns;
- that no pattern starts with a near miss of a name at the root of the repository. An example is `agents/` for `.agents/`: the same name but for case or a leading dot, or a directory one character from an existing one. The factory reads the root at the commit that the planner read. A brand-new top-level name is allowed;
- that two tasks that may run at once have areas that cannot overlap;
- that no task's area matches more than 40 files at the commit that the planner read. This is a size proxy. The plan run counts the files in a step of its own (`count-files`), between the plan step and this check, and again for each of the plan's fix turns (`count-fixed-files`, `count-fixed-files-2` and `count-fixed-files-3`). A board checked at build time passes no counts, as for the names at the root;
- that a task's `changes`, when it names any, resolve against the same tree to files in its area. A path that names no file at the commit is one that the task creates. A task that names none is not refused. Like the counts, only the plan run reads the tree, so no approval runs this check;
- the picks: each id is `p1`, `p2` and so on, its value is at most 100 characters, and the ask it follows from and the reason are at most 200 each; it names a task of the plan; and no id is used twice. A plan may not give a pick an answer: only a writer does, by quote-reply. On `board.json`, a pick also holds `asked_at`, the time the plan run published it, and the answer a writer gave it, when one has: its text, who wrote it, when, and the comment it came on. An answered pick may name a task that the board no longer holds, because a re-plan may drop it; an unanswered pick may not. A questions revision holds only answered picks, so it refuses an unanswered one. A re-plan also refuses a pick that reuses an id of one of the previous board's picks, and its error names the next free id, as it does for a question;
- the sizes: each field's limit (a brief has none of its own), at most 64 KiB of JSON, and a status comment of at most 28,672 bytes of UTF-8. This is half of GitHub's comment limit, less 4,096 that the factory keeps for what it adds once the board is approved and building;
- for a re-plan that only task feedback asked for, one more check over the merged board: a task the feedback does not name, and that is not a follow-on, may not have changed, only a task the feedback names as a whole may be gone, and the previous board's questions must be as they were, but for a dropped task's id leaving a question's `tasks`. See [Changing a task](#changing-a-task).

The status comment shows these things:

- the summary;
- a table of the tasks;
- a line for each task to quote-reply, and one line for each of its done items;
- what a re-plan changed, with a link that compares it with the board it read;
- the questions;
- the settled questions, each with its answer, newest first;
- the picks: each open one on its `Pick pN:` line, then the answered ones, newest first;
- the out-of-scope list;
- a refused re-plan's note, when one was refused.

The brief, files, changes and done conditions of each task are on the board page of the website, which the id of each task links to. They are also in `board.json` at the revision shown. GitHub's UI did not save ticks on a status comment of about 33 KB, which showed every brief whole. So the comment stays well under that size.

Two parts of the comment take only the room the rest leaves, so they never make a plan too long. The done items come first: their lines are cut, and at the least each keeps its `Task tNN done M:` start. The settled questions then show as many as fit, newest first, each whole. When some do not fit, one line after them says how many more are settled and links the board page, which shows every settled answer (or `board.json` when there is no website). So a re-plan at every cap, with the most settled questions a board holds, still fits. The picks take the room that is left after the settled questions. Every open pick shows whole, on its own line, so the size check counts each one; the answered picks show as many as fit, newest first, each with its answer, then one line that says how many more are answered and links the board page. So any number of answered picks still fits, while a plan's open picks are bounded by the size check.

The factory checks the fit against the longest comment that the board can get. That means one of these two cases:

- The board is approved, every task's state is at its longest, and every question is answered with the longest Other text.
- The board waits for a re-plan with the most task feedback.

The status comment shows an Other answer or a piece of feedback up to 300 characters as shown. This is after escaping, so it is fewer when the text holds `<`. When it is longer, it ends in `…` and a link to the comment it came from. It shows a task's reason for needing a person up to 200 characters. `board.json` and `status.json` keep the whole text.

A turn whose report its schema refuses, or that ends without one, is asked for again in the same conversation instead of failing the run. A phase asks at most twice, each ask a turn of its own with 20 minutes, and the ask's prompt names the fields that failed, as the schema itself names them, never a value from the report; the run log names the same fields. A phase is a plan, a questions round, a carry re-plan or an amend, and its base turn and its fix turns share the two asks. With both asks spent, the turn's error ends the run as it did before, and the notice below says why it ended. An amend run's notice names the step and a general phrase for it, and does not say why the planner's turn ended.

A plan that fails gets up to three fix turns with the errors. The errors name each task by its id, the field, its length and its limit. For a status comment that is too long, they name its longest parts and how much to cut. For a plan over 64 KiB, they name the longest briefs. A failure on the third fix turn is reported on the issue and publishes nothing.

A run that fails in another way says so, in a comment of its own. The comment names the step where it failed, and why, in a fixed phrase. Examples are "the sandbox could not be prepared" or "the planner timed out". It adds the HTTP status of the GitHub API, or the exit code of a sandbox command, when there is one. The status comment keeps showing a board that can still be answered and approved. Only when there is no such board does the notice take the place of the status comment. There is no such board when there is none yet, or when one waits for a re-plan, or when the run committed a revision and failed to show it.

When the planner fails at any of its steps (`plan`, `fix-plan`, `questions`, `fix-questions`, `carry` or `fix-carry`, each later fix turn and each ask counts as the turn it belongs to), the notice also says why its turn ended. Examples are "the model API returned 503" or "the model ended its turn without returning the plan". This comes from the factory's own classification of the error, which the agent logs in full as `turn-error`. When the output of a turn failed its schema, the notice names up to three of its failing paths. Each has the code of the issue and, when the issue names them, the type that Zod expected, the values the schema allows, or the limit the value passed. Examples are `questions[0].options[0]`: expected `string`, `invalid_type`, and `tasks[0].size`: one of `S`, `M`, `L`, `invalid_value`. A key that the model chose is shown as `?`. The notice also gives the count of the rest. All of this is what the schema itself says, read from the Zod issues' fields and never from their messages or the output.

The factory, not the agent, sets who builds each task and who merges it:

- Build: a person, when the area of the task may touch `.github/`, `.vite-hooks/`, anything under `.agents/` but the skills in `.agents/skills/`, or the policy's `triage_forbidden`.
- Merge: a person, for now.

## The status comment

The status comment shows the summary of the plan, the task table (the id of each task links to its brief) and one line that links the board. How to answer, approve or change the plan is in collapsed sections.

### Answering questions

Each question in the status comment has a box for each option and one for Other. It starts with the recommendation of the planner ticked. To answer, someone who can push does one of these:

- ticks another box;
- or, for an answer of their own, quote-replies the line `Question qN:` and writes the answer below the quote. One comment can answer several questions.

The factory records each answer on the board with who gave it, and plans again. There are two exceptions:

- On a questions revision, an answer run only records the answer. It uses no sandbox and no planner. It renders the status comment again. The revision keeps `phase: "questions"` and waits for no re-plan.
- A tick on an option of a detail question is recorded without a re-plan too, as a **patch**. The run commits a revision with the answer and `replan: false`, with no sandbox, no planner and no `plan-started`. So the tasks stay as the planner wrote them, and the board can still be approved. An Other answer, a tick on a carried design question, task feedback, or a mix of them with a detail tick, plans again as before. So does a board that already waits for a re-plan.

An answer is recorded in place: it goes on the board's `answers`, beside the open question it answers, with who gave it and when. The question stays open on that revision. The next revision the factory publishes moves it onto the `settled` list, whole with its answer, and out of `questions`. So a question is asked once: once answered, it stays settled until a writer reopens it.

A quote-reply of a settled question's `Question qN:` line reopens it: the entry takes the writer's answer in place, with the comment recorded, and the run plans again. A reopen re-plans even when the same run also ticks a detail question's box, which alone would be recorded without a re-plan. An unrecorded reopen blocks `plan: approved`, as an unrecorded answer does.

The comment also has one plan box, `- [ ] **Plan the tasks with these answers.**`. A writer who ticks it takes every recommendation that is still on. It is recorded as an `accepted` answer by the writer, beside the option ticks of the same edit. A tick of it on a tasks revision is noted and ignored.

Once every design question has a writer's answer (`option`, `other` or `accepted`), a step of the answer run starts the **tasks run**:

- Its trigger kind is `tasks`. No label starts it. Its authority is unverified, so it never displaces a pending run. Its id is the id of the answer run plus `-tasks`.
- It carries the tip of the questions revision that it was started for.
- Its `load-tasks` step reads the issue and its comments live. It ends skipped, as the skips of an answer run do, unless all of these hold: that tip is still the tip of the branch, the board passes the checks, it is a questions revision, and every design question has a writer's answer.
- The queue can drop it, when another run is already waiting. Then the answer run posts a comment that says so. If the waiting run does not plan the tasks, a writer adds `plan: run`.
- Then it goes through `plan-started`, `plan: planning` and the questions and plan steps of the plan run, with the answered questions revision as the previous board. It ends with `plan-ended` and cleanup.
- Its tasks revision carries every answered design question on the settled list, in the same words and with `kind: "design"`, its answer, and the round that asked it, so the cap holds. It carries the previous board's answered picks too, each with the time it was asked and the answer a writer gave it. A new design question that its questions step finds publishes a second questions revision; one it asks again in the same words is already answered, so it asks nothing. Past the cap, the fix turn plans on the recommendations.

A re-plan keeps every answer a writer gave. It carries the previous board's `settled` list onto the new revision as it is, and moves each answered open question onto it too, whether the new plan asks that question again in the same words or does not ask it at all. A `recommended` answer is nobody's choice, so it goes, unless the previous board was approved and its approval settles it (see [Approving](#approving)). The recommendation of an unanswered question is decided again from the issue and its comments, so a comment can change it.

A question may be reworded only when a writer asked for it: a comment by someone who can push, written after the answer, that quotes or names the question (`q1` as a whole word, so `q10` is not `q1`). Then the settled entry goes and the planner asks the new question open. The plan step refuses any other reword, and its error names the next free id, so the planner can ask its question under a new one instead. It also refuses a plan that would drop an answer. These checks run in the plan step, whether or not the issue's title or body changed, so the planner's fix turns can correct the output. A comment that quotes the whole status comment reopens nothing.

The factory ignores these, with a note:

- a tick on an outdated comment;
- a quote of a question that has changed since;
- a comment that quotes the whole status comment;
- answers after approval.

Ticks by people who cannot push are undone.

`plan: approved` is refused while the boxes of the comment differ from the recorded answers, or a quote-reply is not recorded yet.

### Answering picks

The status comment's "Picks" section comes after the settled questions. Each open pick is one line, `Pick p1: t02 — 30 days (from the retention window): the direction names no number`, and someone who can push answers it by quote-replying that line and writing the value below the quote. One comment can answer several picks.

The factory records the answer on the board with who gave it, when, and the comment it came on, and plans again. A pick is never answered by a patch: a patch would never plan the writer's value into a brief.

A pick a writer answered leaves the open list. The answered picks show below it, newest first, as many as fit: the pick, the task, the value the planner picked, then the writer's answer, who gave it, when, and a link to the comment. One line after them says how many more are answered and links the board page, which shows every one (or `board.json` when there is no website). A pick answered after the board was planned also says that the factory is planning again; a pick answered before it was planned, such as an answer that an earlier board carried on, shows as answered without that line.

The factory ignores these, with a note:

- a quote of a pick that the board does not hold;
- a quote written before the pick was asked;
- a quote with no text below it, or with more than 2,000 characters.

The planner decides an open pick again on the next re-plan, which records it again or not. A pick's id never restarts: a new pick takes an id that no pick on the previous board used.

### Changing a task

To change one task without a label, someone who can push quote-replies its line `Task tNN:` in the status comment (under "How to change the plan"). They write what should change below the quote. One comment can cover several tasks. The factory records the feedback on the board with who gave it and the revision that it was about. It plans again with it, as it does for answers.

Each done item has a line of its own, `Task tNN done M:`, so a writer can quote-reply one item instead of the whole task. The factory records that feedback as being about that item alone. A re-plan may then change only that item: the task's other fields and its other done items stay as they were.

A comment that quotes the whole status comment gives no feedback or answer, with a note. The factory ignores these, with a note:

- feedback on a task that the board does not have;
- feedback on a done item that the task does not have, or whose quoted text is not that item's now (a re-plan can renumber an item);
- feedback whose quoted title is not the title of the task now;
- feedback written before the current board was planned (the task may have changed since);
- feedback after approval.

`plan: approved` is refused while a writer's feedback is not recorded yet.

#### A re-plan that only task feedback asks for

When nothing but task feedback changed since the board was planned, the factory keeps the board and plans only what the feedback changes. It does not plan the whole board again. This happens in an answer run, and only when all of these hold:

- The run is an answer run. A `plan: run` label and the tasks run always plan the whole board.
- The previous board waits for a re-plan, and it holds task feedback.
- No answer changed after the board was planned, except an option tick on a detail question. A design question's answer or an Other answer may change the task list, so the factory plans the whole board for it.
- The title and hash of the issue are the same as when the board was planned. The issue's `updated_at` does not count, because every comment and label moves it.
- The default branch's head is the commit the board was planned from.
- Every comment by someone who can push, written after the board was planned, is a quote-reply. A comment with text of its own before the quote, or one that quotes the whole status comment, plans the whole board. So does a comment edited after the board was planned, because it may say something else than the planner read. A comment whose edit time the factory cannot read counts as edited. A command to the captain is not an amendment, so it does not count.

The run takes the plan run's steps up to `read-skills`, and its own from there: `carry`, `validate-carry`, `merge-carry`, `count-carry-files` and `check-carry`, and after a refused turn `fix-carry`, `validate-fixed-carry`, `merge-fixed-carry`, `count-fixed-carry-files` and `check-fixed-carry`, then the same steps again for `fix-carry-2` and `fix-carry-3`: up to three fix turns. Then it publishes the board as a plan does (`publish-board`, `status`, `labels`, `comment`, `minimize-asks`). It asks no design question, so the questions round does not run.

The planner reads the direction, its comments and the previous board, with the tasks the recorded feedback names marked. It then returns only what the feedback changes:

- the tasks the feedback names, changed (`by: "feedback"`);
- the **follow-ons**: tasks one hop from a task the feedback names as a whole (`by: "follow-on"`, each with a short reason). One hop means that one depends on the other, or that their file areas or `changes` may overlap. The factory works this out from the previous board alone, so a wider area does not reach further;
- the tasks it adds, each with a new id and a reason;
- the tasks it drops, each with a reason. Only a task the feedback names as a whole may go. A done item is changed in its task, never dropped;
- a new summary, when the feedback changes it;
- or, when the feedback needs more than that, a declaration of a **broader change** alone, with one short reason, and no task changed.

The factory refuses every other change. A task that no feedback names and that is not a follow-on may not change at all, whatever reason the planner gives. It also refuses a follow-on that is not marked as one, a follow-on or an added task without its reason, an added task without a new id, a broader change beside changes, and an output that changes nothing. Each reason is at most 200 characters. The planner gets up to three fix turns with the errors, as it does for a plan. A failure on the third reports on the issue and publishes nothing.

The factory then merges the returned tasks into the previous board. Everything the feedback does not touch stays as it was: the other tasks with the `build` and `merge` they recorded, the questions, the answers, the settled questions and the out-of-scope list. The picks stay as they were, each with the time it was asked and the answer a writer gave it, since a carry never decides a pick again. A task that the re-plan drops leaves the `tasks` of a question that named it, and its picks go with it. The merged board waits for no re-plan and holds no feedback. It takes the new run's `plan_run`, `planned_at`, `base_sha` and direction pin, keeps `answers_read_through` and `questions_round`, and holds a record of the carry: the tasks the feedback named, the follow-ons with their reasons, the adds and the drops.

The merged board then passes every check a plan passes, as one board. One more check reads the previous board: a task the feedback does not name, and that is not a follow-on, may not have changed, only a task the feedback names as a whole may be gone, and the previous questions must be as they were.

Every tasks re-plan shows a **What changed** section in the status comment. It compares the new revision with the board it read, task by task and field by field: the summary, the tasks whose fields changed (with a follow-on's reason), the tasks added and dropped, and the questions that no longer name a dropped task, at most `MAX_CHANGED_ROWS` rows. The board keeps the whole list in `what_changed`. A link compares the two revisions on GitHub. A first plan, and a re-plan whose previous board is a questions revision, has no such section.

When the planner declares a broader change, the factory changes nothing. It comments on the issue with the planner's reason, in a code block, and two ways forward:

- quote-reply the `Task tNN:` line of each task the change needs beyond the feedback, and write what should change below the quote;
- or comment what should change and add `plan: run`, for a full re-plan of the board.

The status comment then shows the board as it stands, with a note that the re-plan was refused and a link to that comment. It no longer says that the factory is planning again.

### Approving

To approve, someone who can push adds the `plan: approved` label. It approves the ticked answers with the tasks. It approves the latest board revision committed before the label was added, checked live from the issue's events. The factory refuses, removes the label and says why in these cases:

- The tip of the branch is newer than the label.
- A plan run was in progress when the label was added.
- The person who added the label cannot push.
- A check fails: every commit on the branch is its own, the board still passes its checks against the policy of the default branch, and the title and body of the issue have not changed since the plan.

An approval also settles the recommendations still on. A question that no writer answered, still on the planner's recommendation, is the approver's decision: the next revision the factory publishes reads `approval.json`, turns that answer into an `accepted` one by the approver, at the approval time, and carries it on the `settled` list beside the writers' answers. A re-plan may not drop or reword it without a writer's comment after it, as for any other answer. The approval writes no new revision and records no new answer: `approval.json` holds who approved and when, and `board.json` stays as it was. A board approved before this rule settles the same way, because its `approval.json` is already on the branch.

Then it commits `approval.json` on top, removes `plan: ready`, and starts building (below). It posts no comment of its own. The status comment says who approved the board and when. It shows each open question with the answer it was approved with and who gave it, and each settled question with its answer, all without boxes. The earlier "Plan ready" comments are minimized as outdated, as each new one minimizes those before it.

Before approval, quote-reply a task (above) to change it. To change more than a task, comment what should change, then add `plan: run` again. The new revision needs a new approval. To drop the plan, close the issue.

An approved board records no new answer: answers after approval are ignored with a note. To answer a question or reopen a settled one, a writer stops the board with `plan: stop`, waits for nothing to run, adds `plan: run`, and answers the revision it publishes.

### The queue

The plan, approval, answer, tasks and amend runs of an issue share one queue, so they never overlap. While a run is active, the queue keeps one more. A newer label replaces the waiting run. Nothing is posted about the replaced run, so remove the label and add it again if it still applies.

## Building an approved board

The plan agent schedules the build. It acts each time something that the board waits for may have happened. These are an approval, a build or review that ended, a build pull request that closed, a person's pull request that closed merged with a `Builds #<number> t<NN>` line in its body, a pull request merged into the repository's default branch ([below](#a-merge-into-the-default-branch)), `plan: stop`, a close-out tick, and a writer's `/fix` comment on a build pull request. Each time, it reads the approved board again and checks it against the policy of the default branch. It decides what to start, and commits the new build status, `status.json`, to the board branch. A board that no longer passes the checks is put on hold, with a comment that says why. GitHub sends the relay nothing when a build pull request with merge conflicts is closed. So after you close one, add `plan: approved` again to advance the board.

- A task starts when every task it depends on is merged, at most three at once. The [build](build.md) agent builds it on `factory/build-<number>-<task id>`, and the review agent reviews it. Review findings and a writer's `/fix` comment on the pull request get up to two fix rounds. A merge conflict gets three rounds of its own, so a conflict that a sibling's merge caused never uses up the review's rounds. A round that fails in a way that a retry may change is followed by another while its own rounds are left.
  - A `/fix` is a request. The review agent hands it over. The scheduler grants it only while the status names that pull request for a factory-built task with rounds left. The factory checks the write access of the commenter live. The round gets the writer's text as data, like a review's findings.
  - The factory answers a `/fix` it will not grant on the pull request, in a fixed phrase.
  - A `/fix` it grants while every slot is taken waits in `status.json` for a free slot. The state cell of the task in the status comment says so, and links the comment.
  - A writer's round keeps its comment in `status.json` while it runs. So a trigger that the scheduler sends again still names it.
- A task whose every file pattern lies within `.github/` is a draft. This means the text of each pattern before its first wildcard starts with exactly `.github/`. An exception is when the policy's `triage_forbidden` may touch it. The [build](build.md#drafts) agent builds a draft in its sandbox, but never commits or pushes it, since a workflow on a pushed branch runs with the secrets of the repository. It posts the change as a diff on the issue. The state of the task becomes `drafted`. The state cell links the diff, and the status comment shows the done box of the task. Someone who can push applies the diff in a pull request of their own. When that pull request is merged and its body holds the line `Builds #<number> t<NN>` for the task, the scheduler closes the task out with no tick; otherwise a writer ticks the box once it is merged. A task that mixes `.github/` with other paths is a person's.
- A task that the factory may not build is a person's. Its area may touch `.github/`, `.vite-hooks/`, anything under `.agents/` but `.agents/skills/`, or the policy's `triage_forbidden`. The factory does build a task whose area lies within `.agents/skills/` (the text of each pattern before its first wildcard starts with exactly that). But a person always merges it: the review agent merges nothing under `.agents/`. Once the dependencies of a person's task are merged, the status comment shows a done box for it. When the person's own pull request is merged by someone who can push, and its body holds the line `Builds #<number> t<NN>` for the task, the scheduler closes the task out with no tick, and the status records the pull request and its head. Otherwise a writer ticks the box after they merge the pull request. The scheduler reads the pull request, its merge, its base and its merger live each time, so the line in the body of a pull request that is not merged into the default branch, or that someone without push access merged, closes nothing.
- The status comment shows the state and pull request of each task. Once the [builds](build.md#progress-on-the-issue) comment shows a task, the status comment links to it. When the Worker's `WEBSITE_URL` is set, the status comment links the board page on the website.
- The factory labels the issue `plan: building` while it builds. It comments when a task needs a person, a pull request is ready to merge, or the board stopped. A done board asks no one: the closing comment below says so. That comment is a GitHub `[!IMPORTANT]` alert headed "Needs a writer" (as the "Plan ready" ask is). It lists every ask that is still open, not only the new ones. So the previous one is minimized as outdated. It is also minimized once nothing is asked any more. This is best effort: a failure is logged as `asks-minimize-failed`.
- `plan: stop`, added by someone who can push, starts nothing new. Running attempts finish, and open pull requests stay open. Adding `plan: approved` again resumes. Failed tasks get one more attempt, and the board gets one more budget of twelve sandbox-hours if it was used up.
- `plan: run` on a board with work in flight is refused until the board is stopped and nothing still runs. A new revision keeps merged tasks whose work did not change. It builds nothing until it is approved.

### Changing an approved board

A writer changes one task of an approved board with a `/plan` command, the first line of a comment on the direction's issue. The board stays approved and keeps building; the writer adds no label (only an `add` or an `edit`'s planner turn shows `plan: planning`), and no `plan: run` is needed.

- `/plan add <text>` adds one task, with what it should do after the command: `/plan add Split the parser out of src/cli.ts`. The new task waits for a writer's confirm before it builds, and no other task changes.
- `/plan edit tNN <text>` changes one task, with the change after its id: `/plan edit t02 Use the shared helper`. The planner rewrites that task and the tasks that follow from it, one hop (a dependency either way, or an overlapping area), and each changed task waits for a confirm.
- `/plan drop tNN` removes the task with no planner and no sandbox: `/plan drop t03`. Every other task keeps its status, its runs and its pull request, and the next advance goes on building them.
- `/plan confirm tNN` lets a task an amend added or changed start building: `/plan confirm t04`. It confirms the brief the planner wrote for that task.

**The run.** The comment starts an `amend` run:

1. Its delivery carries the comment's id and the sha256 of the body it was delivered with. The run reads the comment again by id, and refuses it when its hash changed (the comment was edited after the factory received it) or it is gone. It checks the author's write access live. A bot, or someone who cannot push, gets no reply at all.
2. It reads the approved board, its status and the policy. A board no writer approved, one on hold, or one stopped (by a writer, or because its budget ran out) refuses the command. So does an issue whose title or body changed since the board was planned: an amend keeps the direction pin the board was approved for.
3. It checks the command against the board. A task that has started work is not the plan's to change: it is waited for, fixed on its pull request with `/fix`, or followed by a new issue. So an `edit` acts on a task that is `waiting`, `failed` or `needs-confirm`; a `drop` also takes a person's or a draft task, which no run holds; a `confirm` takes only a task that waits for a confirm. A `drop` of a task other tasks depend on is refused, and the note names them. A board holds at least one task and at most 12, so a `drop` of its last task and an `add` to a full board are refused.
4. A `drop` and a `confirm` need no planner. A `drop` merges the removal into the board in code, and a `confirm` changes no task: its commit writes the status and the board's `/plan` mark. An `add` and an `edit` take one planner turn in the sandbox, with `plan: planning` on the issue while it runs, and up to three fix turns; each turn's report is asked for again as a plan's is. The planner returns only the change, never a whole board: an `edit` returns the task it names and the tasks one hop from it, each with its reason, and an `add` returns the one new task. A follow-on that has started work is refused before anything is merged, and the note names it (q2). So is a new task id the board has ever used, and one an existing build branch or pull request of the issue already names. A change the planner finds needs more than that gets a note with its reason, and the board stands. A turn that fails every fix turn gets a note too, which names the last turn's errors: the run publishes and files nothing.
5. The board and its status are written in one commit on the board branch, and `approval.json` is unchanged, so the board stays approved. Every task the command did not change keeps its status entry as it was: its state, its attempts, its rounds, its pull request and its runs go on. A task the amend added or changed starts again, in the `needs-confirm` state. The stop, the sandbox time, the budget and the last resume carry over, and the board's state follows its tasks: `done` when every task is merged, else `stopped` if it was stopped, else `building`. The board keeps its summary, and its `amend` list gets the amend's record, oldest first, each comment once. The board's picks stay as they were too, each with the time it was asked and the answer a writer gave it, and a `/plan drop` takes the dropped task's picks with it.

**The confirm wait.** A task an amend added or changed starts nothing until a writer comments `/plan confirm tNN`. Its status cell says `needs-confirm` and names that command, and it shows no done box, so it never reads as a close-out tick. A confirm moves the task to the state a fresh task has (`waiting`, or `person-builds` for a task a person builds), and the advance that ends the run starts it when its dependencies are merged.

**The status comment** lists the newest three amends under "Amends", oldest first: the comment, its author, what it changed — the tasks it dropped, changed, changed as a follow-on and added, at most four ids a line, the rest counted — and the amend run, linked to the website's run page when the site is set. A line before them counts the earlier amends, which `board.json` keeps whole, with each change's reason.

The factory re-reads the comment by its id and checks its author's write access live. A bot or someone who cannot push gets no reply. A command it does not run gets one short note in fixed words, never the comment's own: the issue has no approved board, the board is stopped (by a writer or because its budget ran out) or on hold, the issue's title or body changed since the board was planned, the comment was edited after GitHub delivered it, or the command does not fit the task (it is building, in review, merged, other tasks depend on it, it is the board's only task, it does not wait for a confirm, or a person builds it).

No `/plan` comment is lost or handled twice. The queue keeps one waiting run, so a second `/plan` comment, or a label, can replace a comment's own run. The board records the highest comment id handled (`plans_read_through`), and the amend run, and the reconcile step that ends every other plan run, handle every `/plan` comment above it written after the approval, in id order, at most 20 a drain. A comment at or below the mark, or one the factory answered with a note, is never handled again. An `add` or an `edit` stops the drain at its planner turn; the run takes it and drains again, at most three turns.

A `/plan` command is no comment the planner reads as a direction: a later `plan: run` leaves it out, so it cannot amend the issue's words by accident.

### A merge into the default branch

A task built long after its board was planned must not redo work that already landed. So a pull request merged into the repository's default branch wakes every open approved board:

- `routeDefaultBranchMerged()` decides whether a delivery is such a merge: a `pull_request` or `pull_request_target` `closed` event that GitHub reports merged, whose base is the repository's default branch as the repository's own `default_branch` names it, whose head is in the same repository, and whose sender is not a bot. The relay forwards no fork's pull request and no merge queue's, so neither reaches it. The route never takes the place of a build pull request's own advance: both answer for one delivery.
- Most merges reach the factory with no delivery at all, since the relay forwards no merge the App made. So `src/index.ts` runs the fan-out after the webhook's primary route, on both of that route's paths, and the [review](review.md) workflow runs it in its `wake-boards` step after a merge it made itself. Both are best effort: a board the fan-out misses loses nothing, since its own next advance reads the board and the default branch again.
- The fan-out (`plan/merged.ts`) lists the open `factory/plan-<n>` branches. It leaves a board alone when its `status.json` says `done`, when it is not approved (`board.json` or `approval.json` is missing), when the merged pull request is its own (its `status.json` names it, its body's `Builds #<n> <task>` line names the board's issue, or its head is the board's build branch), and when a shortcut wrote the board (`source`: an `implement: run`, a bug's or a bump board, whose task's area is every path, so a merge elsewhere says nothing about it).
- For every other board it starts an `advance` whose reason is `default-branch-merged` and which names the merged pull request. It starts it only when the board's queue is idle (`enqueueIfIdle()`): a board that is busy keeps to its own next advance, so nothing starts beside a run. The fan-out logs the boards it started, found busy, left and could not wake.

The run recomputes everything, as any advance does. Its `default-branch-merged` reason only names the pull request that woke the board, so the mark below can say which merge made it. A mark made on another advance names none.

### What the advance reads of the default branch

Every advance compares the board's `base_sha` with the default branch's head, and reads the file list of each pull request the status names, plus a `person-pr` advance's own. The compare gives what merged since the plan; the board's own work is taken out of it, since a board never marks its own tasks (`mergedPaths()`).

That leaves the changed paths, sorted and without a repeat, or null when the compare cannot tell which files changed. It cannot tell for a compare GitHub refused (404 or 422), one it cut at its file cap, one whose status is neither `ahead` nor `identical`, and a pull request's file list cut at GitHub's limit, since a cut list may miss a path of the board's own, which then cannot be taken out.

**The stale mark.** A task that still waits gets `stale` in its `status.json`: the changed paths in its area (at most 20, sorted, or null when the compare cannot tell which changed), and the pull request whose merge woke the board, or null on another advance. The mark says the task may already be partly done, and the [build](build.md#the-build-turn) reads what changed before it builds. A mark keeps its pull request while it lasts, so a later recompute never flips it. A task that leaves `waiting` loses its mark, and so does one whose paths are gone. A shortcut's board is never marked, and the approved board itself is never touched: the mark lives in `status.json` only.

The status comment's state cell says it: `stale: #<n> merged files in its area`, or `stale: the default branch changed too much to tell which of its files` when the compare cannot tell. One notice names the tasks the advance marks now, with that pull request, or every waiting task when the compare cannot tell. It is one notice per advance, never one per task, and a repeat that changes no mark says nothing. It is an ask like the others, so it stays in the notices comment until the tasks start or their mark goes.

**A task the default branch already covers.** A run that ends `already-on-main` (see [build](build.md#already-on-the-default-branch)) needs no pull request. The scheduler closes the task as `merged` with no pull request, and records the commits that cover it in `covered_by`. Its `pr` and `head` stay null, and its dependencies start as after any merge. The state cell says `merged with no pull request`, the closing comment counts those tasks apart from the ones a pull request merged, and the builds comment links the run that found it.

**A claim that did not check out.** A run whose `already_done` claim failed the factory's check sends the task to a person, with the reason `its claim that the task is already done failed the factory's check`. The status records `already_done_claim`, and the status comment shows one close-out box for it, `already on the default branch`: one tick from someone who can push closes the task out as `merged`, with no pull request. A writer's `/fix` restarts the task on its pull request instead, and clears the claim.

When every task is merged, the factory comments, removes `plan: building`, and closes the issue as completed, with a comment listing each task and its pull request, or that it was closed out with no pull request. It runs only on the move into done, so an issue a person reopens stays open, and a re-plan that carries every task merged closes nothing. Every task's pull request says `Part of #<number>`, so the issue's timeline lists it, and the board's last one ends with `Closes #<number>`, so its merge closes the issue; the step is the fallback for a last task with no pull request, or a merge that did not close it. An advance on a closed issue goes on only when GitHub names that last pull request's merge as the close (`readClosingPull()`, GraphQL's `ClosedEvent.closer`): it records the merge, removes `plan: building`, posts the closing comment naming that pull request, and leaves the issue closed. An issue closed any other way is skipped, even when its board fails the checks. A failed read of the close is retried, never read as a person's.

## implement: run

Some issues are scoped and need no plan, such as a small feature request. For these, someone who can push adds the `implement: run` label instead. The factory checks the labeler live, as for `plan: run`. It replaces the label with `plan: approved`, which stays and keeps triage off the issue.

It refuses, with a comment, in these cases:

- The issue already has a board branch (use the `plan:` labels for it).
- The issue changed after the label was added. This means its `updated_at` is later than the second of the label, or its title or body was edited in that second or later. Review the issue and add the label again.
- The policy is invalid.

If a board branch appears before the factory writes its own, it refuses. If it refuses then, or if writing the board fails, it takes `plan: approved` off again. It does not do this when the issue had the label before, or when a person added it since.

Otherwise it uses no sandbox and no planner. It commits a one-task board to `factory/plan-<number>`:

- The task is `t01`, titled with the title of the issue.
- Its brief is the body of the issue, whole. If the board would then not fit 64 KiB of JSON, the brief is cut to the longest part that fits, with a link to the rest.
- Its area is every path.

It records the label as the approval of the board in `approval.json`, with the labeler and the event of the label. It posts the status comment, and builds the task as above. Review, fix rounds, `plan: stop` and the status all work the same.

The area names every path. But the build discards a change to `.github/`, `.agents/`, `.vite-hooks/`, the policy's `triage_forbidden`, or a file that runs in CI or at deploy time (a `package.json`, pnpm file, `.npmrc` or build config). It also discards every symbolic link. A person merges the pull request, unless the policy lists every changed path under `auto_merge["planned-task"]`, as for any planned task. Triage leaves every issue with an `implement:` label alone.

## Bugs

A bug does not wait for a label. When [triage](triage.md) confirms and reproduces a bug, it hands it over. It enqueues a `bug` trigger on this agent. This is the factory's own hand-over, not a webhook's. The trigger has the id of the triage run as its delivery, and the capped investigation of the run:

- the summary;
- what it ran and what it saw;
- the root cause;
- the files it names;
- whether the hand-off approves the board (triage sets that only on the [fast path](triage.md#the-bug-fast-path), under its rules).

The run needs no sandbox and no planner turn. It loads the issue live. It refuses, with a comment and no board, an issue that already has a board branch (use the `plan:` labels for it), or whose policy on the default branch is invalid. Otherwise it commits a one-task board to `factory/plan-<number>`:

- The task is `t01`, titled with the title of the issue.
- Its brief is the investigation, whole. If the board would then not fit 64 KiB of JSON, the brief is cut to the longest part that fits, with a link to the issue.
- Its area is every path.

Where the repository opts into the [bug fast path](triage.md#the-bug-fast-path) (`triage.fast_path: true`), the hand-off approves the board it writes. Every other bug board is published with `plan: ready` and waits for a writer's `plan: approved`: its brief is the investigation, and text from people who cannot push can steer it, so a writer reads the board and approves it. Triage approves only an unassigned bug it reproduced and diagnosed confidently, whose author cannot push, whose named files all lie in `triage.fast_path_paths`, and only while no open pull request closes the issue and the unfinished fast-path boards stay under `triage.fast_path_max_open`; never the factory's own issue or one carrying a `factory:` label. Without `triage.fast_path_paths` every path counts, and without `triage.fast_path_max_open` there is no cap. The build checks the paths and the issue once more before it opens the pull request ([build](build.md#bugs)).

A hand-off that approves its board works like this. It adds `plan: approved`. It records the approval in `approval.json` as the hand-off's own, never a person's, with the event of the label that it added. It posts the status comment, and builds the task as above. The run does not check why a hand-off approved its board: only a sender with a rule as narrow as triage's may set it. Either way, the issue ends with a `plan:` label, so triage stays off it.

The area names every path, as the area of an `implement: run` board does. But the [build](build.md#bugs) discards a change to `.github/`, `.agents/`, `.vite-hooks/`, the policy's `triage_forbidden`, or a file that runs in CI or at deploy time. It also discards every symbolic link. A person merges the pull request, unless the policy lists every changed path under `auto_merge["planned-task"]`, as for any planned task.

## The weekly dependency upgrade

The Monday cron (`0 2 * * 1`) and `POST /run` start the weekly dependency upgrade (#208) in each repository the factory serves with `agents["bump-deps"]` on. The Worker entry only creates the list run of the `weekly` Workflow (`WeeklyWorkflow`, `src/filing/weekly-workflow.ts`). It holds no credential and calls GitHub never. The list run's `list-repositories` step lists the App's installation on the factory's owner and reads each repository's config (`listServedRepositories()`), and its `start:<repo>` steps start one `weekly` run per repository it keeps. Each id names the delivery (`weekly--list-<date>` for the cron's list run, `weekly--list-manual-<ms>` for `POST /run`'s) and a repository's run also names the repository (`weekly-<owner>-<repo>-<date>`), so a re-delivered cron joins the runs it started. A repository's run's steps:

1. `read-config` reads `.agents/environment.json` at the default branch's head again. A repository whose `agents["bump-deps"]` is now `false`, or whose file is now missing or invalid, ends the run there (`bump-deps-off`).
2. `file-issue` files the week's issue, or finds it. It looks first in the filing record, by the week's key, and then among the App's open `factory: self-filed` issues, by the key's marker. Only when neither finds it does it create the label and the issue (`fileWeeklyUpgrade()`). So a retried step adds nothing. The issue is not a problem report, so it never goes through the filing decision.
3. `start-plan` enqueues a `bump` trigger on the issue's plan agent, with the week and the delivery id. The plan run's id is `bump-<issue>-<delivery id>`, so a retried step finds the run it started.

The `bump` trigger is the factory's own hand-off, like a bug's: its event is its authority. Its run needs no sandbox and no planner turn. It loads the issue live, and refuses an issue that is not open or holds another board. Otherwise it writes the one-task board `bumpBoard()` makes on the default branch's head, checks it, and publishes it. It always approves that board as the hand-off's own (`BUMP_HAND_OFF` in `approval.json`, with the event of the `plan: approved` it added), posts the status comment, and its reconcile starts the build. When the week's board is already there, the run joins it: it approves a board left without approval, and leaves an approved one as it is. A writer's `plan: stop` pauses the board, and `plan: approved` resumes it, as on any board. The build of the week's task, the checks it keeps and the merge it waits for are on [bump-deps](bump-deps.md).

## Using it on a repository

1. Commit a skill at `.agents/skills/plan/SKILL.md`. [This repository's skill](../../.agents/skills/plan/SKILL.md) is an example.
2. Make sure the factory serves the repository: the factory's owner owns it, it is public, the App is installed on it, and its default branch has a valid [`.agents/environment.json`](environments.md) that leaves `agents.plan` on. Without the file, or with an invalid one, every agent is off there.
3. Add the [Factory relay workflow](../../.github/workflows/relay.yml), as for triage. Optionally, add an issue form like [this repository's](../../.github/ISSUE_TEMPLATE/direction.yml) for writing directions.
4. To build approved boards, set up the [build](build.md) agent too.
5. Create the `plan: run`, `plan: stop` and `implement: run` labels once (triage creates `implement: run` too). The relay forwards `issue_comment.edited` too, for ticks in the status comment. The first plan run creates `plan: ready`, `plan: approved`, `plan: planning` and `plan: building`. An issue form must not apply a `plan:` or `implement:` label: GitHub applies the labels of a form for any author, so anyone could opt an issue out of triage.
6. Optionally, set `triage.fast_path: true` in `.agents/environment.json` to build a confirmed, unassigned bug with no writer's approval, `triage.fast_path_paths` and `triage.fast_path_max_open` to keep the fast path to an area and to a number of unfinished boards, and `agents` to turn an agent off ([environments](environments.md)).
