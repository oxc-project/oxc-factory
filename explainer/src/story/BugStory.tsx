import { useState } from "react";
import type { EdgeId, NodeId } from "../sim/engine";
import { FactoryMap } from "../sim/Map";
import { Scrolly, type StoryStep } from "./Scrolly";

interface Frame {
  lit: NodeId[];
  flowing: EdgeId[];
  hot?: NodeId[];
  done?: EdgeId[];
  /** How far the triage run's steps have got (index into RUN). */
  run: number;
  log: string[];
  pr?: "open" | "approved" | "merged";
}

const RUN = ["load-issue", "prepare", "investigate", "fix", "verify", "pull-request", "request-review"];

const FRAMES: Frame[] = [
  { lit: ["github"], flowing: [], run: -1, log: [] },
  { lit: ["github", "relay", "worker"], flowing: ["event", "post"], run: -1, log: [] },
  { lit: ["worker", "agent"], flowing: ["route"], done: ["event", "post"], run: -1, log: [] },
  { lit: ["agent", "workflow"], flowing: ["start"], done: ["event", "post", "route"], run: 1, log: ["load-issue ✓", "prepare: fresh sandbox, clone with a read-only token, token revoked"] },
  {
    lit: ["workflow", "turn", "sandbox", "ai"],
    flowing: ["prompt", "tools", "model"],
    hot: ["sandbox", "turn"],
    run: 3,
    log: ["$ vp run build -- --config empty.json", "TypeError: Cannot read properties of undefined (reading 'plugins')", "write_file src/config.ts", "write_file src/config.test.ts"],
  },
  {
    lit: ["turn", "workflow"],
    flowing: ["report"],
    run: 4,
    log: ["report: cause = loadConfig() reads .plugins of an empty file", "[factory] vp run ready ✓", "[factory] changed: src/config.ts, src/config.test.ts — allowed"],
  },
  { lit: ["workflow", "github"], flowing: ["write"], run: 6, log: ["[factory] commit on factory/triage-41, open PR #42", "[factory] comment on #41, label bug"], pr: "open" },
  {
    lit: ["agent", "workflow", "turn", "sandbox"],
    flowing: ["route", "start", "prompt", "tools", "report"],
    hot: ["sandbox"],
    run: 7,
    log: ["review run for #42", "skill read from main, not from the PR", "verdict: approve, no blocking findings"],
    pr: "approved",
  },
  { lit: ["workflow", "github"], flowing: ["write"], run: 7, log: [], pr: "approved" },
];

function Panel({ f, docsOnly }: { f: Frame; docsOnly: boolean }) {
  const merged = f.pr === "approved" && docsOnly;
  return (
    <div className="panel">
      <div className="panel-col">
        <div className="gh-card">
          <div className="gh-head">
            <span className="gh-state open">Open</span>
            <b>CLI crashes when the config file is empty</b>
            <span className="gh-num">#41</span>
          </div>
          {f.pr && (
            <div className="gh-pr pop">
              <span className={"gh-state " + (merged ? "merged" : "open")}>{merged ? "Merged" : "Open"}</span>
              PR #42 · Fix crash on an empty config
              <span className="gh-branch">factory/triage-41</span>
              {f.pr === "approved" && <span className="gh-review">review: approve</span>}
            </div>
          )}
        </div>
        <ol className="mini-run" aria-label="Triage run steps">
          {RUN.map((s, i) => (
            <li key={s} className={i < f.run ? "done" : i === f.run ? "run" : ""}>
              {s}
            </li>
          ))}
        </ol>
      </div>
      <pre className="mini-log" aria-label="Run log">
        {f.log.length ? f.log.map((l, i) => (
          <div key={i} className={"ln " + (l.startsWith("[factory]") ? "fac" : l.startsWith("$") ? "cmd" : "")} style={{ animationDelay: `${i * 160}ms` }}>
            {l}
          </div>
        )) : <div className="ln idle">no run yet</div>}
      </pre>
    </div>
  );
}

export function BugStory() {
  const [docsOnly, setDocsOnly] = useState(false);
  const steps: StoryStep[] = [
    {
      title: "Someone reports a bug",
      body: <p>An issue on GitHub: the CLI crashes on an empty config file. Nobody assigns it to anyone.</p>,
    },
    {
      title: "GitHub tells the factory",
      body: (
        <p>
          A small Actions workflow in the repository, the relay, forwards the event to the factory's Worker, signed. It never checks out code or runs
          anything from the event.
        </p>
      ),
    },
    {
      title: "The Worker hands it to an agent",
      body: (
        <p>
          Issue events go to <b>triage</b>. Each issue gets its own agent object, which queues runs so two never touch the same issue at once.
        </p>
      ),
    },
    {
      title: "A Workflow runs the job",
      body: (
        <p>
          The run is a list of durable steps. If something crashes, it resumes at the step that failed. The first real step boots a fresh container and
          clones the repository with a read-only token, revoked before the step ends.
        </p>
      ),
    },
    {
      title: "The model works in the sandbox, with no keys",
      body: (
        <p>
          It reproduces the crash, finds the cause and writes a fix with a test. It can run commands and write files in the sandbox. It cannot touch
          GitHub: it holds no credential at all.
        </p>
      ),
    },
    {
      title: "But the factory doesn't take its word",
      body: (
        <p>
          The model returns a report. The factory runs the repository's checks itself and refuses changes to protected paths such as <code>.github/</code>{" "}
          or <code>.agents/</code>.
        </p>
      ),
    },
    {
      title: "Only now does anything reach GitHub",
      body: (
        <p>
          A Workflow step with the GitHub App's token commits the fix to <code>factory/triage-41</code>, opens PR #42 and comments on the issue.
        </p>
      ),
    },
    {
      title: "Another agent reviews it",
      body: (
        <p>
          Review runs in its own sandbox. It reads its instructions from the main branch, so a pull request cannot rewrite what its reviewer is told.
        </p>
      ),
    },
    {
      title: "Code decides the merge, not the model",
      body: (
        <>
          <p>
            An approval is necessary, never enough. The repository's policy lists what the factory may merge on its own. Today that is docs only, so this
            fix waits for a maintainer.
          </p>
          <label className="toggle">
            <input type="checkbox" checked={docsOnly} onChange={(e) => setDocsOnly(e.target.checked)} />
            What if the fix only changed <code>docs/</code>?
          </label>
          <p className={"outcome " + (docsOnly ? "yes" : "no")}>
            {docsOnly ? "It merges itself once the required checks pass." : "Review approves; a maintainer clicks merge."}
          </p>
        </>
      ),
    },
  ];

  return (
    <Scrolly
      id="bug-story"
      steps={steps}
      graphic={(i) => {
        const f = FRAMES[i];
        return (
          <div className="stage">
            <FactoryMap
              lit={f.lit}
              flowing={f.flowing}
              edges={f.done}
              hot={f.hot}
              label="The factory's parts: GitHub, the relay, the Worker, the agent object, the Workflow, and the sandboxed model turn with its container and Workers AI."
            />
            <Panel f={f} docsOnly={docsOnly} />
          </div>
        );
      }}
    />
  );
}
