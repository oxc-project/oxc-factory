import { Link, createFileRoute } from "@tanstack/react-router";
import { AGENTS } from "../agents.ts";
import { RunsTable } from "../components/runs-table.tsx";
import { listRuns } from "../server/runs.ts";

export const Route = createFileRoute("/")({
  loader: async () => {
    const runs = await Promise.all(
      AGENTS.map((agent) => listRuns({ data: { agent: agent.id } }).then((r) => r.slice(0, 5))),
    );
    return AGENTS.map((agent, i) => ({ agent, runs: runs[i] ?? [] }));
  },
  component: Home,
});

function Home() {
  const agents = Route.useLoaderData();
  return (
    <div className="page">
      <h1>Agents</h1>
      <div className="stack">
        {agents.map(({ agent, runs }) => (
          <section key={agent.id} className="card">
            <div className="card-head">
              <div>
                <h2>
                  <Link to="/agents/$agent" params={{ agent: agent.id }}>
                    {agent.name}
                  </Link>
                </h2>
                <p className="muted">{agent.description}</p>
              </div>
              {agent.schedule ? <span className="pill">{agent.schedule}</span> : null}
            </div>
            <h3>Recent runs</h3>
            <RunsTable agent={agent.id} runs={runs} />
            <Link to="/agents/$agent" params={{ agent: agent.id }} className="more">
              All runs →
            </Link>
          </section>
        ))}
      </div>
    </div>
  );
}
