import { describe, expect, it } from "vite-plus/test";
import { captainActionProblemReason } from "./actions.ts";
import {
  MAX_FINDINGS,
  MAX_ISSUE_TITLE_CHARS,
  MAX_REQUEST_LINE,
  answerReportSchema,
  captainLabelRefusalNote,
  crossReferenceMarker,
  failureMarker,
  findingsOf,
  firstLine,
  handOffMarker,
  needsOf,
  openIssueMarker,
  openIssueTitle,
  renderAnswer,
  renderCrossReference,
  renderFailedRun,
  renderHandOffDropped,
  renderLabelStopped,
  renderNotTaken,
  renderOpenIssue,
  replyMarker,
  reportProblem,
  requestLink,
  safeWrites,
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

describe("safeWrites", () => {
  it("keeps the three safe writes, with their indexes, in the report's order", () => {
    const writes = safeWrites([
      { action: "open_issue", title: "The command crashes", body: "It crashes." },
      { action: "implement_run", issue: 13 },
      { action: "triage", issue: 7 },
      { action: "cross_reference", number: 9, note: "The same crash." },
    ]);
    expect(writes.map((write) => write.index)).toEqual([0, 2, 3]);
    expect(writes.map((write) => write.action.action)).toEqual([
      "open_issue",
      "triage",
      "cross_reference",
    ]);
  });

  it("is empty for a report that proposes no safe write, or no write at all", () => {
    expect(safeWrites([])).toEqual([]);
    expect(safeWrites([{ action: "plan_run", issue: 7 }])).toEqual([]);
  });
});

describe("renderAnswer with the run's writes", () => {
  const input = {
    runId: RUN,
    repo: REPO,
    headSha: HEAD,
    comment: 900,
    subject: { kind: "issue" as const, number: 7 },
    request: "please fix it",
    answer: "I opened #13 for it.",
  };

  it("lists every write the run's steps recorded, after the answer", () => {
    const reply = renderAnswer({
      ...input,
      writes: [
        { name: "open_issue", result: "opened #13" },
        { name: "cross_reference", result: "commented on #9" },
      ],
    });
    expect(reply).toContain("The factory wrote:");
    expect(reply).toContain("- \`open_issue\`: opened #13");
    expect(reply).toContain("- \`cross_reference\`: commented on #9");
    // After the answer, and before the footer that names the run.
    expect(reply.indexOf("I opened #13 for it.")).toBeLessThan(reply.indexOf("The factory wrote:"));
    expect(reply.indexOf("The factory wrote:")).toBeLessThan(
      reply.indexOf("at " + HEAD.slice(0, 7)),
    );
  });

  it("says nothing about writes when the run wrote none", () => {
    expect(renderAnswer(input)).not.toContain("The factory wrote:");
    expect(renderAnswer({ ...input, writes: [] })).not.toContain("The factory wrote:");
  });
});

describe("openIssueTitle", () => {
  it("keeps a title on one line, and defuses a mention and a closing keyword", () => {
    const title = openIssueTitle("  The command   crashes\nfor @alice, which fixes #12 ");
    expect(title).toBe("The command crashes for @\u200balice, which f\u200bixes #12");
  });

  it("cuts a title that is too long", () => {
    const title = openIssueTitle("x".repeat(400));
    expect(Array.from(title)).toHaveLength(MAX_ISSUE_TITLE_CHARS + 1);
    expect(title.endsWith("…")).toBe(true);
  });
});

describe("renderOpenIssue", () => {
  const input = {
    runId: RUN,
    action: 1,
    repo: REPO,
    headSha: HEAD,
    body: "It crashes on \`vp test\`. See [the note](docs/note.md).",
    related: [7, 9],
  };

  it("puts the run's marker first, the body through agentMarkdown, then the related numbers", () => {
    const body = renderOpenIssue(input);
    expect(body.split("\n")[0]).toBe(openIssueMarker(RUN, 1));
    expect(body).toContain(`https://github.com/${REPO}/blob/${HEAD}/docs/note.md`);
    expect(body).toContain("Related: #7, #9");
  });

  it("leaves the related line out when the step found none", () => {
    expect(renderOpenIssue({ ...input, related: [] })).not.toContain("Related:");
  });

  it("never lets a body the model wrote carry the run's marker", () => {
    const body = renderOpenIssue({
      ...input,
      body: `${openIssueMarker("captain-7-999", 1)}\n# The command crashes`,
    });
    expect(body).not.toContain(openIssueMarker("captain-7-999", 1));
    expect(body.match(/<!--/g)).toHaveLength(1);
  });
});

describe("renderCrossReference", () => {
  it("quotes the note under the run's marker, and links the thread the reply is in", () => {
    const note = renderCrossReference({
      runId: RUN,
      action: 2,
      repo: REPO,
      headSha: HEAD,
      note: "The same crash as @alice saw.",
      reply: requestLink({ repo: REPO, subject: { kind: "issue", number: 7 }, comment: 900 }),
    });
    expect(note.split("\n")[0]).toBe(crossReferenceMarker(RUN, 2));
    expect(note).toContain("> The same crash as @\u200balice saw.");
    expect(note).toContain(`https://github.com/${REPO}/issues/7#issuecomment-900`);
  });
});

describe("renderFailedRun", () => {
  it("says what the run wrote, in fixed words, under its own marker", () => {
    const note = renderFailedRun({
      runId: RUN,
      writes: [{ name: "open_issue", result: "opened #12" }],
    });
    expect(note).toContain(failureMarker(RUN));
    expect(note).toContain("- \`open_issue\`: opened #12");
    expect(note).toContain("It wrote nothing else.");
    // Its own marker: a failure after the reply never replaces the answer.
    expect(note).not.toContain(replyMarker(RUN));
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

describe("renderAnswer with a fixed note", () => {
  const input = {
    runId: RUN,
    repo: REPO,
    headSha: HEAD,
    comment: 900,
    subject: { kind: "issue" as const, number: 7 },
    request: "please fix it",
    answer: "I looked at it.",
  };

  it("puts the note below the writes and above the footer", () => {
    const reply = renderAnswer({
      ...input,
      writes: [{ name: "label", result: "added `implement: run` to #7" }],
      notes: ["I did not add `plan: run`: the request asks for no plan."],
    });
    expect(reply.indexOf("The factory wrote:")).toBeLessThan(
      reply.indexOf("I did not add `plan: run`"),
    );
    expect(reply.indexOf("I did not add `plan: run`")).toBeLessThan(
      reply.indexOf("at " + HEAD.slice(0, 7)),
    );
  });

  it("adds no blank line for a note when there is none", () => {
    expect(renderAnswer({ ...input, notes: [] })).toBe(renderAnswer(input));
  });
});

describe("captainLabelRefusalNote", () => {
  const REFUSALS = [
    "no-verb",
    "other-issue",
    "not-open",
    "labeled",
    "board",
    "building",
    "edited",
    "no-agent",
    "agent-off",
    "request-changed",
    "no-maintain",
  ] as const;

  it("names the label a maintainer would add, and the issue, in fixed words", () => {
    for (const refusal of REFUSALS) {
      const note = captainLabelRefusalNote(refusal, { label: "implement: run", issue: 13 });
      expect(note).toContain("`implement: run`");
      // It says what did not happen, and never that the factory did it.
      expect(note.startsWith("I did not add")).toBe(true);
      // Fixed text: no mention, and no closing keyword.
      expect(note).not.toContain("@");
    }
  });

  it("names the issue the action named, for every refusal but the request's own", () => {
    for (const refusal of REFUSALS) {
      if (refusal === "no-verb" || refusal === "request-changed" || refusal === "no-maintain") {
        continue;
      }
      expect(captainLabelRefusalNote(refusal, { label: "plan: run", issue: 13 })).toContain("#13");
    }
  });

  it("says the verb is what asks for the label, and that an edit refuses it", () => {
    expect(captainLabelRefusalNote("no-verb", { label: "implement: run", issue: 13 })).toContain(
      "the request's first word asks for no build and no plan",
    );
    expect(captainLabelRefusalNote("edited", { label: "implement: run", issue: 13 })).toContain(
      "edited after the request",
    );
  });
});

describe("renderLabelStopped", () => {
  it("is the run's one reply, under its marker, saying the label came off and nothing ran", () => {
    const reply = renderLabelStopped({ runId: RUN, label: "implement: run", issue: 13 });
    expect(reply.split("\n")[0]).toBe(replyMarker(RUN));
    expect(reply).toContain("`implement: run`");
    expect(reply).toContain("#13");
    expect(reply).toContain("I did not add it again");
    expect(reply).not.toContain("@");
  });
});

describe("renderHandOffDropped", () => {
  it("is a follow-up of its own, saying the label came off and no run started", () => {
    const note = renderHandOffDropped({
      runId: RUN,
      action: 1,
      label: "plan: run",
      issue: 13,
    });
    expect(note.split("\n")[0]).toBe(handOffMarker(RUN, 1));
    expect(note).toContain("`plan: run`");
    expect(note).toContain("#13");
    expect(note).toContain("I took the label off again");
    // Never the reply's marker: the reply is already up, and a follow-up never replaces it.
    expect(note).not.toContain(replyMarker(RUN));
  });
});
