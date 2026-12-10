import { useState } from "react";
import { POLICY } from "./data";

type Author = "writer" | "outsider" | "triage" | "planned" | "bump";
type Verdict = "approve" | "blocking" | "changes";
type Paths = "docs" | "code" | "config" | "protected";
type Checks = "pass" | "fail";

const AUTHORS: [Author, string][] = [
  ["writer", "A maintainer who can push"],
  ["outsider", "An outside contributor"],
  ["triage", "Triage fix (factory/triage-<n>)"],
  ["planned", "Planned task (factory/build-<n>-tNN)"],
  ["bump", "bump-deps (factory/bump-deps)"],
];
const VERDICTS: [Verdict, string][] = [
  ["approve", "Approve"],
  ["blocking", "Approve, with a blocking finding"],
  ["changes", "Request changes"],
];
const PATHS: [Paths, string][] = [
  ["docs", "Only docs/*.md or README.md"],
  ["code", "Source code, e.g. apps/factory/src/"],
  ["config", "package.json or vite.config.ts"],
  ["protected", "Something under .github/ or .agents/"],
];
const CHECKS: [Checks, string][] = [
  ["pass", "Required checks pass"],
  ["fail", "A required check fails"],
];

interface Result {
  merges: boolean;
  headline: string;
  reasons: string[];
}

function decide(author: Author, verdict: Verdict, paths: Paths, checks: Checks): Result {
  const no = (headline: string, ...reasons: string[]): Result => ({ merges: false, headline, reasons });
  if (author === "bump") {
    return no(
      "A person merges it",
      "Review skips bump-deps' own pull request; bump-deps has its own auto-merge step.",
      `It merges only when auto_merge["bump-deps"] lists every changed path. This repository lists none.`,
    );
  }
  if (author === "outsider") {
    return no("Reviewed, never merged by the factory", "The author cannot push to the repository, checked live. A maintainer decides.");
  }
  if (verdict !== "approve") {
    return no(
      "Not merged",
      verdict === "blocking" ? "An approval with a blocking finding counts as a request for changes." : "The review requests changes.",
      "The model's verdict is necessary, never sufficient.",
    );
  }
  if (paths === "protected") {
    return no("A person merges it", `Nothing under ${POLICY.floor.join(", ")} ever merges without a person: workflows run with deploy secrets.`);
  }
  if (author === "triage" || author === "planned") {
    const list = author === "triage" ? POLICY.triageFix : POLICY.plannedTask;
    const key = author === "triage" ? "triage-fix" : "planned-task";
    if (paths === "config") {
      return no("A person merges it", "Files that run in CI or at deploy time (package.json, vite.config.*, …) never merge from the factory's own pull requests.");
    }
    const listed = paths === "docs" && list.length > 0;
    if (!listed) {
      return no(
        "A person merges it",
        `The policy's auto_merge["${key}"] must list every changed path. Here it is ${list.length ? list.map((p) => `"${p}"`).join(", ") : "empty"}.`,
        ...(author === "planned" ? ["The task must also still be on the approved board, and every path inside its file area."] : []),
      );
    }
  }
  if (checks === "fail") {
    return no("Waits, then reports why", "The merge waits up to 30 minutes for the required checks, then says on the pull request what is still unmet.");
  }
  const who =
    author === "writer"
      ? "The author can push and controls the branch, both checked live."
      : author === "triage"
        ? `Every path is listed under auto_merge["triage-fix"], and none is a symbolic link.`
        : `Every path is listed under auto_merge["planned-task"], none is a symbolic link, the task is still on the approved board, and every path is inside its area.`;
  return {
    merges: true,
    headline: "The factory merges it",
    reasons: [who, "GitHub listed every changed file.", "It squash-merges exactly the reviewed commit, or enqueues it where the branch has a merge queue."],
  };
}

function Choice<T extends string>({ name, value, options, onChange }: { name: string; value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return (
    <fieldset className="choice">
      <legend>{name}</legend>
      {options.map(([v, label]) => (
        <label key={v} className={"opt" + (v === value ? " on" : "")}>
          <input type="radio" name={name} value={v} checked={v === value} onChange={() => onChange(v)} />
          {label}
        </label>
      ))}
    </fieldset>
  );
}

export function MergeChecker() {
  const [author, setAuthor] = useState<Author>("triage");
  const [verdict, setVerdict] = useState<Verdict>("approve");
  const [paths, setPaths] = useState<Paths>("docs");
  const [checks, setChecks] = useState<Checks>("pass");
  const r = decide(author, verdict, paths, checks);

  return (
    <div className="checker">
      <div className="checker-inputs">
        <Choice name="Who opened it" value={author} options={AUTHORS} onChange={setAuthor} />
        <Choice name="Review verdict" value={verdict} options={VERDICTS} onChange={setVerdict} />
        <Choice name="What it changes" value={paths} options={PATHS} onChange={setPaths} />
        <Choice name="Checks" value={checks} options={CHECKS} onChange={setChecks} />
      </div>
      <div className={"verdict-bar " + (r.merges ? "yes" : "no")} aria-hidden="true">
        <b>{r.merges ? "Merges" : "Doesn't merge"}</b>
        <span>{r.headline}</span>
      </div>
      <div className={"verdict " + (r.merges ? "yes" : "no")} aria-live="polite">
        <div className="verdict-mark">{r.merges ? "Merges" : "Doesn't merge"}</div>
        <h3>{r.headline}</h3>
        <ul>
          {r.reasons.map((x) => (
            <li key={x}>{x}</li>
          ))}
        </ul>
        <p className="hint">Simplified from mergeDecision(), with this repository's policy.</p>
      </div>
    </div>
  );
}
