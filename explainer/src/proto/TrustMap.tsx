// The central picture: three zones side by side. People work on GitHub; the factory's code holds
// the keys; the sandbox holds none. Every arrow crosses a boundary, and only the factory writes.

export type Kind = "person" | "factory" | "model" | "github";

export interface MapNode {
  id: string;
  col: 1 | 3 | 5;
  row: number;
  kind: Kind;
  title: string;
  sub: string;
}

export interface MapArrow {
  id: string;
  col: 2 | 4;
  row: number;
  dir: "right" | "left";
  label: string;
}

export const NODES: MapNode[] = [
  { id: "issue", col: 1, row: 2, kind: "person", title: "Issue #41", sub: "someone reports a bug" },
  { id: "worker", col: 3, row: 2, kind: "factory", title: "Worker", sub: "routes the event" },
  { id: "agent", col: 3, row: 3, kind: "factory", title: "Agent queue", sub: "one run per issue" },
  { id: "workflow", col: 3, row: 4, kind: "factory", title: "Workflow", sub: "holds the GitHub token" },
  { id: "sandbox", col: 5, row: 4, kind: "model", title: "Sandbox", sub: "fresh container, clone" },
  { id: "checks", col: 3, row: 5, kind: "factory", title: "Checks", sub: "tests, protected paths" },
  { id: "model", col: 5, row: 5, kind: "model", title: "Model", sub: "reproduces, fixes" },
  { id: "pr", col: 1, row: 6, kind: "github", title: "PR #42", sub: "the fix, opened" },
  { id: "write", col: 3, row: 6, kind: "factory", title: "Write step", sub: "commit, PR, comment" },
  { id: "merged", col: 1, row: 7, kind: "person", title: "Maintainer", sub: "merges, or not" },
  { id: "decision", col: 3, row: 7, kind: "factory", title: "Merge rules", sub: "code, not the model" },
  { id: "reviewer", col: 5, row: 7, kind: "model", title: "Reviewer", sub: "another sandbox" },
];

export const ARROWS: MapArrow[] = [
  { id: "event", col: 2, row: 2, dir: "right", label: "event" },
  { id: "clone", col: 4, row: 4, dir: "right", label: "task + clone" },
  { id: "report", col: 4, row: 5, dir: "left", label: "report" },
  { id: "write", col: 2, row: 6, dir: "left", label: "every write" },
  { id: "review", col: 4, row: 7, dir: "right", label: "review" },
  { id: "decide", col: 2, row: 7, dir: "left", label: "decision" },
];

export interface MapState {
  on: string[];
  arrows: string[];
  hidden?: string[];
  override?: Record<string, { title?: string; sub?: string; kind?: Kind }>;
}

export function TrustMap({ s }: { s: MapState }) {
  const on = new Set(s.on);
  const arrows = new Set(s.arrows);
  const hidden = new Set(s.hidden ?? []);
  return (
    <div className="tm" role="img" aria-label="Three zones: GitHub where people work, the factory whose code holds the keys, and the sandbox where the model works with no keys. Highlighted: the parts this step is about.">
      <div className="tm-zone z-factory" aria-hidden="true" />
      <div className="tm-zone z-sandbox" aria-hidden="true" />
      <div className="tm-head h1">
        <b>GitHub</b>
        <span>where people work</span>
      </div>
      <div className="tm-head h3">
        <b>The factory</b>
        <span>its code holds the keys</span>
      </div>
      <div className="tm-head h5">
        <b>Sandbox</b>
        <span>no keys at all</span>
      </div>
      {NODES.map((n) => {
        const o = s.override?.[n.id] ?? {};
        const kind = o.kind ?? n.kind;
        return (
          <div
            key={n.id}
            className={"tm-node k-" + kind + (on.has(n.id) ? " on" : "") + (hidden.has(n.id) ? " ghost" : "")}
            style={{ gridColumn: n.col, gridRow: n.row }}
          >
            <b>{hidden.has(n.id) ? " " : (o.title ?? n.title)}</b>
            <span>{hidden.has(n.id) ? " " : (o.sub ?? n.sub)}</span>
          </div>
        );
      })}
      {ARROWS.map((a) => (
        <div key={a.id} className={"tm-arrow " + a.dir + (arrows.has(a.id) ? " on" : "")} style={{ gridColumn: a.col, gridRow: a.row }}>
          <i className="line" />
          <i className="dot" />
          <span className="lbl">{a.label}</span>
        </div>
      ))}
      <div className="tm-boundary" aria-hidden="true" />
      <div className="tm-bnote">
        <i aria-hidden="true" /> No key crosses the dashed line. The sandbox gets a task and a read-only clone, and sends back only a report.
      </div>
    </div>
  );
}
