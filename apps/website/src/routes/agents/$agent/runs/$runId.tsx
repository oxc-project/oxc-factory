import { Link, createFileRoute, notFound } from "@tanstack/react-router";
import { findAgent } from "../../../../agents.ts";
import { useAutoRefresh } from "../../../../components/auto-refresh.ts";
import { LogView } from "../../../../components/log-view.tsx";
import { StatusBadge, StepBadge, isActive } from "../../../../components/status.tsx";
import { between, formatDateTime, formatDuration } from "../../../../format.ts";
import { getRun } from "../../../../server/runs.ts";

export const Route = createFileRoute("/agents/$agent/runs/$runId")({
  loader: async ({ params }) => {
    const agent = findAgent(params.agent);
    if (!agent) throw notFound();
    const { run, logs, truncated } = await getRun({
      data: { agent: agent.id, runId: params.runId },
    });
    return { agent, runId: params.runId, run, logs, truncated };
  },
  head: ({ params }) => ({ meta: [{ title: `${params.runId} · oxc-factory` }] }),
  component: RunPage,
});

function RunPage() {
  const { agent, runId, run, logs, truncated } = Route.useLoaderData();
  const active = isActive(run.status);
  useAutoRefresh(active, 5000);

  return (
    <div className="page">
      <nav className="breadcrumbs">
        <Link to="/">Agents</Link> /{" "}
        <Link to="/agents/$agent" params={{ agent: agent.id }}>
          {agent.name}
        </Link>{" "}
        / <span className="mono">{runId}</span>
      </nav>

      <div className="page-head">
        <h1 className="mono run-title">{runId}</h1>
        <StatusBadge status={run.status} />
      </div>
      <dl className="facts">
        <div>
          <dt>Started</dt>
          <dd>{formatDateTime(run.start ?? run.queued)}</dd>
        </div>
        <div>
          <dt>Duration</dt>
          <dd>{formatDuration(between(run.start, run.end))}</dd>
        </div>
        <div>
          <dt>Trigger</dt>
          <dd>{run.trigger ?? "—"}</dd>
        </div>
        {active ? (
          <div>
            <dt>Live</dt>
            <dd>refreshing every 5s</dd>
          </div>
        ) : null}
      </dl>

      {run.error ? <pre className="error-box">{run.error}</pre> : null}
      {run.outputJson ? (
        <div className="result">
          <span className="muted">Result</span> <code>{run.outputJson}</code>
        </div>
      ) : null}

      <h2>Steps</h2>
      {run.steps.length === 0 ? (
        <p className="muted">No steps yet.</p>
      ) : (
        <ol className="steps">
          {run.steps.map((step) => (
            <li key={`${step.name}-${step.start ?? ""}`} className="step">
              <div className="step-row">
                <StepBadge success={step.success} />
                <span className="mono">{step.name}</span>
                {step.attemptCount > 1 ? (
                  <span className="muted">{step.attemptCount} attempts</span>
                ) : null}
                <span className="step-duration muted">
                  {formatDuration(between(step.start, step.end))}
                </span>
              </div>
              {step.errors.map((message, i) => (
                <pre key={`${step.name}-error-${i}`} className="error-box small">
                  {message}
                </pre>
              ))}
            </li>
          ))}
        </ol>
      )}

      <h2>Logs</h2>
      {truncated ? (
        <p className="muted">Showing the first 10,000 events in this run's time window.</p>
      ) : null}
      <LogView logs={logs} />
    </div>
  );
}
