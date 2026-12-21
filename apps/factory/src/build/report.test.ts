import { describe, expect, it } from "vite-plus/test";
import type { BoardTask } from "../plan/board.ts";
import { MAX_FIX_TEXT } from "../review/planned.ts";
import {
  buildPrTitle,
  buildSchema,
  closingLine,
  recordedReport,
  renderBuildPrBody,
  withClosingLine,
  type BuildPrBodyInput,
} from "./report.ts";

const task: BoardTask = {
  id: "t01",
  title: "Document the   builder",
  depends_on: [],
  files: ["docs/"],
  brief: "Write it. Fixes #7 for @alice.",
  done: ["`docs/build.md` exists", "closes #8"],
  size: "S",
  build: "factory",
  merge: "person",
};

describe("buildSchema", () => {
  it("parses a report without already_done, and one with it", () => {
    const plain = buildSchema.parse({ implemented: true, reason: "", summary: "Adds it." });
    expect(plain.already_done).toBeUndefined();
    const done = buildSchema.parse({
      implemented: false,
      reason: "It is already there.",
      summary: "",
      already_done: { paths: ["docs/build.md"], why: "The task's done conditions hold." },
    });
    expect(done.already_done).toEqual({
      paths: ["docs/build.md"],
      why: "The task's done conditions hold.",
    });
  });
});

describe("buildPrTitle", () => {
  it("uses the task's title on one line", () => {
    expect(buildPrTitle(task, 5)).toBe("Document the builder");
  });

  it("falls back when the title is empty", () => {
    expect(buildPrTitle({ id: "t03", title: "  " }, 5)).toBe("Build t03 of the plan for #5");
  });

  it("defuses a closing keyword", () => {
    expect(buildPrTitle({ id: "t01", title: "Resolves #3" }, 5)).not.toMatch(/^Resolves #3$/);
  });
});

/** The body of a build of `task` for issue 5, with `overrides`. */
function bodyFor(overrides: Partial<BuildPrBodyInput> = {}): string {
  return renderBuildPrBody({
    runId: "build-5-t01-a1",
    repo: "o/r",
    issue: 5,
    approvedSha: "b".repeat(40),
    headSha: "c".repeat(40),
    task,
    report: { implemented: true, reason: "", summary: "Adds it. Closes #9." },
    sensitive: [],
    closes: false,
    website: "https://site.example",
    ...overrides,
  });
}

describe("renderBuildPrBody", () => {
  const body = bodyFor();

  it("links the approved board and the task's brief, and names the task", () => {
    expect(body).toContain(`https://github.com/o/r/blob/${"b".repeat(40)}/board.json`);
    expect(body).toContain("https://site.example/plans/5#t01");
    expect(body).toContain("`t01`");
    expect(body).toContain("Verified: `vp run ready` passed");
  });

  it("names the gate a fix round ran", () => {
    expect(bodyFor({ gate: "vp run ready:changed" })).toContain(
      "Verified: `vp run ready:changed` passed",
    );
  });

  it("lists no files, tests or the task's brief", () => {
    expect(body).not.toContain("`docs/`");
    expect(body).not.toContain(task.brief);
    expect(body).not.toMatch(/^#+ /m);
  });

  it("warns about files that run in CI or at deploy", () => {
    const warned = bodyFor({
      report: { implemented: true, reason: "", summary: "Adds it." },
      sensitive: [".github/workflows/ci.yml"],
      website: null,
    });
    expect(warned).toContain("[!WARNING]");
    expect(warned).toContain("`.github/workflows/ci.yml`");
    expect(warned).not.toContain("[brief]");
  });

  it("holds no closing keyword or mention from board or agent text", () => {
    expect(body).not.toMatch(/\b(?:fixes|closes) #\d/i);
    expect(body).not.toContain("@alice");
  });

  it("says Part of the issue, and holds no closing keyword", () => {
    expect(body).toContain("\n\nPart of #5.");
    expect(body.trimEnd().endsWith("Part of #5.")).toBe(true);
    expect(body).not.toContain(closingLine(5));
  });

  it("ends with the closing keyword when its task is the board's last", () => {
    const last = bodyFor({ closes: true });
    expect(last.trimEnd().endsWith("Closes #5")).toBe(true);
    expect(last).toContain("Part of #5.");
    // Nothing else moved: the closing line is the whole difference.
    expect(last.slice(0, -closingLine(5).length).trimEnd()).toBe(body.trimEnd());
  });
});

describe("withClosingLine", () => {
  const body = "A body a fix round wrote.\n\n### Files\n\n- `docs/a.md`";

  it("adds the closing line at the end, and only that", () => {
    expect(withClosingLine(body, 7, true)).toBe(`${body}\n\nCloses #7`);
  });

  it("leaves a body that already ends with it as it is", () => {
    const withLine = `${body}\n\nCloses #7`;
    expect(withClosingLine(withLine, 7, true)).toBe(withLine);
  });

  it("takes the line off a pull request that is no longer the last", () => {
    const withLine = `${body}\n\nCloses #7`;
    expect(withClosingLine(withLine, 7, false)).toBe(body);
    expect(withClosingLine(withLine, 7, false)).not.toContain("Closes #7");
  });

  it("leaves a body without the line unchanged", () => {
    expect(withClosingLine(body, 7, false)).toBe(body);
    expect(withClosingLine("", 7, false)).toBe("");
    expect(withClosingLine("", 7, true)).toBe("Closes #7");
  });

  it("leaves another issue's closing line alone", () => {
    const other = `${body}\n\nCloses #8`;
    expect(withClosingLine(other, 7, false)).toBe(other);
  });
});

describe("recordedReport", () => {
  it("keeps the summary alone, capped like a review's findings", () => {
    const long = "x".repeat(MAX_FIX_TEXT + 10);
    const record = recordedReport({
      implemented: true,
      reason: "the reason is not kept",
      summary: `  Adds it. ${long}  `,
      tests: ["docs/a.md"],
    });
    expect(Array.from(record.summary)).toHaveLength(MAX_FIX_TEXT + 1);
    expect(record.summary.startsWith("Adds it. x")).toBe(true);
    expect(record.summary.endsWith("…")).toBe(true);
    // Only what a fix round's prompt shows: the summary. The report's `tests` is unused.
    expect(Object.keys(record)).toEqual(["summary"]);
  });
});
