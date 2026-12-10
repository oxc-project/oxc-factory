import { useEffect, useRef, useState } from "react";
import { Agents } from "./Agents";
import { MergeChecker } from "./Safety";
import type { EdgeId, NodeId } from "./sim/engine";
import { FactoryMap } from "./sim/Map";
import { BugStory } from "./story/BugStory";
import { PlanStory } from "./story/PlanStory";
import { QueueStory } from "./story/QueueStory";
import { Quiz } from "./story/Quiz";
import { Triggers } from "./Triggers";
import { Playground } from "./sim/Playground";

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

const AT_A_GLANCE: [string, string, string][] = [
  ["triage", "Reproduces a bug and opens a tested fix; assigns a feature request to its code owners.", "an issue is opened, or /triage"],
  ["review", "Reviews every pull request; merges what the merge rules allow.", "a pull request is pushed, or /review"],
  ["bump-deps", "Upgrades dependencies and fixes what breaks.", "Mondays 02:00 UTC"],
  ["plan", "Turns a direction issue into a task board, then schedules its tasks.", "plan: run, plan: approved"],
  ["build", "Builds one task of an approved board inside its files.", "the plan agent's scheduler"],
  ["rebase", "Rebases a pull request onto main, one at a time, and hands it to review.", "merge: run, or /merge"],
];

const CONTENTS = [
  ["#what", "The agents at a glance"],
  ["#bug", "Follow one bug report"],
  ["#plan", "From an idea to merged features"],
  ["#queue", "Merging through the queue"],
  ["#safety", "Predict what happens"],
  ["#play", "Try it yourself"],
  ["#reference", "Reference"],
];

function SecHead({ n, title, sub }: { n?: number; title: string; sub: string }) {
  return (
    <div className="sec-head">
      <h2>
        {n !== undefined && <span className="sec-n">{n}</span>}
        {title}
      </h2>
      <p>{sub}</p>
    </div>
  );
}

function useActiveSection(ids: string[]) {
  const [active, setActive] = useState(ids[0]);
  const [progress, setProgress] = useState(0);
  useEffect(() => {
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) if (e.isIntersecting) setActive(e.target.id);
      },
      { rootMargin: "-25% 0px -70% 0px" },
    );
    ids.forEach((id) => {
      const el = document.getElementById(id);
      if (el) io.observe(el);
    });
    const onScroll = () => {
      const h = document.documentElement;
      setProgress(Math.min(1, h.scrollTop / Math.max(1, h.scrollHeight - h.clientHeight)));
    };
    onScroll();
    addEventListener("scroll", onScroll, { passive: true });
    return () => {
      io.disconnect();
      removeEventListener("scroll", onScroll);
    };
  }, [ids]);
  return { active, progress };
}

const IDS = ["top", ...CONTENTS.map(([h]) => h.slice(1))];

function Toc() {
  const { active, progress } = useActiveSection(IDS);
  const [open, setOpen] = useState(false);
  const sheet = useRef<HTMLDivElement>(null);
  const i = CONTENTS.findIndex(([h]) => h === "#" + active);
  const current = i >= 0 ? `${i + 1}. ${CONTENTS[i][1]}` : "Overview";
  const items = (
    <ol>
      <li className={active === "top" ? "on" : ""}>
        <a href="#top" onClick={() => setOpen(false)}>
          <span className="toc-n">0</span>Overview
        </a>
      </li>
      {CONTENTS.map(([h, t], k) => (
        <li key={h} className={"#" + active === h ? "on" : ""}>
          <a href={h} onClick={() => setOpen(false)} aria-current={"#" + active === h ? "true" : undefined}>
            <span className="toc-n">{k + 1}</span>
            {t}
          </a>
        </li>
      ))}
    </ol>
  );
  return (
    <>
      <aside className="side" aria-label="Contents">
        <div className="side-in">
          <div className="side-title">How oxc-factory works</div>
          {items}
          <div className="side-progress" aria-hidden="true">
            <i style={{ transform: `scaleX(${progress})` }} />
          </div>
        </div>
      </aside>
      <div className="mtoc">
        <button className="mtoc-bar" aria-expanded={open} onClick={() => setOpen(!open)}>
          <span className="mtoc-label">Contents</span>
          <span className="mtoc-cur">{current}</span>
          <span className="mtoc-caret" aria-hidden="true">
            {open ? "▴" : "▾"}
          </span>
          <i className="mtoc-progress" style={{ transform: `scaleX(${progress})` }} aria-hidden="true" />
        </button>
        {open && (
          <div className="mtoc-sheet" ref={sheet}>
            {items}
          </div>
        )}
      </div>
    </>
  );
}

export function App() {
  const [ref, setRef] = useState<"agents" | "triggers">("agents");
  return (
    <div className="doc">
      <Toc />
      <main className="doc-main">
      <header className="hero band" id="top">
        <div className="wrap">
          <div className="crumb">oxc-factory · team guide</div>
          <h1>How oxc-factory works</h1>
          <p className="sub">
            oxc-factory runs AI agents on Cloudflare that fix bugs, review pull requests, upgrade dependencies and build approved plans for this
            repository. The agents hold no credentials: the factory's own code makes every change on GitHub and decides what merges. This guide walks
            through it with three examples, then lets you try it.
          </p>
          <figure className="overview">
            <HeroMap />
            <figcaption>The parts, and the path every event takes. Only the Workflow writes to GitHub; the model works in the sandboxed zone.</figcaption>
          </figure>
        </div>
      </header>

      <section className="band" id="what">
        <div className="wrap">
          <SecHead n={1} title="The agents at a glance" sub="Six agents, each a queue of runs. People steer them with labels and comments." />
          <div className="glance">
            {AT_A_GLANCE.map(([name, what, when]) => (
              <div key={name} className="glance-row">
                <code className="glance-name">{name}</code>
                <span className="glance-what">{what}</span>
                <span className="glance-when">{when}</span>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className="band" id="bug">
        <div className="wrap">
          <SecHead n={2} title="Follow one bug report" sub="From an issue to a reviewed fix, through every part of the factory." />
          <BugStory />
        </div>
      </section>

      <section className="band" id="plan">
        <div className="wrap">
          <SecHead n={3} title="From an idea to merged features" sub="Bigger work goes through a plan a maintainer approves. Then the factory schedules the building." />
          <PlanStory />
        </div>
      </section>

      <section className="band" id="queue">
        <div className="wrap">
          <SecHead n={4} title="Merging through the queue" sub="Out-of-date pull requests, rebased one at a time onto the newest main, then merged by review." />
          <QueueStory />
        </div>
      </section>

      <section className="band" id="safety">
        <div className="wrap">
          <SecHead n={5} title="Predict what happens" sub="The safety rules, as situations. Guess first, then see why." />
          <Quiz />
          <h3 className="h3-gap">Will the factory merge it?</h3>
          <MergeChecker />
        </div>
      </section>

      <section className="band" id="play">
        <div className="wrap">
          <SecHead n={6} title="Try it yourself" sub="Make the moves. Then switch to an outside contributor and see what the factory refuses." />
          <Playground />
        </div>
      </section>

      <section className="band" id="reference">
        <div className="wrap">
          <SecHead n={7} title="Reference" sub="Every agent's steps, and every label and command." />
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
      </main>
    </div>
  );
}
