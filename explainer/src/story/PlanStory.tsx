import { useState } from "react";
import { Scrolly, type StoryStep } from "./Scrolly";

type S = "" | "waiting" | "building" | "in-review" | "fixing" | "ready" | "merged";

interface Frame {
  labels: string[];
  question: "hidden" | "asked" | "answered";
  tasks: [S, S, S] | null;
  note: string;
}

const TASKS = [
  { id: "t01", title: "Theme tokens", area: "apps/website/src/theme.css", deps: "" },
  { id: "t02", title: "Toggle in the header", area: "apps/website/src/Header.tsx", deps: "after t01" },
  { id: "t03", title: "Document the theme", area: "docs/website/theme.md", deps: "" },
];

const FRAMES: Frame[] = [
  { labels: ["plan: run"], question: "hidden", tasks: null, note: "Planner is reading the issue and the code." },
  { labels: ["plan: planning"], question: "asked", tasks: null, note: "A questions round, before any task." },
  { labels: ["plan: ready"], question: "answered", tasks: ["", "", ""], note: "Board revision 2 on factory/plan-50." },
  { labels: ["plan: approved", "plan: building"], question: "answered", tasks: ["waiting", "waiting", "waiting"], note: "approval.json records who approved which revision." },
  { labels: ["plan: building"], question: "answered", tasks: ["building", "waiting", "building"], note: "At most three tasks run at once per board." },
  { labels: ["plan: building"], question: "answered", tasks: ["in-review", "waiting", "in-review"], note: "PR #51 (t01) and PR #52 (t03) open." },
  { labels: ["plan: building"], question: "answered", tasks: ["fixing", "waiting", "in-review"], note: "Review asked for changes on t01: fix round 1 of 2." },
  { labels: ["plan: building"], question: "answered", tasks: ["ready", "waiting", "merged"], note: "t03 touched only docs: it merged itself. t01 waits for a person." },
  { labels: ["plan: building"], question: "answered", tasks: ["merged", "building", "merged"], note: "A maintainer merged t01, so t02 starts." },
  { labels: [], question: "answered", tasks: ["merged", "merged", "merged"], note: "Board done. plan: building is removed." },
];

function Board({ f, pick }: { f: Frame; pick: string }) {
  return (
    <div className="board">
      <div className="board-issue">
        <span className="gh-state open">Open</span>
        <b>Website: add a dark theme</b>
        <span className="gh-num">#50</span>
        <div className="labels">
          {f.labels.map((l) => (
            <span key={l} className={"lbl pop " + l.replace(/\W+/g, "-")}>
              {l}
            </span>
          ))}
        </div>
      </div>
      {f.question !== "hidden" && (
        <div className="board-q pop">
          <div className="bq-title">Q1 · Where does the theme toggle live?</div>
          {[
            ["a", "In the header", true],
            ["b", "On a settings page", false],
          ].map(([k, t, rec]) => (
            <div key={k as string} className={"bq-opt" + (f.question === "answered" && pick === k ? " ticked" : "")}>
              <span className="box">{f.question === "answered" && pick === k ? "✓" : ""}</span>
              {t as string}
              {rec && <span className="rec">recommended</span>}
            </div>
          ))}
        </div>
      )}
      {f.tasks && (
        <div className="board-tasks">
          {TASKS.map((t, i) => {
            const st = f.tasks![i];
            return (
              <div key={t.id} className={"task pop st-" + (st || "none")} style={{ animationDelay: `${i * 90}ms` }}>
                <div className="task-top">
                  <code>{t.id}</code>
                  <b>{t.title}</b>
                  {st && <span className={"state-pill st-" + st}>{st}</span>}
                </div>
                <div className="task-meta">
                  <code>{t.area}</code>
                  {t.deps && <span className="dep">{t.deps}</span>}
                </div>
                <div className="task-bar">
                  <i />
                </div>
              </div>
            );
          })}
        </div>
      )}
      <p className="board-note" key={f.note}>
        {f.note}
      </p>
    </div>
  );
}

export function PlanStory() {
  const [pick, setPick] = useState("a");
  const steps: StoryStep[] = [
    {
      title: "A maintainer writes down an idea",
      body: (
        <p>
          A plain issue: "Add a dark theme to the website." They add the label <code>plan: run</code>. Only people who can push are listened to; the factory
          checks that live.
        </p>
      ),
    },
    {
      title: "The plan agent asks before it plans",
      body: (
        <>
          <p>It reads the code in a sandbox and posts design questions first, each with a recommended answer. Answer by ticking a box:</p>
          <div className="pick" role="radiogroup" aria-label="Your answer">
            <button className={"chip" + (pick === "a" ? " on" : "")} onClick={() => setPick("a")} aria-pressed={pick === "a"}>
              In the header
            </button>
            <button className={"chip" + (pick === "b" ? " on" : "")} onClick={() => setPick("b")} aria-pressed={pick === "b"}>
              On a settings page
            </button>
          </div>
        </>
      ),
    },
    {
      title: "Therefore, a board of small tasks",
      body: (
        <p>
          Each task says which files it may touch and what it waits for. The board is a set of files on its own branch, <code>factory/plan-50</code>,
          never merged into main.
        </p>
      ),
    },
    {
      title: "Nothing builds until someone approves",
      body: (
        <p>
          A maintainer adds <code>plan: approved</code>. The factory approves exactly the revision they saw: if the issue text or the board changed since, it
          refuses.
        </p>
      ),
    },
    {
      title: "The scheduler starts what's ready",
      body: (
        <p>
          t01 and t03 depend on nothing, so both build at once, each by its own build agent in its own sandbox. t02 waits for t01 to merge.
        </p>
      ),
    },
    {
      title: "Each build stays inside its files",
      body: (
        <p>
          A change outside the task's area is refused in code, whatever the model says. Each task becomes a pull request and goes to review.
        </p>
      ),
    },
    {
      title: "But review can push back",
      body: (
        <p>
          Blocking findings start a fix round: the build agent works through them on the same branch. After two rounds, a person takes over.
        </p>
      ),
    },
    {
      title: "Docs merge themselves, code waits for you",
      body: (
        <p>
          t03 only changed Markdown under <code>docs/</code>, which the policy opens to the factory, so it merged. t01 changed code: a maintainer merges it.
        </p>
      ),
    },
    {
      title: "Each merge starts the next task",
      body: (
        <p>
          The merge advances the board, and t02 starts. A maintainer can add <code>plan: stop</code> at any time, and <code>plan: approved</code> again to
          resume.
        </p>
      ),
    },
    {
      title: "Until the board is done",
      body: <p>Every task merged. The status comment on the issue showed each state as it happened, with a link to each task's progress.</p>,
    },
  ];
  return <Scrolly id="plan-story" steps={steps} graphic={(i) => <Board f={FRAMES[i]} pick={pick} />} />;
}
