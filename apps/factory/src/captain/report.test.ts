import { describe, expect, it } from "vite-plus/test";
import { captainActionProblemReason } from "./actions.ts";
import {
  MAX_FINDINGS,
  MAX_REQUEST_LINE,
  answerReportSchema,
  findingsOf,
  firstLine,
  needsOf,
  renderAnswer,
  renderNotTaken,
  reportProblem,
  replyMarker,
  type AnswerReport,
} from "./report.ts";

const REPO = "oxc-project/oxc-factory";
const HEAD = "c".repeat(40);
const RUN = "captain-7-900";

/** A report with `overrides`, the rest empty. */
function report(overrides: Partial<AnswerReport> = {}): AnswerReport {
  return { answer: "", findings: [], ...overrides };
}

describe("the answer report's schema", () => {
  it("asks for an answer or what the turn needs, and nothing else", () => {
    expect(Object.keys(answerReportSchema.shape).sort()).toEqual([
      "actions",
      "answer",
      "findings",
      "needs",
    ]);
    expect(
      answerReportSchema.safeParse({ answer: "Yes.", findings: [], needs: undefined }).success,
    ).toBe(true);
    expect(
      answerReportSchema.safeParse({ answer: "", findings: [], needs: { sandbox: true } }).success,
    ).toBe(true);
    // A history of no commits is no history.
    expect(
      answerReportSchema.safeParse({ answer: "", findings: [], needs: { history: 0 } }).success,
    ).toBe(false);
  });
});

describe("the report's actions", () => {
  it("carries the writes the turn proposes, from the closed list", () => {
    const parsed = answerReportSchema.safeParse({
      answer: "I opened #13 for it.",
      findings: ["#12 fixed a similar bug"],
      actions: [
        { action: "open_issue", title: "The command crashes", body: "It crashes on vp test." },
        { action: "implement_run", issue: 13 },
      ],
    });
    expect(parsed.success).toBe(true);
    expect(parsed.data?.actions).toEqual([
      { action: "open_issue", title: "The command crashes", body: "It crashes on vp test." },
      { action: "implement_run", issue: 13 },
    ]);
  });

  it("may leave the actions out, or send none, when the request asks for no write", () => {
    expect(answerReportSchema.safeParse({ answer: "Yes.", findings: [] }).success).toBe(true);
    expect(
      answerReportSchema.safeParse({ answer: "Yes.", findings: [], actions: [] }).success,
    ).toBe(true);
  });

  it("fails on an action outside the schema, so the turn continues once with the schema error", () => {
    // captain/workflow.ts's #turn turns this refusal into the invalid shortfall, and the report loop
    // continues the turn once with the schema error. The test pins the refusal that path reads.
    const parsed = answerReportSchema.safeParse({
      answer: "Closed it.",
      findings: [],
      actions: [{ action: "close", number: 7 }],
    });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map((issue) => issue.path.join("."))).toContain("actions.0.action");
  });

  it("fails on an action over a cap, so the turn continues once with the schema error", () => {
    const parsed = answerReportSchema.safeParse({
      answer: "Two issues.",
      findings: [],
      actions: [
        { action: "open_issue", title: "One", body: "First." },
        { action: "open_issue", title: "Two", body: "Second." },
      ],
    });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map((issue) => issue.path.join("."))).toEqual(["actions"]);
    expect(parsed.error?.issues.map((issue) => issue.message)).toEqual([
      captainActionProblemReason("too-many-open-issues"),
    ]);
  });
});

describe("reportProblem", () => {
  it("accepts an answer alone and needs alone", () => {
    expect(reportProblem(report({ answer: "Yes." }))).toBeNull();
    expect(reportProblem(report({ needs: { sandbox: true } }))).toBeNull();
    expect(reportProblem(report({ needs: { history: 5000 } }))).toBeNull();
  });

  it("refuses an empty report, one that answers and asks at once, and needs that name nothing", () => {
    expect(reportProblem(report())).toBe("no-answer");
    expect(reportProblem(report({ answer: "   " }))).toBe("no-answer");
    expect(reportProblem(report({ answer: "Yes.", needs: { sandbox: true } }))).toBe("both");
    expect(reportProblem(report({ needs: {} }))).toBe("empty-needs");
    expect(reportProblem(report({ needs: { sandbox: false } }))).toBe("empty-needs");
  });
});

describe("needsOf", () => {
  it("reads what the turn asks for", () => {
    expect(needsOf(report({ needs: { sandbox: true } }))).toEqual({ sandbox: true, history: 0 });
    expect(needsOf(report({ needs: { history: 5000 } }))).toEqual({
      sandbox: false,
      history: 5000,
    });
    expect(needsOf(report({ needs: { sandbox: true, history: 500 } }))).toEqual({
      sandbox: true,
      history: 500,
    });
  });

  it("is null for an answer, and for a report the factory cannot use", () => {
    expect(needsOf(report({ answer: "Yes." }))).toBeNull();
    expect(needsOf(report())).toBeNull();
    expect(needsOf(report({ answer: "Yes.", needs: { sandbox: true } }))).toBeNull();
  });
});

describe("findingsOf", () => {
  it("keeps the first findings, one line each, without blanks", () => {
    const findings = findingsOf(
      report({ findings: ["a", "  ", "b\nsecond line", "c", "d", "e", "f"] }),
    );
    // A finding on two lines becomes one, so the record stays a list of single lines.
    expect(findings).toEqual(["a", "b second line", "c", "d", "e"]);
    expect(findings).toHaveLength(MAX_FINDINGS);
  });

  it("cuts a finding that is too long", () => {
    const [finding] = findingsOf(report({ findings: ["x".repeat(400)] }));
    expect(Array.from(finding ?? "")).toHaveLength(301);
    expect(finding?.endsWith("…")).toBe(true);
  });
});

describe("firstLine", () => {
  it("takes the first non-blank line, on one line", () => {
    expect(firstLine("\n\n  is #12   solved? \nand more")).toBe("is #12 solved?");
    expect(firstLine("   ")).toBe("");
  });

  it("cuts a long line", () => {
    const line = firstLine("y".repeat(400));
    expect(Array.from(line)).toHaveLength(MAX_REQUEST_LINE + 1);
    expect(line.endsWith("…")).toBe(true);
  });
});

describe("renderAnswer", () => {
  const input = {
    runId: RUN,
    repo: REPO,
    headSha: HEAD,
    comment: 900,
    subject: { kind: "issue" as const, number: 7 },
    request: "@oxc-captain is #12 solved?\nIt looks like the old bug.",
    answer: "Yes: #12 fixed it at abc1234, by @alice. See [the note](docs/note.md).",
  };

  it("marks the reply, quotes the request's first line and links its comment", () => {
    const reply = renderAnswer(input);
    expect(reply).toContain(replyMarker(RUN));
    expect(reply).toContain("`@oxc-captain is #12 solved?`");
    expect(reply).toContain(`https://github.com/${REPO}/issues/7#issuecomment-900`);
    expect(reply).not.toContain("It looks like the old bug.");
  });

  it("renders the answer through agentMarkdown: absolute links, and no one mentioned", () => {
    const reply = renderAnswer(input);
    expect(reply).toContain(`https://github.com/${REPO}/blob/${HEAD}/docs/note.md`);
    expect(reply).not.toContain("@alice");
    expect(reply).toContain("@\u200balice");
    expect(reply).toContain(`at ${HEAD.slice(0, 7)}`);
  });

  it("links a pull request's review comment in its thread", () => {
    const reply = renderAnswer({
      ...input,
      comment: 901,
      subject: { kind: "pull_request", number: 12 },
    });
    expect(reply).toContain(`https://github.com/${REPO}/pull/12#issuecomment-901`);
  });

  it("links a pull request's review comment by its discussion anchor", () => {
    const reply = renderAnswer({
      ...input,
      comment: 902,
      subject: { kind: "pull_request", number: 12 },
      anchor: "review-comment",
    });
    expect(reply).toContain(`https://github.com/${REPO}/pull/12#discussion_r902`);
    expect(reply).not.toContain("issuecomment-902");
  });
});

describe("renderNotTaken", () => {
  it("posts fixed text, never the model's", () => {
    const note = renderNotTaken(RUN);
    expect(note).toContain(replyMarker(RUN));
    expect(note).toContain("could not take this request");
    expect(note).toContain("another captain run was already waiting");
    expect(note).not.toContain("@");
  });
});
