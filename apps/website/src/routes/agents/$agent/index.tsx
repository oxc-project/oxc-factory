import { Link, createFileRoute, notFound } from "@tanstack/react-router";
import { findAgent } from "../../../agents.ts";
import { useAutoRefresh } from "../../../components/auto-refresh.ts";
import { RunsTable } from "../../../components/runs-table.tsx";
import { isActive } from "../../../components/status.tsx";
import { listRuns } from "../../../server/runs.ts";

export const Route = createFileRoute("/agents/$agent/")({
  loader: async ({ params }) => {
    const agent = findAgent(params.agent);
    if (!agent) throw notFound();
    const runs = await listRuns({ data: { agent: agent.id } });
    return { agent, runs };
  },
  head: ({ loaderData }) => ({
    meta: [{ title: `${loaderData?.agent.name ?? "Agent"} · oxc-factory` }],
  }),
  component: AgentPage,
});

function AgentPage() {
  const { agent, runs } = Route.useLoaderData();
  useAutoRefresh(
    runs.some((run) => isActive(run.status)),
    10_000,
  );
  return (
    <div className="page">
      <nav className="breadcrumbs">
        <Link to="/">Agents</Link> / <span>{agent.name}</span>
      </nav>
      <div className="page-head">
        <div>
          <h1>{agent.name}</h1>
          <p className="muted">{agent.description}</p>
        </div>
        {agent.schedule ? <span className="pill">{agent.schedule}</span> : null}
      </div>
      <h2>Runs</h2>
      <RunsTable agent={agent.id} runs={runs} />
    </div>
  );
}
