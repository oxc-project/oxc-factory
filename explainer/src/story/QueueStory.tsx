import { Scrolly, type StoryStep } from "./Scrolly";

type Q = "" | "waiting" | "rebasing" | "with review" | "merged";

interface Frame {
  base: [number, number];
  conflict: [boolean, boolean];
  merged: [boolean, boolean];
  queue: [Q, Q];
  run: number;
  log: string[];
}

const RUN = ["load-pr", "prepare", "rebase", "verify", "push", "comment", "request-review"];
const M = [40, 100, 160];
const M4 = 300;
const M5 = 430;

const FRAMES: Frame[] = [
  { base: [40, 40], conflict: [true, true], merged: [false, false], queue: ["", ""], run: -1, log: [] },
  { base: [40, 40], conflict: [true, true], merged: [false, false], queue: ["waiting", "waiting"], run: -1, log: ["[queue] #60 merge: run by a writer (checked live) → entry 1", "[queue] #61 /merge by a writer (checked live) → entry 2"] },
  { base: [40, 40], conflict: [true, true], merged: [false, false], queue: ["rebasing", "waiting"], run: 1, log: ["load-pr #60: open, labeled by a writer, head in this repo", "prepare: fresh sandbox, history cloned"] },
  { base: [160, 40], conflict: [false, true], merged: [false, false], queue: ["rebasing", "waiting"], run: 3, log: ["$ git rebase origin/main", "CONFLICT src/cli.ts", "resolved src/cli.ts: kept both the new flag and main's rename"] },
  { base: [160, 40], conflict: [false, true], merged: [false, false], queue: ["rebasing", "waiting"], run: 4, log: ["[factory] changes only paths #60 touched ✓", "[factory] resolutions outside .github/, .agents/ ✓", "[factory] vp run ready ✓"] },
  { base: [160, 40], conflict: [false, true], merged: [false, false], queue: ["with review", "waiting"], run: 7, log: ["[factory] commits recreated, head ends with Factory-Rebase: <run>", "[factory] branch moved by compare-and-swap", "[factory] comment: what conflicted and how it was resolved"] },
  { base: [160, 40], conflict: [false, true], merged: [true, false], queue: ["merged", "rebasing"], run: 1, log: ["review approves the rebased head", "merged under the writer's merge: run", "[queue] entry 1 ended merged → start entry 2"] },
  { base: [160, M4], conflict: [false, false], merged: [true, false], queue: ["merged", "with review"], run: 7, log: ["$ git rebase origin/main   # main now includes #60", "resolved src/cli.ts against #60's change", "[factory] checks ✓, pushed, handed to review"] },
  { base: [160, M4], conflict: [false, false], merged: [true, true], queue: ["merged", "merged"], run: -1, log: ["review merges #61", "[queue] empty"] },
];

function Graph({ f }: { f: Frame }) {
  const lane = (y: number, bx: number, x0: number, x1: number, conflict: boolean, label: string, merged: boolean, mx: number) => (
    <g className={"lane" + (merged ? " done" : "")}>
      <path className="lane-line" d={`M${bx},60 C${bx},${y - 30} ${x0 - 40},${y} ${x0 - 20},${y} H${x1}`} />
      <circle className="c pr" cx={x0} cy={y} r="9" />
      <circle className="c pr" cx={x1} cy={y} r="9" />
      <text className="lane-label" x={x1 + 18} y={y + 5}>
        {label}
      </text>
      {conflict && (
        <g className="conflict pop">
          <circle cx={x1 + 4} cy={y - 18} r="10" />
          <text x={x1 + 4} y={y - 13.5} textAnchor="middle">
            !
          </text>
        </g>
      )}
      {merged && <path className="merge-line pop" d={`M${x1},${y} C${x1 + 30},${y} ${mx - 10},90 ${mx},69`} />}
    </g>
  );
  return (
    <svg className="graph" viewBox="0 10 490 225" role="img" aria-label="Main branch with two pull requests rebased onto it in turn and merged.">
      <path className="main-line" d={`M20,60 H${f.merged[1] ? M5 : f.merged[0] ? M4 : 180}`} />
      {M.map((x, i) => (
        <circle key={x} className="c main" cx={x} cy={60} r="10" data-i={i} />
      ))}
      <text className="main-label" x="20" y="30">
        main
      </text>
      {lane(130, f.base[0], 220, 260, f.conflict[0], "#60", f.merged[0], M4)}
      {lane(200, f.base[1], 350, 390, f.conflict[1], "#61", f.merged[1], M5)}
      {f.merged[0] && <circle className="c main new pop" cx={M4} cy={60} r="11" />}
      {f.merged[1] && <circle className="c main new pop" cx={M5} cy={60} r="11" />}
    </svg>
  );
}

function Stage({ f }: { f: Frame }) {
  return (
    <div className="stage">
      <div className="board">
        <Graph f={f} />
        <div className="queue">
          <div className="queue-title">Rebase queue · one entry at a time</div>
          {[60, 61].map((n, i) => (
            <div key={n} className={"queue-row q-" + (f.queue[i] || "none").replace(" ", "-")}>
              <span className="queue-pos">{i + 1}</span>
              <b>#{n}</b>
              <span className="queue-src">{i === 0 ? "merge: run" : "/merge"}</span>
              <span className="queue-state">{f.queue[i] || "not queued"}</span>
            </div>
          ))}
        </div>
      </div>
      <div className="panel">
        <ol className="mini-run" aria-label="Rebase run steps">
          {RUN.map((s, i) => (
            <li key={s} className={i < f.run ? "done" : i === f.run ? "run" : ""}>
              {s}
            </li>
          ))}
        </ol>
        <pre className="mini-log" aria-label="Run log">
          {f.log.length ? (
            f.log.map((l, i) => (
              <div key={i} className={"ln " + (l.startsWith("[") ? "fac" : l.startsWith("$") ? "cmd" : "")} style={{ animationDelay: `${i * 160}ms` }}>
                {l}
              </div>
            ))
          ) : (
            <div className="ln idle">no run yet</div>
          )}
        </pre>
      </div>
    </div>
  );
}

const STEPS: StoryStep[] = [
  {
    title: "Two pull requests, both out of date",
    body: <p>#60 and #61 were opened against an older main. Main has moved since, and both now conflict with it.</p>,
  },
  {
    title: "A writer asks the factory to merge them",
    body: (
      <p>
        The <code>merge: run</code> label, or a <code>/merge</code> comment. The queue checks live that whoever asked can push; otherwise the request takes no
        slot.
      </p>
    ),
  },
  {
    title: "One at a time",
    body: <p>Each repository has one queue. #61 waits, so its rebase will land on a main that already includes #60.</p>,
  },
  {
    title: "The model rebases in a sandbox",
    body: <p>It runs the rebase and resolves each conflict, keeping both sides' intent, then runs the checks the rebase skill names.</p>,
  },
  {
    title: "But the factory checks the rebase",
    body: (
      <p>
        The rebased branch may change only paths the pull request already touched, no resolution may land in protected paths, and{" "}
        <code>vp run ready</code> must pass.
      </p>
    ),
  },
  {
    title: "Pushed by compare-and-swap",
    body: (
      <p>
        The commits are recreated with their authors kept. The branch moves only if nobody pushed in between. A comment explains each resolved file.
      </p>
    ),
  },
  {
    title: "Review merges it, on the writer's word",
    body: <p>The rebased head holds resolutions the author never wrote, so review merges it only because a writer asked. Then the next entry starts.</p>,
  },
  {
    title: "The next one rebases onto the new main",
    body: <p>#61 now rebases onto a main that includes #60, so the two changes are tested together before #61 merges.</p>,
  },
  {
    title: "Withdraw any time",
    body: (
      <p>
        Take the label off, or delete the <code>/merge</code> comment, and the merge is withdrawn. <code>rebase: skip</code> keeps the factory off a pull
        request entirely.
      </p>
    ),
  },
];

export function QueueStory() {
  return <Scrolly id="queue-story" steps={STEPS} graphic={(i) => <Stage f={FRAMES[i]} />} />;
}
