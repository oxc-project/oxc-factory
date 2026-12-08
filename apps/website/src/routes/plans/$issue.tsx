import { Link, createFileRoute } from "@tanstack/react-router";
import { useAutoRefresh } from "../../components/auto-refresh.ts";
import { formatDateTime, formatDuration } from "../../format.ts";
import type { BoardView, QuestionView, TaskView } from "../../plan-board.ts";
import { getBoard } from "../../server/plans.ts";

export const Route = createFileRoute("/plans/$issue")({
  loader: ({ params }) => getBoard({ data: { issue: params.issue } }),
  head: ({ params }) => ({ meta: [{ title: `Plan #${params.issue} · oxc-factory` }] }),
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
        <StateBadge
          state={
            view.build?.state ?? (view.approval ? "approved" : view.replan ? "re-plan" : "planned")
          }
        />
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
        <div>
          <dt>Approved</dt>
          <dd>
            {view.approval ? (
              <>
                <span className="mono">{short(view.approval.approvedSha)}</span> by{" "}
                {view.approval.by}, {formatDateTime(view.approval.at)}
              </>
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
      </dl>

      {view.replan ? (
        <p className="muted">
          Answers were recorded after this board was planned; it waits for the re-plan and cannot be
          approved.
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

      <h2>Tasks</h2>
      <TasksTable view={view} />

      {view.tasks.map((task) => (
        <TaskDetails key={task.id} task={task} />
      ))}

      {view.questions.length > 0 ? (
        <>
          <h2>Questions</h2>
          {view.questions.map((question) => (
            <Question key={question.id} question={question} />
          ))}
        </>
      ) : null}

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

function TaskDetails({ task }: { task: TaskView }) {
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

function Question({ question }: { question: QuestionView }) {
  const { answer } = question;
  const chosen =
    answer?.kind === "other" ? null : (answer?.option ?? (answer ? question.recommended : null));
  return (
    <section className="card">
      <h3>
        <span className="mono">{question.id}</span> {question.text}
      </h3>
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
      {answer?.by ? (
        <p className="muted">
          Answered by {answer.by}, {formatDateTime(answer.at)}
        </p>
      ) : null}
    </section>
  );
}
