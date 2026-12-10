import { useState } from "react";
import { AGENTS, type StepKind } from "./data";

const KIND_LABEL: Record<StepKind, string> = {
  agent: "Model turn in the sandbox",
  write: "GitHub write by the Workflow",
  check: "Read, check or sandbox step",
};

export function Agents() {
  const [id, setId] = useState("triage");
  const agent = AGENTS.find((x) => x.id === id) ?? AGENTS[0];

  return (
    <div className="agents">
      <div className="tabs" role="tablist" aria-label="Agents">
        {AGENTS.map((x) => (
          <button key={x.id} role="tab" aria-selected={x.id === id} className={"tab" + (x.id === id ? " on" : "")} onClick={() => setId(x.id)}>
            {x.name}
          </button>
        ))}
      </div>
      <div className="agent-grid">
        <div className="agent-facts">
          <h3>{agent.name}</h3>
          <p className="lede">{agent.does}</p>
          <dl>
            <dt>Started by</dt>
            <dd>{agent.startedBy}</dd>
            <dt>Lives in</dt>
            <dd>{agent.durableObject}</dd>
            <dt>Runs</dt>
            <dd>{agent.concurrency}</dd>
            <dt>Who merges</dt>
            <dd>{agent.merges}</dd>
          </dl>
          <div className="legend">
            {(Object.keys(KIND_LABEL) as StepKind[]).map((k) => (
              <span key={k} className="legend-item">
                <i className={"dot " + k} />
                {KIND_LABEL[k]}
              </span>
            ))}
          </div>
        </div>
        <div className="phases">
          {agent.phases.map((ph) => (
            <section key={ph.title} className="phase">
              <h4>{ph.title}</h4>
              <ol className="rail">
                {ph.steps.map((s) => (
                  <li key={s.name} className={"station " + s.kind}>
                    <code>{s.name}</code>
                    <span>{s.note}</span>
                  </li>
                ))}
              </ol>
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}
