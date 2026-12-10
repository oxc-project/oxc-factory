import { useEffect, useState } from "react";
import { Agents } from "./Agents";
import { MergeChecker } from "./Safety";
import type { EdgeId, NodeId } from "./sim/engine";
import { FactoryMap } from "./sim/Map";
import { BugStory } from "./story/BugStory";
import { PlanStory } from "./story/PlanStory";
import { Quiz } from "./story/Quiz";
import { Triggers } from "./Triggers";

const AMBIENT: { lit: NodeId[]; flowing: EdgeId[] }[] = [
  { lit: ["github", "relay", "worker"], flowing: ["event", "post"] },
  { lit: ["worker", "agent", "workflow"], flowing: ["route", "start"] },
  { lit: ["workflow", "turn", "sandbox", "ai"], flowing: ["prompt", "tools", "model"] },
  { lit: ["turn", "workflow"], flowing: ["report"] },
  { lit: ["workflow", "github"], flowing: ["write"] },
];

function HeroMap() {
  const [i, setI] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setI((x) => (x + 1) % AMBIENT.length), 1800);
    return () => clearInterval(t);
  }, []);
  return <FactoryMap {...AMBIENT[i]} label="An event travels from GitHub through the relay, the Worker and an agent's Workflow to a sandboxed model turn, and only the Workflow writes back to GitHub." />;
}

const JOBS = [
  ["Fixes bugs", "from a new issue to a pull request"],
  ["Reviews pull requests", "and merges what the rules allow"],
  ["Upgrades dependencies", "every Monday"],
  ["Builds approved plans", "task by task"],
];

const NAV = [
  ["#bug", "A bug report"],
  ["#plan", "A planned feature"],
  ["#safety", "Safety"],
  ["#reference", "Reference"],
];

export function App() {
  const [ref, setRef] = useState<"agents" | "triggers">("agents");
  return (
    <>
      <header className="hero band">
        <div className="wrap hero-grid">
          <div className="hero-text">
            <nav aria-label="Sections">
              {NAV.map(([h, t]) => (
                <a key={h} href={h}>
                  {t}
                </a>
              ))}
            </nav>
            <h1>oxc-factory</h1>
            <p className="sub">
              AI agents that maintain a GitHub repository, running on Cloudflare. The agents never hold a key: the factory's own code makes every change on
              GitHub and decides what merges.
            </p>
            <ul className="jobs">
              {JOBS.map(([a, b]) => (
                <li key={a}>
                  <b>{a}</b> {b}
                </li>
              ))}
            </ul>
            <a className="cta" href="#bug">
              Follow one bug report ↓
            </a>
          </div>
          <div className="hero-map">
            <HeroMap />
          </div>
        </div>
      </header>

      <section className="band" id="bug">
        <div className="wrap">
          <h2>Follow one bug report</h2>
          <p className="intro">From an issue to a reviewed fix, through every part of the factory.</p>
          <BugStory />
        </div>
      </section>

      <section className="band alt" id="plan">
        <div className="wrap">
          <h2>From an idea to merged features</h2>
          <p className="intro">Bigger work goes through a plan a maintainer approves. The plan agent then schedules the building.</p>
          <PlanStory />
        </div>
      </section>

      <section className="band" id="safety">
        <div className="wrap">
          <h2>Predict what happens</h2>
          <p className="intro">The safety rules, as situations. Guess first.</p>
          <Quiz />
          <h3 className="h3-gap">Will the factory merge it?</h3>
          <MergeChecker />
        </div>
      </section>

      <section className="band alt" id="reference">
        <div className="wrap">
          <h2>Reference</h2>
          <div className="tabs" role="tablist" aria-label="Reference">
            <button role="tab" aria-selected={ref === "agents"} className={"tab" + (ref === "agents" ? " on" : "")} onClick={() => setRef("agents")}>
              Agents and their steps
            </button>
            <button role="tab" aria-selected={ref === "triggers"} className={"tab" + (ref === "triggers" ? " on" : "")} onClick={() => setRef("triggers")}>
              Labels and commands
            </button>
          </div>
          {ref === "agents" ? <Agents /> : <Triggers />}
        </div>
      </section>

      <footer className="band foot">
        <div className="wrap">Sources: README.md, AGENTS.md, docs/agents/ and .agents/policy.json in oxc-project/oxc-factory.</div>
      </footer>
    </>
  );
}
