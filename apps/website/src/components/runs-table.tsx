import { Link } from "@tanstack/react-router";
import { between, formatDateTime, formatDuration } from "../format.ts";
import type { RunSummary } from "../run-view.ts";
import { StatusBadge } from "./status.tsx";

export function RunsTable({ agent, runs }: { agent: string; runs: RunSummary[] }) {
  if (runs.length === 0) return <p className="muted">No runs yet.</p>;
  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th>Status</th>
            <th>Run</th>
            <th>Trigger</th>
            <th>Started</th>
            <th className="num">Duration</th>
          </tr>
        </thead>
        <tbody>
          {runs.map((run) => (
            <tr key={run.id}>
              <td>
                <StatusBadge status={run.status} />
              </td>
              <td className="mono">
                <Link to="/agents/$agent/runs/$runId" params={{ agent, runId: run.id }}>
                  {run.id}
                </Link>
              </td>
              <td className="muted">{run.trigger ?? "—"}</td>
              <td className="muted">{formatDateTime(run.startedOn ?? run.createdOn)}</td>
              <td className="num muted">
                {formatDuration(between(run.startedOn ?? run.createdOn, run.endedOn))}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
