import { type ReactNode, useEffect, useState } from "react";
import { type MapState, TrustMap } from "./TrustMap";

interface Step {
  title: string;
  body: string;
  map: MapState;
  log?: string[];
  toggle?: boolean;
}

const BEFORE_PR = ["pr", "merged"];

const STEPS: Step[] = [
  {
    title: "Someone reports a bug",
    body: "An issue: the CLI crashes on an empty config file. Nobody assigns it.",
    map: { on: ["issue"], arrows: [], hidden: BEFORE_PR },
  },
  {
    title: "The factory hears about it",
    body: "A small workflow in the repository forwards the event to the factory's Worker, which hands it to the triage agent.",
    map: { on: ["issue", "worker"], arrows: ["event"], hidden: BEFORE_PR },
  },
  {
    title: "The issue gets its own queue",
    body: "One agent per issue queues runs, so two runs never touch the same issue at once.",
    map: { on: ["agent"], arrows: [], hidden: BEFORE_PR },
  },
  {
    title: "A sandbox, with no keys",
    body: "The run's Workflow holds the GitHub token. It boots a fresh container and clones the repository with a read-only token it revokes at once.",
    map: { on: ["workflow", "sandbox"], arrows: ["clone"], hidden: BEFORE_PR },
  },
  {
    title: "The model does the work",
    body: "Inside the sandbox the model reproduces the crash, finds the cause, and writes a fix with a test.",
    map: { on: ["model", "sandbox"], arrows: [], hidden: BEFORE_PR },
    log: ["$ vp run build -- --config empty.json", "TypeError: Cannot read properties of undefined", "write_file src/config.ts"],
  },
  {
    title: "Its answer is only data",
    body: "The model returns a report. The factory runs the tests itself and refuses changes to protected paths like .github/.",
    map: { on: ["model", "checks"], arrows: ["report"], hidden: BEFORE_PR },
    log: ["vp run ready ✓", "changed: src/config.ts, src/config.test.ts ✓"],
  },
  {
    title: "Only the factory writes to GitHub",
    body: "A Workflow step with the token commits the fix, opens PR #42 and comments on the issue.",
    map: { on: ["write", "pr"], arrows: ["write"], hidden: ["merged"] },
  },
  {
    title: "Code decides the merge",
    body: "Another agent reviews the PR in its own sandbox. An approval is not enough: rules in code decide. This fix touches code, so a maintainer merges it.",
    map: { on: ["reviewer", "decision", "merged"], arrows: ["review", "decide"] },
    toggle: true,
  },
];

const LEGEND: [string, string][] = [
  ["person", "a person"],
  ["factory", "the factory's code (trusted)"],
  ["model", "the model, untrusted"],
  ["github", "on GitHub"],
];

export function ProtoApp() {
  const [i, setI] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [docsOnly, setDocsOnly] = useState(false);
  const n = STEPS.length;
  const go = (k: number) => setI(Math.max(0, Math.min(n - 1, k)));

  useEffect(() => {
    if (!playing) return;
    if (i === n - 1) {
      setPlaying(false);
      return;
    }
    const t = setTimeout(() => setI((x) => x + 1), 4200);
    return () => clearTimeout(t);
  }, [playing, i, n]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement) return;
      if (e.key === "ArrowRight") setI((x) => Math.min(n - 1, x + 1));
      if (e.key === "ArrowLeft") setI((x) => Math.max(0, x - 1));
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [n]);

  const s = STEPS[i];
  const map: MapState = s.toggle
    ? {
        ...s.map,
        override: docsOnly
          ? { merged: { title: "Merged", sub: "by the factory", kind: "github" }, pr: { title: "PR #42", sub: "docs only" } }
          : { merged: { title: "Maintainer", sub: "merges it" } },
      }
    : s.map;

  let detail: ReactNode = null;
  if (s.log)
    detail = (
      <pre className="p-log">
        {s.log.map((l) => (
          <div key={l}>{l}</div>
        ))}
      </pre>
    );
  if (s.toggle)
    detail = (
      <label className="p-toggle">
        <input type="checkbox" checked={docsOnly} onChange={(e) => setDocsOnly(e.target.checked)} />
        What if the fix only changed <code>docs/</code>? {docsOnly ? "Then it merges itself once checks pass." : ""}
      </label>
    );

  return (
    <div className="p-page">
      <header className="p-head">
        <div className="p-crumb">oxc-factory · team guide · redesign prototype</div>
        <h1>The model proposes. The factory's code decides.</h1>
        <p>
          oxc-factory runs AI agents that maintain this repository. The agents work in sandboxes that hold no keys; only the factory's own code writes to
          GitHub and decides what merges. Here is one bug report, start to finish.
        </p>
        <ul className="p-legend" aria-label="Legend">
          {LEGEND.map(([k, t]) => (
            <li key={k}>
              <i className={"sw k-" + k} />
              {t}
            </li>
          ))}
        </ul>
      </header>

      <section className="p-stepper" aria-label="A bug report, step by step">
        <ol className="p-steps">
          {STEPS.map((st, k) => (
            <li key={st.title}>
              <button className={k === i ? "on" : k < i ? "past" : ""} onClick={() => go(k)} aria-current={k === i ? "step" : undefined}>
                <span className="n">{k + 1}</span>
                {st.title}
              </button>
            </li>
          ))}
        </ol>
        <div className="p-stage">
          <TrustMap s={map} />
          <div className="p-caption" key={i} aria-live="polite">
            <div className="p-count">
              Step {i + 1} of {n}
            </div>
            <h2>{s.title}</h2>
            <p>{s.body}</p>
            {detail}
          </div>
          <div className="p-controls">
            <button className="p-btn" disabled={i === 0} onClick={() => go(i - 1)}>
              Back
            </button>
            <button className="p-btn primary" disabled={i === n - 1} onClick={() => go(i + 1)}>
              Next
            </button>
            <button className="p-btn ghost" onClick={() => (i === n - 1 ? (go(0), setPlaying(true)) : setPlaying(!playing))} aria-pressed={playing}>
              {playing ? "Pause" : i === n - 1 ? "Replay" : "Play"}
            </button>
            <div className="p-dots" aria-hidden="true">
              {STEPS.map((_, k) => (
                <i key={k} className={k === i ? "on" : k < i ? "past" : ""} />
              ))}
            </div>
          </div>
        </div>
      </section>

      <footer className="p-foot">
        Prototype of the redesign: the bug-report story only. The current guide is at{" "}
        <a href="https://claude.ai/artifact/UXekcG4dPu1DENjb7gBFFP">Inside oxc-factory</a>.
      </footer>
    </div>
  );
}
