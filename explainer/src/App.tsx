import { Agents } from "./Agents";
import { Architecture } from "./Architecture";
import { Loop, TaskStates } from "./Loop";
import { MergeChecker, Principles } from "./Safety";
import { Triggers } from "./Triggers";

const NAV = [
  ["#architecture", "Architecture"],
  ["#agents", "Agents"],
  ["#triggers", "Triggers"],
  ["#loop", "Self-development"],
  ["#safety", "Safety"],
];

export function App() {
  return (
    <>
      <header className="hero band">
        <div className="wrap">
          <div className="hero-top">
            <div>
              <h1>How oxc-factory works</h1>
              <p className="sub">
                AI agents on Cloudflare that triage issues, review and merge pull requests, upgrade dependencies, and plan and build the work a maintainer
                approves. The factory maintains its own repository.
              </p>
            </div>
            <nav aria-label="Sections">
              {NAV.map(([h, t]) => (
                <a key={h} href={h}>
                  {t}
                </a>
              ))}
            </nav>
          </div>
          <div id="architecture">
            <Architecture />
          </div>
        </div>
      </header>

      <section className="band" id="agents">
        <div className="wrap">
          <h2>Six agents, one shape</h2>
          <p className="intro">
            Every agent is a Durable Object that queues runs, and every run is a Workflow of durable steps. The model gets one or two steps; everything
            around them reads, checks and writes in code.
          </p>
          <Agents />
        </div>
      </section>

      <section className="band alt" id="triggers">
        <div className="wrap">
          <h2>What starts what</h2>
          <p className="intro">People steer the factory with labels, comments and ticks on GitHub. Filter by kind or agent.</p>
          <Triggers />
        </div>
      </section>

      <section className="band" id="loop">
        <div className="wrap">
          <h2>The self-development loop</h2>
          <p className="intro">
            A direction issue becomes a plan board, a writer approves it, and the plan agent schedules build agents task by task until the board is
            merged. Step through it.
          </p>
          <Loop />
          <h3 className="h3-gap">A task's states on the board</h3>
          <TaskStates />
        </div>
      </section>

      <section className="band alt" id="safety">
        <div className="wrap">
          <h2>Why it is safe to let it run</h2>
          <p className="intro">The protection is structural, not a promise in a prompt.</p>
          <Principles />
          <h3 className="h3-gap">Will the factory merge this pull request?</h3>
          <MergeChecker />
        </div>
      </section>

      <footer className="band foot">
        <div className="wrap">
          Sources: README.md, AGENTS.md and docs/agents/ in oxc-project/oxc-factory. Policy values are this repository's .agents/policy.json.
        </div>
      </footer>
    </>
  );
}
