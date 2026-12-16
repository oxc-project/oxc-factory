import { describe, expect, it } from "vite-plus/test";
import { DAILY_ISSUE_BUDGET, admitReport, emptyLedger } from "./budget.ts";
import { filingDecision } from "./decide.ts";
import { SELF_FILED_LABEL } from "./labels.ts";
import { buildFailureReport, mainRedReport, type FilingRepos, type Report } from "./report.ts";

const REPO = "oxc-project/oxc-factory";
const REV = "a".repeat(40);
const NOW = Date.UTC(2026, 0, 2, 3, 4, 5);
const WEBSITE = "https://factory.example.com";
const REPOS: FilingRepos = { factory: REPO, target: REPO };

/** A build failure on issue `issue` of `repo`, of the kind q2 files. */
function failure(issue: number, repo = REPO): Report {
  const report = buildFailureReport({
    repo,
    issue,
    task: "t01",
    rev: REV,
    run: `build-${issue}-aaaaaaaa`,
    why: { kind: "error", step: "verify", timeout: false },
    base: null,
  });
  if (report === null) throw new Error("expected a report");
  return report;
}

describe("filingDecision", () => {
  it("files a new issue, titled and written by the factory, and spends the budget", () => {
    const decision = filingDecision({
      report: failure(225),
      repos: REPOS,
      labels: [],
      filedIssue: null,
      ledger: emptyLedger(),
      now: NOW,
      website: WEBSITE,
    });
    expect(decision.action).toBe("file");
    if (decision.action !== "file") return;
    expect(decision.repo).toBe(REPO);
    expect(decision.key).toBe(`build:error:${REPO}#225/t01@${REV}`);
    expect(decision.title).toBe("Factory: #225 t01 build failed (error)");
    expect(decision.body).toContain(WEBSITE);
    expect(decision.ledger.normal).toBe(1);
  });

  it("files a problem in the factory itself in the factory's own repository", () => {
    const decision = filingDecision({
      report: failure(225, "target/repo"),
      repos: { factory: "factory/repo", target: "target/repo" },
      labels: [],
      filedIssue: null,
      ledger: emptyLedger(),
      now: NOW,
    });
    expect(decision.action === "file" && decision.repo).toBe("factory/repo");
  });

  it("files a problem in the target repository there", () => {
    const decision = filingDecision({
      report: mainRedReport("target/repo"),
      repos: { factory: "factory/repo", target: "target/repo" },
      labels: [],
      filedIssue: null,
      ledger: emptyLedger(),
      now: NOW,
    });
    expect(decision.action === "file" && decision.repo).toBe("target/repo");
  });

  it("comments on the issue its key already filed, and spends nothing", () => {
    const ledger = admitReport(emptyLedger(), failure(1), NOW).ledger;
    const decision = filingDecision({
      report: failure(225),
      repos: REPOS,
      labels: [],
      filedIssue: { repo: REPO, issue: 12 },
      ledger,
      now: NOW,
    });
    expect(decision).toEqual({
      action: "comment",
      key: `build:error:${REPO}#225/t01@${REV}`,
      repo: REPO,
      issue: 12,
      ledger,
    });
  });

  it("comments in the repository the issue it recorded is in", () => {
    const decision = filingDecision({
      report: failure(225, "target/repo"),
      repos: { factory: "factory/repo", target: "target/repo" },
      labels: [],
      filedIssue: { repo: "factory/repo", issue: 12 },
      ledger: emptyLedger(),
      now: NOW,
    });
    expect(decision.action === "comment" && decision.repo).toBe("factory/repo");
  });

  it("comments on a factory-filed issue instead of chaining another", () => {
    const decision = filingDecision({
      report: failure(225),
      repos: REPOS,
      labels: ["bug", SELF_FILED_LABEL],
      filedIssue: null,
      ledger: emptyLedger(),
      now: NOW,
    });
    expect(decision.action).toBe("comment");
    expect(decision.action === "comment" && decision.issue).toBe(225);
    expect(decision.action === "comment" && decision.repo).toBe(REPO);
    expect(decision.ledger).toEqual(emptyLedger());
  });

  it("comments on a chained issue in the report's own repository", () => {
    const decision = filingDecision({
      report: failure(225, "target/repo"),
      repos: { factory: "factory/repo", target: "target/repo" },
      labels: [SELF_FILED_LABEL],
      filedIssue: null,
      ledger: emptyLedger(),
      now: NOW,
    });
    expect(decision.action === "comment" && decision.repo).toBe("target/repo");
  });

  it("keeps a report as a record once the day's budget is spent", () => {
    let ledger = emptyLedger();
    for (let index = 0; index < DAILY_ISSUE_BUDGET; index++) {
      ledger = admitReport(ledger, failure(index + 1), NOW).ledger;
    }
    const decision = filingDecision({
      report: failure(300),
      repos: REPOS,
      labels: [],
      filedIssue: null,
      ledger,
      now: NOW,
    });
    expect(decision.action).toBe("record");
    expect(decision.action === "record" && decision.reason).toBe("cap");
    expect(decision.ledger.kept.at(-1)?.key).toBe(`build:error:${REPO}#300/t01@${REV}`);
  });

  it("still files main:red from the reserved budget after the day is spent", () => {
    let ledger = emptyLedger();
    for (let index = 0; index < DAILY_ISSUE_BUDGET; index++) {
      ledger = admitReport(ledger, failure(index + 1), NOW).ledger;
    }
    const decision = filingDecision({
      report: mainRedReport(REPO),
      repos: REPOS,
      labels: [],
      filedIssue: null,
      ledger,
      now: NOW,
    });
    expect(decision.action).toBe("file");
    expect(decision.ledger.reserved).toBe(1);
  });
});
