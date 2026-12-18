import { Link, createFileRoute } from "@tanstack/react-router";
import { useAutoRefresh } from "../../../../components/auto-refresh.ts";
import { formatDateTime, formatDuration } from "../../../../format.ts";
import { boardState, measureFacts } from "../../../../plan-board.ts";
import type { BoardView, MeasuresView, QuestionView, TaskView } from "../../../../plan-board.ts";
import { getBoard } from "../../../../server/plans.ts";

export const Route = createFileRoute("/plans/$owner/$name/$issue")({
  loader: ({ params }) =>
    getBoard({ data: { owner: params.owner, name: params.name, issue: params.issue } }),
  head: ({ params }) => ({
    meta: [{ title: `Plan ${params.owner}/${params.name}#${params.issue} · oxc-factory` }],
  }),
  component: BoardPage,
});

const TONE: Record<string, "ok" | "bad" | "busy" | "idle"> = {
  merged: "ok",
  ready: "ok",
  done: "ok",
  building: "busy",
  fixing: "busy",
  "in-review": "busy",
  failed: "bad",
  "needs-person": "bad",
  stopped: "bad",
  // A questions revision waits for the writers' answers; it is never approved.
  questions: "idle",
};

function StateBadge({ state }: { state: string }) {
  return <span className={`badge badge-${TONE[state] ?? "idle"}`}>{state}</span>;
}

function github(view: BoardView, path: string): string {
  return `https://github.com/${view.repo}/${path}`;
}

function short(sha: string): string {
  return sha.slice(0, 7);
}

function BoardPage() {
  const view = Route.useLoaderData();
  useAutoRefresh(view.build?.state === "building", 30_000);
  return (
    <div className="page">
      <nav className="breadcrumbs">
        <Link to="/">Agents</Link> /{" "}
        <Link to="/agents/$agent" params={{ agent: "plan" }}>
          plan
        </Link>{" "}
        / <span>#{view.issue}</span>
      </nav>

      <div className="page-head">
        <div>
          <h1>{view.title}</h1>
          <p className="muted">{view.summary}</p>
        </div>
        <StateBadge state={boardState(view)} />
      </div>

      <dl className="facts">
        <div>
          <dt>Issue</dt>
          <dd>
            <a href={github(view, `issues/${view.issue}`)}>
              {view.repo}#{view.issue}
            </a>
          </dd>
        </div>
        <div>
          <dt>Board</dt>
          <dd>
            <a href={github(view, `commit/${view.tip}`)} className="mono">
              {view.branch}@{short(view.tip)}
            </a>
          </dd>
        </div>
        <div>
          <dt>Planned</dt>
          <dd>
            {formatDateTime(view.plannedAt)} by{" "}
            <Link
              to="/agents/$agent/runs/$runId"
              params={{ agent: "plan", runId: view.planRun }}
              className="mono"
            >
              {view.planRun}
            </Link>{" "}
            from <span className="mono">{short(view.baseSha)}</span>
          </dd>
        </div>
        {view.phase === "questions" ? (
          <div>
            <dt>Questions round</dt>
            <dd>{view.questionsRound}</dd>
          </div>
        ) : null}
        <div>
          <dt>Approved</dt>
          <dd>
            {view.approval ? (
              <>
                <span className="mono">{short(view.approval.approvedSha)}</span> by{" "}
                {view.approval.by}, {formatDateTime(view.approval.at)}
              </>
            ) : view.phase === "questions" ? (
              "never: a questions revision is answered, not approved"
            ) : (
              "not yet"
            )}
          </dd>
        </div>
        {view.build ? (
          <div>
            <dt>Sandbox time</dt>
            <dd>
              {formatDuration(view.build.sandboxMs)} of {formatDuration(view.build.budgetMs)}
              {view.build.stopped ? ` · stopped (${view.build.stopped})` : ""}
            </dd>
          </div>
        ) : null}
        {view.build?.measures ? <Measures measures={view.build.measures} /> : null}
      </dl>

      {view.replan ? (
        <p className="muted">
          Answers were recorded after this board was planned; it waits for the re-plan and cannot be
          approved.
        </p>
      ) : null}
      {view.phase === "questions" ? (
        <p className="muted">
          This board asks its design questions before it plans any tasks: it waits for the writers'
          answers, and the factory plans the tasks once they are answered. It is never approved.
        </p>
      ) : null}
      {view.build && view.approval && view.build.boardSha !== view.approval.approvedSha ? (
        <p className="muted">
          The build status tracks <span className="mono">{short(view.build.boardSha)}</span>, not
          the approved revision.
        </p>
      ) : null}
      {view.warnings.map((warning) => (
        <pre key={warning} className="error-box small">
          {warning}
        </pre>
      ))}

      {view.phase === "questions" ? <Outline outline={view.outline} /> : null}

      {view.tasks.length > 0 ? (
        <>
          <h2>Tasks</h2>
          <TasksTable view={view} />
          {view.tasks.map((task) => (
            <TaskDetails key={task.id} task={task} />
          ))}
        </>
      ) : null}

      {view.questions.length > 0 ? (
        <>
          <h2>Questions</h2>
          {view.questions.map((question) => (
            <Question key={question.id} question={question} />
          ))}
        </>
      ) : null}

      {view.settled.length > 0 ? <SettledQuestions view={view} /> : null}

      {view.outOfScope.length > 0 ? (
        <>
          <h2>Out of scope</h2>
          <ul>
            {view.outOfScope.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </>
      ) : null}
    </div>
  );
}

/**
 * The board's measures, in the facts panel: what the factory counted, never a decision. A status
 * written before the board kept them shows none, and no warning.
 */
export function Measures({ measures }: { measures: MeasuresView }) {
  return (
    <>
      {measureFacts(measures).map((fact) => (
        <div key={fact.label}>
          <dt>{fact.label}</dt>
          <dd>{fact.value}</dd>
        </div>
      ))}
    </>
  );
}

/**
 * The questions a direction settled, under the open ones: each question as it was asked, with the
 * answer it got, who gave it and when, and the comment that gave it when one did. A settled
 * question is never asked again, so the page shows it here rather than among the open questions.
 */
export function SettledQuestions({ view }: { view: BoardView }) {
  return (
    <>
      <h2>Settled</h2>
      <p className="muted">
        Questions an earlier round settled: the direction follows these answers, and they are not
        asked again.
      </p>
      {view.settled.map((entry) => (
        <Question
          key={entry.question.id}
          question={entry.question}
          comment={
            entry.comment === null
              ? null
              : `${github(view, `issues/${view.issue}`)}#issuecomment-${entry.comment}`
          }
        />
      ))}
    </>
  );
}

function Outline({ outline }: { outline: string[] }) {
  return (
    <>
      <h2>Outline</h2>
      <ul>
        {outline.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
    </>
  );
}

function TasksTable({ view }: { view: BoardView }) {
  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th>Task</th>
            <th>State</th>
            <th>Depends on</th>
            <th>Built by</th>
            <th>Pull request</th>
            <th>Runs</th>
          </tr>
        </thead>
        <tbody>
          {view.tasks.map((task) => (
            <tr key={task.id}>
              <td>
                <a href={`#${task.id}`} className="mono">
                  {task.id}
                </a>{" "}
                {task.title} <span className="muted">({task.size})</span>
              </td>
              <td>
                {task.status ? <StateBadge state={task.status.state} /> : "—"}
                {task.status?.reason ? <div className="muted">{task.status.reason}</div> : null}
              </td>
              <td className="mono">{task.dependsOn.join(", ") || "—"}</td>
              <td>{task.build}</td>
              <td>
                {task.status?.pr ? (
                  <a href={github(view, `pull/${task.status.pr}`)}>#{task.status.pr}</a>
                ) : (
                  "—"
                )}
              </td>
              <td className="mono">
                {task.status && task.status.runs.length > 0
                  ? task.status.runs.map((run, i) => (
                      <span key={run}>
                        {i > 0 ? ", " : null}
                        <Link
                          to="/agents/$agent/runs/$runId"
                          params={{ agent: "build", runId: run }}
                        >
                          {run.slice(run.lastIndexOf("-a") + 1)}
                        </Link>
                      </span>
                    ))
                  : "—"}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function TaskDetails({ task }: { task: TaskView }) {
  return (
    <section id={task.id} className="card">
      <h3>
        <span className="mono">{task.id}</span> {task.title}
      </h3>
      {/* The brief is shown only here, not in the status comment (#89); keep its lines. */}
      <p className="brief">{task.brief}</p>
      <h4>Files</h4>
      <ul>
        {task.files.map((file) => (
          <li key={file} className="mono">
            {file}
          </li>
        ))}
      </ul>
      {/* The paths its build creates or edits, when the planner named them. */}
      {task.changes.length > 0 ? (
        <>
          <h4>Changes</h4>
          <ul>
            {task.changes.map((file) => (
              <li key={file} className="mono">
                {file}
              </li>
            ))}
          </ul>
        </>
      ) : null}
      <h4>Done when</h4>
      <ul>
        {task.done.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
      <p className="muted">
        Built by {task.build}, merged by {task.merge}.
      </p>
    </section>
  );
}

function Question({
  question,
  comment = null,
}: {
  question: QuestionView;
  /** The comment that gave the answer, linked where there is one; a box tick gave none. */
  comment?: string | null;
}) {
  const { answer } = question;
  const chosen =
    answer?.kind === "other" ? null : (answer?.option ?? (answer ? question.recommended : null));
  return (
    <section className="card">
      <h3>
        <span className="mono">{question.id}</span> {question.text}
      </h3>
      {question.kind === "design" ? (
        <p className="muted">
          A design question: a different option would give a different task list.
        </p>
      ) : question.kind === "detail" ? (
        <p className="muted">
          A detail question
          {question.tasks.length > 0 ? (
            <>
              : its answer changes{" "}
              {question.tasks.map((task, index) => (
                <span key={task}>
                  {index > 0 ? ", " : null}
                  <a href={`#${task}`} className="mono">
                    {task}
                  </a>
                </span>
              ))}
            </>
          ) : null}
          .
        </p>
      ) : null}
      <ul>
        {question.options.map((option) => (
          <li key={option.letter}>
            <span className="mono">{option.letter}</span> {option.text}
            {option.letter === question.recommended ? (
              <span className="muted"> (recommended)</span>
            ) : null}
            {option.letter === chosen ? <strong> ← answer</strong> : null}
          </li>
        ))}
      </ul>
      {answer?.kind === "other" ? (
        <p>
          <strong>Answer:</strong> {answer.text}
        </p>
      ) : null}
      {answer?.kind === "accepted" ? (
        <p>
          <strong>Answer:</strong> the recommendation was taken, by ticking the plan box.
        </p>
      ) : null}
      {answer && (answer.by !== null || comment !== null) ? (
        <p className="muted">
          {answer.by ? (
            <>
              {answer.kind === "accepted" ? "Accepted by" : "Answered by"} {answer.by},{" "}
              {formatDateTime(answer.at)}
              {answer.kind === "accepted" ? ", who ticked the plan box" : ""}
            </>
          ) : null}
          {comment ? (
            <>
              {answer.by ? " in " : "Answered in "}
              <a href={comment}>this comment</a>
            </>
          ) : null}
        </p>
      ) : null}
    </section>
  );
}
