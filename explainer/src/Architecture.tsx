import { useEffect, useRef, useState } from "react";

type NodeId = "github" | "relay" | "cron" | "worker" | "agent" | "workflow" | "turn" | "sandbox" | "ai";
type EdgeId = "event" | "post" | "tick" | "route" | "start" | "prompt" | "tools" | "model" | "report" | "write";

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface NodeInfo {
  label: string;
  sub: string;
  title: string;
  body: string;
  facts: string[];
}

const NODES: Record<NodeId, NodeInfo> = {
  github: {
    label: "GitHub",
    sub: "issues · PRs · labels",
    title: "GitHub, through a GitHub App",
    body: "Where people work and where the factory's output lands. The factory acts as its own GitHub App: comments, commits, pull requests, labels, reviews and merges all come from Workflow steps holding the App's credentials.",
    facts: ["Permissions are checked live through the API, never taken from a webhook payload.", "Boards live on orphan branches named factory/plan-<n>."],
  },
  relay: {
    label: "Relay workflow",
    sub: "GitHub Actions",
    title: "The relay: .github/workflows/relay.yml",
    body: "Forwards the repository's issue, pull request and comment events to POST /webhook, signed like an App delivery. It never checks out code and never puts event text into a command: the payload reaches curl as a file.",
    facts: ["Its if may only skip events every route() ignores; the Worker decides.", "Fork pull requests get no secrets, so a writer's /review reviews them."],
  },
  cron: {
    label: "Cron",
    sub: "Mon 02:00 UTC",
    title: "The cron trigger",
    body: "Starts bump-deps once a week. A redelivered cron joins that day's bump-<date> run, because run ids make repeats harmless.",
    facts: ["Manual runs: POST /run and POST /triage, or the Run an agent workflow."],
  },
  worker: {
    label: "factory Worker",
    sub: "POST /webhook",
    title: "The factory Worker",
    body: "Verifies the signature and routes each delivery: merge: run or /merge to the rebase queue, plan: labels, ticks, quote-replies and closed build pull requests to plan, other issue events to triage, other pull request events to review.",
    facts: ["A second Worker serves the website: runs, steps, logs and board pages, read-only behind Cloudflare Access."],
  },
  agent: {
    label: "Agent object",
    sub: "Durable Object · queue",
    title: "One Durable Object per job",
    body: "A TriageAgent per issue, a ReviewAgent per pull request, a PlanAgent per direction, a BuildAgent per task, a BumpAgent per repository, a RebaseQueueAgent per repository. Each queues its runs: one active, at most one pending.",
    facts: ["An untrusted trigger never displaces a pending one.", "A command's author is checked live before it takes the pending slot."],
  },
  workflow: {
    label: "Workflow run",
    sub: "durable steps",
    title: "A Cloudflare Workflow per run",
    body: "Each run is a sequence of durable steps, retried on their own, so a restarted run resumes where it stopped. Credentials live only here, inside steps: every write to GitHub is a step the model cannot reach.",
    facts: ["Each run starts with a fresh conversation (reset-conversation).", "step.prompt runs one model turn and checks its report against a schema."],
  },
  turn: {
    label: "Agent turn",
    sub: "Think model loop",
    title: "The model's turn",
    body: "The agent follows the repository's skill (.agents/skills/<agent>/SKILL.md) and works with three tools: run_command, write_file and fetch_url (an allowlist). It ends by returning a structured report, which is data for the next steps.",
    facts: ["It holds no tokens and cannot write to GitHub.", "Issue, pull request and comment text reach it wrapped as data."],
  },
  sandbox: {
    label: "Sandbox",
    sub: "Container · clone",
    title: "A fresh container sandbox",
    body: "A Linux container with the repository cloned. Every run starts a fresh one and destroys it at cleanup. Tools come from a weekly snapshot taken before any clone; the clone token is read-only, reaches only git, and is revoked in the same step.",
    facts: ["A repository can add a setup (.agents/environment.json) that runs on the default branch.", "Six container classes, one per agent."],
  },
  ai: {
    label: "Workers AI",
    sub: "via AI Gateway",
    title: "Models on Workers AI",
    body: "Each agent has a primary model and a fallback, called through AI Gateway. Build runs on DeepSeek V4.1 Flash then GLM-5.3; every other agent on GLM-5.3 then DeepSeek. A repository can choose from an allowlist in .agents/models.json.",
    facts: ["A call the primary fails before any output goes to the fallback.", "A context overflow compacts the conversation and re-runs the turn."],
  },
};

interface Edge {
  from: NodeId;
  to: NodeId;
  label: string;
}

const EDGES: Record<EdgeId, Edge> = {
  event: { from: "github", to: "relay", label: "events" },
  post: { from: "relay", to: "worker", label: "signed POST" },
  tick: { from: "cron", to: "worker", label: "weekly" },
  route: { from: "worker", to: "agent", label: "route()" },
  start: { from: "agent", to: "workflow", label: "start run" },
  prompt: { from: "workflow", to: "turn", label: "step.prompt" },
  tools: { from: "turn", to: "sandbox", label: "commands" },
  model: { from: "turn", to: "ai", label: "model calls" },
  report: { from: "turn", to: "workflow", label: "report" },
  write: { from: "workflow", to: "github", label: "every write" },
};

interface Layout {
  W: number;
  H: number;
  nodes: Record<NodeId, Box>;
  zone: Box;
  paths: Record<EdgeId, { d: string; lx: number; ly: number; anchor?: "start" | "middle" | "end" }>;
}

const bw = 140;
const bh = 62;

const WIDE: Layout = {
  W: 1060,
  H: 470,
  nodes: {
    github: { x: 10, y: 90, w: bw, h: bh },
    relay: { x: 220, y: 90, w: bw, h: bh },
    cron: { x: 220, y: 230, w: bw, h: bh },
    worker: { x: 430, y: 90, w: bw, h: bh },
    agent: { x: 640, y: 90, w: bw, h: bh },
    workflow: { x: 850, y: 90, w: bw, h: bh },
    turn: { x: 640, y: 320, w: bw, h: bh },
    sandbox: { x: 850, y: 320, w: bw, h: bh },
    ai: { x: 430, y: 320, w: bw, h: bh },
  },
  zone: { x: 625, y: 270, w: 420, h: 180 },
  paths: {
    event: { d: "M150,121 H214", lx: 185, ly: 112 },
    post: { d: "M360,121 H424", lx: 395, ly: 112 },
    tick: { d: "M360,261 H470 V158", lx: 478, ly: 215, anchor: "start" },
    route: { d: "M570,121 H634", lx: 605, ly: 112 },
    start: { d: "M780,121 H844", lx: 815, ly: 112 },
    prompt: { d: "M890,152 V215 H690 V314", lx: 790, ly: 207 },
    report: { d: "M760,320 V245 H950 V158", lx: 960, ly: 210, anchor: "start" },
    tools: { d: "M780,351 H844", lx: 815, ly: 342 },
    model: { d: "M640,351 H576", lx: 605, ly: 342 },
    write: { d: "M920,90 V40 H80 V84", lx: 500, ly: 32 },
  },
};

const nw = 200;
const nh = 58;

const NARROW: Layout = {
  W: 380,
  H: 880,
  nodes: {
    github: { x: 20, y: 30, w: nw, h: nh },
    relay: { x: 20, y: 140, w: nw, h: nh },
    cron: { x: 245, y: 250, w: 115, h: nh },
    worker: { x: 20, y: 250, w: nw, h: nh },
    agent: { x: 20, y: 360, w: nw, h: nh },
    workflow: { x: 20, y: 470, w: nw, h: nh },
    turn: { x: 20, y: 640, w: nw, h: nh },
    sandbox: { x: 20, y: 770, w: nw, h: nh },
    ai: { x: 245, y: 640, w: 115, h: nh },
  },
  zone: { x: 8, y: 600, w: 224, h: 260 },
  paths: {
    event: { d: "M120,88 V134", lx: 128, ly: 116, anchor: "start" },
    post: { d: "M120,198 V244", lx: 128, ly: 226, anchor: "start" },
    tick: { d: "M245,279 H226", lx: 302, ly: 328, anchor: "middle" },
    route: { d: "M120,308 V354", lx: 128, ly: 336, anchor: "start" },
    start: { d: "M120,418 V464", lx: 128, ly: 446, anchor: "start" },
    prompt: { d: "M90,528 V634", lx: 82, ly: 575, anchor: "end" },
    report: { d: "M160,634 V560 H180 V534", lx: 188, ly: 590, anchor: "start" },
    tools: { d: "M120,698 V764", lx: 128, ly: 736, anchor: "start" },
    model: { d: "M220,669 H239", lx: 302, ly: 718, anchor: "middle" },
    write: { d: "M220,499 H365 V59 H226", lx: 358, ly: 520, anchor: "end" },
  },
};

export interface Scenario {
  id: string;
  name: string;
  steps: { on: (NodeId | EdgeId)[]; text: string }[];
}

export const SCENARIOS: Scenario[] = [
  {
    id: "issue",
    name: "An issue is opened",
    steps: [
      { on: ["github", "event", "relay"], text: "Someone opens an issue. The relay workflow forwards the event, signed." },
      { on: ["post", "worker"], text: "The factory Worker verifies the signature and routes it to triage." },
      { on: ["route", "agent"], text: "The issue's TriageAgent queues a run: one active, one pending." },
      { on: ["start", "workflow"], text: "A TriageWorkflow starts: load-issue, prepare a fresh sandbox, read the skill." },
      { on: ["prompt", "turn", "tools", "sandbox", "model", "ai"], text: "The model reproduces the bug in the sandbox. It holds no credentials." },
      { on: ["report", "workflow"], text: "It returns a report. The factory runs vp run ready itself and checks the paths." },
      { on: ["write", "github"], text: "A step commits factory/triage-<n>, opens the pull request, comments and labels, then hands it to review." },
    ],
  },
  {
    id: "pr",
    name: "A pull request is pushed",
    steps: [
      { on: ["github", "event", "relay", "post", "worker"], text: "A push to a same-repository pull request reaches the Worker, which routes it to review." },
      { on: ["route", "agent", "start", "workflow"], text: "The pull request's ReviewAgent starts a run that checks out exactly the head it read." },
      { on: ["prompt", "turn", "tools", "sandbox", "model", "ai"], text: "The model reviews with the skill read from the base commit, so the pull request cannot instruct its own reviewer." },
      { on: ["report", "workflow"], text: "mergeDecision() decides from the verdict, the author, the changed paths and the policy." },
      { on: ["write", "github"], text: "It posts the review, waits for the required checks and merges exactly that commit, if allowed." },
    ],
  },
  {
    id: "cron",
    name: "Monday's cron",
    steps: [
      { on: ["cron", "tick", "worker"], text: "The cron fires at 02:00 UTC on Mondays." },
      { on: ["route", "agent", "start", "workflow"], text: "The repository's BumpAgent starts the bump-<date> run." },
      { on: ["prompt", "turn", "tools", "sandbox", "model", "ai"], text: "The model upgrades dependencies and fixes what breaks." },
      { on: ["report", "workflow"], text: "The factory accepts only registry version changes and no forbidden paths." },
      { on: ["write", "github"], text: "A step opens the pull request on factory/bump-deps." },
    ],
  },
  {
    id: "approve",
    name: "plan: approved",
    steps: [
      { on: ["github", "event", "relay", "post", "worker"], text: "A writer adds plan: approved to a direction issue." },
      { on: ["route", "agent"], text: "The issue's PlanAgent checks the sender's write access live." },
      { on: ["start", "workflow"], text: "The approval run checks the board, records approval.json, then advances in the same run. No sandbox." },
      { on: ["write", "github"], text: "It writes status.json, sets plan: building and updates the status comment." },
      { on: ["agent", "workflow"], text: "It starts a BuildWorkflow per ready task, each with its own sandbox and model turns." },
    ],
  },
];

function useWidth(ref: React.RefObject<HTMLElement>) {
  const [width, setWidth] = useState(1000);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return width;
}

export function Architecture() {
  const wrap = useRef<HTMLDivElement>(null);
  const width = useWidth(wrap);
  const L = width < 640 ? NARROW : WIDE;
  const [selected, setSelected] = useState<NodeId>("workflow");
  const [scenario, setScenario] = useState<Scenario | null>(SCENARIOS[0]);
  const [step, setStep] = useState(0);

  const lit = new Set<string>(scenario ? scenario.steps[step].on : []);
  const info = NODES[selected];

  const pick = (s: Scenario) => {
    setScenario(s);
    setStep(0);
  };

  return (
    <div className="arch">
      <div className="trace" role="group" aria-label="Trace an event">
        <span className="trace-label">Trace</span>
        {SCENARIOS.map((s) => (
          <button key={s.id} className={"chip" + (scenario?.id === s.id ? " on" : "")} onClick={() => pick(s)}>
            {s.name}
          </button>
        ))}
        <button className={"chip" + (scenario ? "" : " on")} onClick={() => setScenario(null)}>
          Off
        </button>
      </div>
      <div className="arch-grid">
        <div className="arch-fig" ref={wrap}>
          <svg viewBox={`0 0 ${L.W} ${L.H}`} role="img" aria-label="Events flow from GitHub through the relay to the factory Worker, an agent's Durable Object and its Workflow; the model works in a sandbox with no credentials, and only Workflow steps write back to GitHub.">
            <defs>
              <marker id="arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M0,0 L10,5 L0,10 z" fill="currentColor" />
              </marker>
              <marker id="arr-lit" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M0,0 L10,5 L0,10 z" className="lit-fill" />
              </marker>
            </defs>
            <rect className="zone" x={L.zone.x} y={L.zone.y} width={L.zone.w} height={L.zone.h} rx="14" />
            <text className="zone-label" x={L.zone.x + 12} y={L.zone.y + L.zone.h - 12}>
              No credentials
            </text>
            {(Object.keys(EDGES) as EdgeId[]).map((id) => {
              const p = L.paths[id];
              const on = lit.has(id);
              return (
                <g key={id} className={"edge" + (on ? " lit" : "") + (id === "write" ? " write" : "")}>
                  <path d={p.d} markerEnd={on ? "url(#arr-lit)" : "url(#arr)"} />
                  <text x={p.lx} y={p.ly} textAnchor={p.anchor ?? "middle"}>
                    {EDGES[id].label}
                  </text>
                </g>
              );
            })}
            {(Object.keys(NODES) as NodeId[]).map((id) => {
              const b = L.nodes[id];
              const on = lit.has(id);
              const n = NODES[id];
              return (
                <g
                  key={id}
                  className={"node" + (on ? " lit" : "") + (selected === id ? " sel" : "")}
                  tabIndex={0}
                  role="button"
                  aria-label={n.title}
                  onClick={() => setSelected(id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setSelected(id);
                    }
                  }}
                >
                  <rect x={b.x} y={b.y} width={b.w} height={b.h} rx="10" />
                  <text className="n1" x={b.x + b.w / 2} y={b.y + b.h / 2 - 3} textAnchor="middle">
                    {n.label}
                  </text>
                  <text className="n2" x={b.x + b.w / 2} y={b.y + b.h / 2 + 15} textAnchor="middle">
                    {b.w < 140 ? n.sub.split(" · ")[0] : n.sub}
                  </text>
                </g>
              );
            })}
          </svg>
        </div>
        <aside className="arch-side">
          {scenario && (
            <div className="trace-box" aria-live="polite">
              <div className="trace-head">
                <b>{scenario.name}</b>
                <span className="count">
                  {step + 1} / {scenario.steps.length}
                </span>
              </div>
              <p>{scenario.steps[step].text}</p>
              <div className="btns">
                <button className="btn" disabled={step === 0} onClick={() => setStep(step - 1)}>
                  Back
                </button>
                <button className="btn primary" disabled={step === scenario.steps.length - 1} onClick={() => setStep(step + 1)}>
                  Next step
                </button>
              </div>
            </div>
          )}
          <div className="node-info">
            <h3>{info.title}</h3>
            <p>{info.body}</p>
            <ul>
              {info.facts.map((f) => (
                <li key={f}>{f}</li>
              ))}
            </ul>
            <p className="hint">Click any box in the diagram to read about it.</p>
          </div>
        </aside>
      </div>
    </div>
  );
}
