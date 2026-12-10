import { useState } from "react";
import { TRIGGERS, type TriggerKind } from "./data";

const KINDS: TriggerKind[] = ["label", "command", "tick", "event", "schedule"];
const AGENT_IDS = ["triage", "review", "bump-deps", "plan", "build", "rebase"];

export function Triggers() {
  const [kinds, setKinds] = useState<Set<TriggerKind>>(new Set(KINDS));
  const [agent, setAgent] = useState("all");
  const [q, setQ] = useState("");

  const toggle = (k: TriggerKind) => {
    const next = new Set(kinds);
    if (next.has(k)) next.delete(k);
    else next.add(k);
    setKinds(next.size ? next : new Set(KINDS));
  };

  const needle = q.trim().toLowerCase();
  const rows = TRIGGERS.filter(
    (t) =>
      kinds.has(t.kind) &&
      (agent === "all" || t.agents.includes(agent)) &&
      (!needle || (t.what + " " + t.effect + " " + t.who).toLowerCase().includes(needle)),
  );

  return (
    <div className="triggers">
      <div className="filters">
        <div className="chips" role="group" aria-label="Kind">
          {KINDS.map((k) => (
            <button key={k} className={"chip kind-" + k + (kinds.has(k) ? " on" : "")} aria-pressed={kinds.has(k)} onClick={() => toggle(k)}>
              {k}
            </button>
          ))}
        </div>
        <label className="field">
          <span>Agent</span>
          <select id="trigger-agent" value={agent} onChange={(e) => setAgent(e.target.value)}>
            <option value="all">All agents</option>
            {AGENT_IDS.map((a) => (
              <option key={a} value={a}>
                {a}
              </option>
            ))}
          </select>
        </label>
        <label className="field grow">
          <span>Search</span>
          <input id="trigger-search" type="search" placeholder="merge, approve, fork…" value={q} onChange={(e) => setQ(e.target.value)} />
        </label>
      </div>
      <div className="scroll">
        <table className="cards">
          <thead>
            <tr>
              <th>Trigger</th>
              <th>Kind</th>
              <th>On</th>
              <th>Who</th>
              <th>Agent</th>
              <th>What happens</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((t) => (
              <tr key={t.what}>
                <td className="c-trig" data-l="Trigger">
                  <code>{t.what}</code>
                </td>
                <td className="c-kind" data-l="Kind">
                  <span className={"pill kind-" + t.kind}>{t.kind}</span>
                </td>
                <td className="c-on" data-l="On">{t.on}</td>
                <td className="c-who" data-l="Who">{t.who}</td>
                <td className="c-agent" data-l="Agent">{t.agents.join(" → ")}</td>
                <td className="c-eff" data-l="What happens">{t.effect}</td>
              </tr>
            ))}
            {rows.length === 0 && (
              <tr>
                <td colSpan={6} className="empty">
                  Nothing matches. Clear the search or pick another agent.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <p className="note">
        "Writer" means someone who can push to the repository, checked live through the API when the trigger arrives and again by the run. A failed check
        never counts as yes, and an outsider's command never displaces a writer's queued run.
      </p>
    </div>
  );
}
