/**
 * The filing object in workerd: `FilingAgent` (`src/filing/agent.ts`), the repository's plain
 * Durable Object against its real storage, and the one helper every step files through
 * (`src/filing/step.ts`) against the fake GitHub's live answers.
 *
 * The pure decisions are unit-tested in Node (`src/filing/decide.test.ts`); what is tested here is
 * the live object: the boards the sweep watches, the day's ledger and its cap, the key → issue
 * map, the pending open that makes an open safe on a step retry and with two callers, and the
 * helper's writes — the adoption of a marker match before every create, the new issue a closed
 * key's issue is replaced with, one `main:red` issue for several boards, the one marked comment a
 * repeat edits, the reopen of an issue closed as completed within a day, the day's note that waits
 * for its write, the issue lease that lets one of two callers comment, and a deleted issue's 410
 * read like a 404.
 */
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { filingAgent } from "../../agents.ts";
import type { PlanAgent } from "../../plan/agent.ts";
import {
  DEFAULT_CONFIG,
  deploymentCaps,
  type DeploymentCaps,
  type RepositoryConfig,
} from "../../environment.ts";
import type { FilingAgent, FilingAskInput } from "../../filing/agent.ts";
import { emptyLedger, ledgerDay } from "../../filing/budget.ts";
import {
  PENDING_NOTE_LEASE_MS,
  PENDING_OPEN_LEASE_MS,
  type FilingCaller,
} from "../../filing/decide.ts";
import { SELF_FILED_LABEL } from "../../filing/labels.ts";
import {
  buildFailureReport,
  mainRedReport,
  reportKey,
  stuckRunReport,
  type Report,
} from "../../filing/report.ts";
import { fileReport, type FilingStepInput, type FilingStepResult } from "../../filing/step.ts";
import { filedMarker } from "../../filing/text.ts";
import { appCredentials, connectApp, parseRepo } from "../../github.ts";
import { fakeGitHub } from "../fakes/github.ts";
import { reset, setupFakes, teardownFakes } from "../fakes/runs.ts";

const REPO = "oxc-project/oxc-factory";
const BOT = "oxc-factory[bot]";
const REV = "a".repeat(40);
const NOW = Date.UTC(2026, 0, 2, 3, 4, 5);
const TOMORROW = NOW + 24 * 60 * 60 * 1000;
const DAY_AFTER = TOMORROW + 24 * 60 * 60 * 1000;

/** A repository that asks the factory to file its finds: the default is off. */
const CONFIG: RepositoryConfig = {
  ...DEFAULT_CONFIG,
  agents: { ...DEFAULT_CONFIG.agents, self_filing: true },
};

/** The caller of one step of one run. */
const CALLER: FilingCaller = { run: "build-1-aaaaaaaa", step: "file-failure" };

/** The deployment's caps, from the Worker's own bindings. */
function caps(): DeploymentCaps {
  return deploymentCaps(env);
}

/** The repository's filing records, as a step reaches them. */
function filing(): DurableObjectStub<FilingAgent> {
  return filingAgent(env, REPO);
}

/** One caller, as a run and a step name it. */
function caller(run: string, step = "file-failure"): FilingCaller {
  return { run, step };
}

/** A build failure on issue `issue`, of the kind the scheduler files. */
function failure(issue: number): Report {
  const report = buildFailureReport({
    repo: REPO,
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

/** A stuck run on `t02` of issue #1, one of the reserved kinds. */
function stuck(run: string): Report {
  return stuckRunReport({ repo: REPO, issue: 1, task: "t02", run, agent: "build" });
}

/** What a step asks the object, with everything a plain open needs unless a test says otherwise. */
function ask(report: Report, overrides: Partial<FilingAskInput> = {}): FilingAskInput {
  return {
    report,
    config: CONFIG,
    caps: caps(),
    keyed: null,
    own: null,
    caller: CALLER,
    now: NOW,
    ...overrides,
  };
}

/** The issues the factory created in the fake, oldest first. */
function created(): readonly { method: string; url: string }[] {
  return fakeGitHub().requests.filter(
    (request) => request.method === "POST" && request.url.endsWith(`/${REPO}/issues`),
  );
}

/**
 * Runs `work` inside a Durable Object's context, where Octokit's I/O is allowed, with the App's
 * own client as a step connects it.
 */
async function asStep<T>(work: (github: Awaited<ReturnType<typeof connectApp>>) => Promise<T>) {
  const namespace = env.PLAN_AGENT as DurableObjectNamespace<PlanAgent>;
  const host = namespace.getByName(`${REPO}#filing`);
  return await runInDurableObject(host, async () => {
    const app = await connectApp(appCredentials(env), parseRepo(REPO));
    return await work(app);
  });
}

/** Files `input.report` the way a step does: through the helper, inside the step's context. */
async function file(
  input: Partial<FilingStepInput> & { report: Report },
): Promise<FilingStepResult> {
  return await asStep(
    async ({ github, botLogin, ownLogins }) =>
      await fileReport({
        env,
        github,
        botLogin,
        ownLogins,
        config: CONFIG,
        caps: caps(),
        caller: CALLER,
        now: NOW,
        ...input,
      }),
  );
}

describe("the filing object", () => {
  beforeAll(setupFakes);
  afterAll(teardownFakes);
  beforeEach(async () => {
    reset();
    const github = fakeGitHub().seedRepository({ owner: "oxc-project", repo: "oxc-factory" });
    github.seedPermission("maintainer", "admin");
    await runInDurableObject(filing(), async (_agent, state) => {
      await state.storage.deleteAll();
    });
  });

  it("keeps the boards the sweep watches, and forgets one that is removed", async () => {
    await filing().putBoard({ issue: 9, revision: 4, approved: REV });
    await filing().putBoard({ issue: 3, revision: 2, approved: REV });
    // A later advance puts the same board again, with its newer revision.
    await filing().putBoard({ issue: 9, revision: 5, approved: REV });
    expect(await filing().boards()).toEqual([
      { issue: 3, revision: 2, approved: REV },
      { issue: 9, revision: 5, approved: REV },
    ]);
    await filing().removeBoard(9);
    expect(await filing().board(9)).toBeNull();
    expect(await filing().boards()).toEqual([{ issue: 3, revision: 2, approved: REV }]);
    // Removing a board the sweep does not watch changes nothing.
    await filing().removeBoard(9);
    expect(await filing().boards()).toEqual([{ issue: 3, revision: 2, approved: REV }]);
  });

  it("opens one issue for a report, and spends the day's budget", async () => {
    const answer = await filing().decide(ask(failure(225)));
    expect(answer.decision?.action).toBe("open");
    expect(answer.decision?.ledger.normal).toBe(1);
    expect(answer.pending?.caller).toEqual(CALLER);
    expect((await filing().ledger()).normal).toBe(1);
  });

  it("comments once on the key's open issue, and files no second one", async () => {
    const report = failure(225);
    const key = reportKey(report);
    await filing().filed({ key, repo: REPO, issue: 12 });
    const keyed = { repo: REPO, issue: 12, open: true, closedReason: null, closedAt: null };
    const first = await filing().decide(ask(report, { keyed }));
    expect(first.decision?.action).toBe("comment");
    expect(first.decision?.action === "comment" && first.decision.issue).toBe(12);
    expect(first.decision?.ledger.normal).toBe(0);
    // The day's note waits for the step's write: `filed()` records it.
    expect((await filing().ledger()).noted).toEqual({});
    await filing().filed({ key, repo: REPO, issue: 12, noted: NOW });
    expect((await filing().ledger()).noted).toEqual({ [`${REPO}#12`]: ledgerDay(NOW) });
    const second = await filing().decide(ask(report, { keyed, now: NOW + 60_000 }));
    expect(second.decision?.action).toBe("record");
    expect(second.decision?.action === "record" && second.decision.reason).toBe("noted");
    expect(await filing().ledger()).toMatchObject({ normal: 0, reserved: 0 });
  });

  it("reopens an issue closed as completed within 24 hours, with its comment", async () => {
    const report = failure(225);
    const key = reportKey(report);
    await filing().filed({ key, repo: REPO, issue: 12 });
    const answer = await filing().decide(
      ask(report, {
        keyed: {
          repo: REPO,
          issue: 12,
          open: false,
          closedReason: "completed",
          closedAt: NOW - 60 * 60 * 1000,
        },
      }),
    );
    expect(answer.decision?.action).toBe("reopen");
    expect(answer.decision?.action === "reopen" && answer.decision.issue).toBe(12);
    expect(answer.decision?.ledger.normal).toBe(0);
  });

  it("keeps the day's cap: the 6th and 7th filings are reserved kinds, the 8th is refused", async () => {
    for (let index = 0; index < 5; index++) {
      expect((await filing().decide(ask(failure(index + 1)))).decision?.action).toBe("open");
    }
    expect((await filing().decide(ask(failure(6)))).decision?.action).toBe("record");
    expect((await filing().decide(ask(mainRedReport(REPO)))).decision?.action).toBe("open");
    expect((await filing().decide(ask(stuck("build-2")))).decision?.action).toBe("open");
    expect((await filing().decide(ask(stuck("build-3")))).decision?.action).toBe("record");
    const ledger = await filing().ledger();
    expect(ledger.normal).toBe(5);
    expect(ledger.reserved).toBe(2);
    expect(ledger.kept).toHaveLength(2);
    // Midnight UTC starts both budgets over, and keeps the day's records.
    const next = await filing().decide(ask(failure(7), { now: TOMORROW }));
    expect(next.decision?.action).toBe("open");
    expect(await filing().ledger()).toMatchObject({ normal: 1, reserved: 0, kept: ledger.kept });
  });

  it("spends nothing on a comment or a reopen, even with the day's budget spent", async () => {
    for (let index = 0; index < 5; index++) {
      await filing().decide(ask(failure(index + 1)));
    }
    const report = failure(300);
    const key = reportKey(report);
    await filing().filed({ key, repo: REPO, issue: 77 });
    const comment = await filing().decide(
      ask(report, {
        keyed: { repo: REPO, issue: 77, open: true, closedReason: null, closedAt: null },
      }),
    );
    expect(comment.decision?.action).toBe("comment");
    const reopen = await filing().decide(
      ask(failure(301), {
        keyed: {
          repo: REPO,
          issue: 78,
          open: false,
          closedReason: "completed",
          closedAt: NOW - 1000,
        },
      }),
    );
    expect(reopen.decision?.action).toBe("reopen");
    expect(await filing().ledger()).toMatchObject({ normal: 5, reserved: 0, kept: [] });
  });

  it("answers the same caller with the same open, without spending the budget again", async () => {
    const first = await filing().decide(ask(failure(225)));
    const second = await filing().decide(ask(failure(225)));
    expect(second.decision?.action).toBe("open");
    expect(second.decision?.action === "open" && second.decision.body).toBe(
      first.decision?.action === "open" ? first.decision.body : "",
    );
    expect((await filing().ledger()).normal).toBe(1);
  });

  it("tells another caller to wait while the open's lease holds, then lets it take the open", async () => {
    await filing().decide(ask(failure(225)));
    const other = caller("build-2-bbbbbbbb");
    const waiting = await filing().decide(ask(failure(225), { caller: other }));
    expect(waiting.decision?.action).toBe("wait");
    const taken = await filing().decide(
      ask(failure(225), { caller: other, now: NOW + PENDING_OPEN_LEASE_MS }),
    );
    expect(taken.decision?.action).toBe("open");
    expect(taken.pending?.caller).toEqual(other);
    expect((await filing().ledger()).normal).toBe(1);
  });

  it("gives one caller the open that replaces a closed issue, and tells the other to wait", async () => {
    const report = failure(225);
    const key = reportKey(report);
    await filing().filed({ key, repo: REPO, issue: 12 });
    const keyed = {
      repo: REPO,
      issue: 12,
      open: false,
      closedReason: "not-planned" as const,
      closedAt: NOW - 1000,
    };
    const first = await filing().decide(ask(report, { keyed }));
    expect(first.decision?.action).toBe("open");
    expect(first.pending?.caller).toEqual(CALLER);
    const other = caller("build-2-bbbbbbbb");
    const second = await filing().decide(ask(report, { keyed, caller: other }));
    expect(second.decision?.action).toBe("wait");
    expect(second.decision?.action === "wait" && second.decision.reason).toBe("pending");
    expect(second.pending?.caller).toEqual(CALLER);
    expect((await filing().ledger()).normal).toBe(1);
  });

  it("gives one caller the comment on the key's issue, and tells a second to wait", async () => {
    const report = failure(225);
    const key = reportKey(report);
    await filing().filed({ key, repo: REPO, issue: 12 });
    const keyed = { repo: REPO, issue: 12, open: true, closedReason: null, closedAt: null };
    const first = await filing().decide(ask(report, { keyed }));
    expect(first.decision?.action).toBe("comment");
    expect(first.note?.caller).toEqual(CALLER);
    const other = caller("build-2-bbbbbbbb");
    const second = await filing().decide(ask(report, { keyed, caller: other }));
    expect(second.decision?.action).toBe("wait");
    expect(second.decision?.action === "wait" && second.decision.reason).toBe("noting");
    // The wait keeps its report as a record, so it is never dropped.
    expect((await filing().ledger()).kept.map((one) => one.key)).toEqual([key]);
    // The first caller's retry is the same caller: it gets the comment again.
    const retry = await filing().decide(ask(report, { keyed, now: NOW + 60_000 }));
    expect(retry.decision?.action).toBe("comment");
    // Once its write is reported, the lease is gone and the day's note answers the second caller.
    await filing().filed({ key, repo: REPO, issue: 12, noted: NOW });
    const after = await filing().decide(ask(report, { keyed, caller: other }));
    expect(after.decision?.action).toBe("record");
  });

  it("lets a second caller comment once the first one's comment lease passed unreported", async () => {
    const report = failure(225);
    const key = reportKey(report);
    await filing().filed({ key, repo: REPO, issue: 12 });
    const keyed = { repo: REPO, issue: 12, open: true, closedReason: null, closedAt: null };
    await filing().decide(ask(report, { keyed }));
    const other = caller("build-2-bbbbbbbb");
    const taken = await filing().decide(
      ask(report, { keyed, caller: other, now: NOW + PENDING_NOTE_LEASE_MS }),
    );
    expect(taken.decision?.action).toBe("comment");
    expect(taken.note?.caller).toEqual(other);
  });

  it("records nothing and decides nothing with agents.self_filing off", async () => {
    const answer = await filing().decide(ask(failure(225), { config: DEFAULT_CONFIG }));
    expect(answer.decision).toBeNull();
    expect(await filing().ledger()).toEqual(emptyLedger());
  });
});

describe("the filing step", () => {
  beforeAll(setupFakes);
  afterAll(teardownFakes);
  beforeEach(async () => {
    reset();
    const github = fakeGitHub().seedRepository({ owner: "oxc-project", repo: "oxc-factory" });
    github.seedPermission("maintainer", "admin");
    await runInDurableObject(filing(), async (_agent, state) => {
      await state.storage.deleteAll();
    });
  });

  it("opens one issue, labelled and authored by the App, and reports its number back", async () => {
    const report = failure(225);
    const key = reportKey(report);
    const result = await file({ report });
    expect(result.decision?.action).toBe("open");
    expect(result.issue).not.toBeNull();
    const issue = fakeGitHub().issue(result.issue ?? 0);
    expect(issue?.user.login).toBe(BOT);
    expect(issue?.labels.map((label) => label.name)).toEqual([SELF_FILED_LABEL]);
    expect(issue?.body).toContain(filedMarker(key));
    expect((await filing().keyed(key))?.issue).toBe(result.issue);
    expect(created()).toHaveLength(1);
  });

  it("adopts the issue a lost record left behind, before it creates another", async () => {
    const report = failure(225);
    const key = reportKey(report);
    fakeGitHub().seedIssue({
      number: 40,
      title: "Factory: #225 t01 build failed (error)",
      body: filedMarker(key),
      labels: [SELF_FILED_LABEL],
      user: BOT,
    });
    const result = await file({ report });
    expect(result.decision?.action).toBe("open");
    expect(result.issue).toBe(40);
    expect(created()).toHaveLength(0);
    expect((await filing().keyed(key))?.issue).toBe(40);
    // The search is the App's own labelled issues, by creator, never a full-text one.
    expect(
      fakeGitHub().requests.some(
        (request) =>
          request.method === "GET" &&
          request.url.includes("/issues?") &&
          request.url.includes("creator="),
      ),
    ).toBe(true);
  });

  it("files a new issue when the key's issue closed as not planned, and maps the new one", async () => {
    const report = failure(225);
    const key = reportKey(report);
    fakeGitHub().seedIssue({
      number: 43,
      title: "Factory: #225 t01 build failed (error)",
      body: filedMarker(key),
      labels: [SELF_FILED_LABEL],
      user: BOT,
      state: "closed",
      stateReason: "not_planned",
      closedAt: new Date(NOW - 60 * 60 * 1000).toISOString(),
    });
    await filing().filed({ key, repo: REPO, issue: 43 });
    const result = await file({ report });
    expect(result.decision?.action).toBe("open");
    expect(result.issue).not.toBe(43);
    expect(created()).toHaveLength(1);
    // The closed issue stays as it was, and the map points at the new one.
    expect(fakeGitHub().issue(43)?.state).toBe("closed");
    expect(fakeGitHub().issue(43)?.comments).toHaveLength(0);
    expect((await filing().keyed(key))?.issue).toBe(result.issue);
  });

  it("files a new issue when the key's issue closed more than 24 hours ago", async () => {
    const report = failure(225);
    const key = reportKey(report);
    fakeGitHub().seedIssue({
      number: 44,
      title: "Factory: #225 t01 build failed (error)",
      body: filedMarker(key),
      labels: [SELF_FILED_LABEL],
      user: BOT,
      state: "closed",
      stateReason: "completed",
      closedAt: new Date(NOW - 2 * 24 * 60 * 60 * 1000).toISOString(),
    });
    await filing().filed({ key, repo: REPO, issue: 44 });
    const result = await file({ report });
    expect(result.decision?.action).toBe("open");
    expect(result.issue).not.toBe(44);
    expect(created()).toHaveLength(1);
    expect(fakeGitHub().issue(44)?.state).toBe("closed");
    expect((await filing().keyed(key))?.issue).toBe(result.issue);
  });

  it("matches nothing on an issue a person wrote, even with the label and the marker", async () => {
    const report = failure(225);
    const key = reportKey(report);
    fakeGitHub().seedIssue({
      number: 41,
      title: "Not the factory's",
      body: filedMarker(key),
      labels: [SELF_FILED_LABEL],
      user: "maintainer",
    });
    const result = await file({ report });
    expect(result.decision?.action).toBe("open");
    expect(result.issue).not.toBe(41);
    expect(created()).toHaveLength(1);
  });

  it("edits the one marked comment a repeat goes in, and never adds a second", async () => {
    const report = failure(225);
    const key = reportKey(report);
    const first = await file({ report });
    expect(first.decision?.action).toBe("open");
    const second = await file({ report, now: TOMORROW });
    expect(second.decision?.action).toBe("comment");
    expect(second.issue).toBe(first.issue);
    const third = await file({ report, now: DAY_AFTER });
    expect(third.decision?.action).toBe("comment");
    const comments = fakeGitHub().issue(first.issue ?? 0)?.comments ?? [];
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body.startsWith(`<!-- oxc-factory:self-filed-comment key-hash=`)).toBe(
      true,
    );
    expect(comments[0]?.body.split("\n").filter((line) => line.startsWith("- "))).toHaveLength(2);
    expect(created()).toHaveLength(1);
    expect((await filing().keyed(key))?.issue).toBe(first.issue);
  });

  it("files one main:red issue for several boards failing on the same red main", async () => {
    const report = mainRedReport(REPO);
    const first = await file({ report, caller: caller("advance-1", "file-main") });
    expect(first.decision?.action).toBe("open");
    const comment = await file({ report, caller: caller("advance-2", "file-main") });
    expect(comment.decision?.action).toBe("comment");
    expect(comment.issue).toBe(first.issue);
    const record = await file({ report, caller: caller("advance-3", "file-main") });
    expect(record.decision?.action).toBe("record");
    expect(created()).toHaveLength(1);
    expect((await filing().keyed(reportKey(report)))?.issue).toBe(first.issue);
  });

  it("reopens the key's issue when it closed as completed within a day, with the comment", async () => {
    const report = failure(225);
    const key = reportKey(report);
    fakeGitHub().seedIssue({
      number: 42,
      title: "Factory: #225 t01 build failed (error)",
      body: filedMarker(key),
      labels: [SELF_FILED_LABEL],
      user: BOT,
      state: "closed",
      closedAt: new Date(NOW - 60 * 60 * 1000).toISOString(),
    });
    await filing().filed({ key, repo: REPO, issue: 42 });
    const result = await file({ report });
    expect(result.decision?.action).toBe("reopen");
    expect(result.issue).toBe(42);
    const issue = fakeGitHub().issue(42);
    expect(issue?.state).toBe("open");
    expect(issue?.comments).toHaveLength(1);
    expect(created()).toHaveLength(0);
  });

  it("notes a comment only after its write, and comments again when that write failed", async () => {
    const report = failure(225);
    const key = reportKey(report);
    fakeGitHub().seedIssue({
      number: 45,
      title: "Factory: #225 t01 build failed (error)",
      body: filedMarker(key),
      labels: [SELF_FILED_LABEL],
      user: BOT,
    });
    await filing().filed({ key, repo: REPO, issue: 45 });
    // The first comment write fails, as a step whose write failed leaves it.
    fakeGitHub().failNext("POST", `/${REPO}/issues/45/comments`);
    await expect(file({ report })).rejects.toThrow();
    expect((await filing().ledger()).noted).toEqual({});
    expect(fakeGitHub().issue(45)?.comments).toHaveLength(0);
    const retry = await file({ report });
    expect(retry.decision?.action).toBe("comment");
    expect(retry.issue).toBe(45);
    expect(fakeGitHub().issue(45)?.comments).toHaveLength(1);
    expect((await filing().ledger()).noted).toEqual({ [`${REPO}#45`]: ledgerDay(NOW) });
    expect(created()).toHaveLength(0);
  });

  it("files a new issue when the key's issue was deleted (410), as for a 404", async () => {
    const report = failure(225);
    const key = reportKey(report);
    fakeGitHub().seedIssue({
      number: 46,
      title: "Factory: #225 t01 build failed (error)",
      body: filedMarker(key),
      labels: [SELF_FILED_LABEL],
      user: BOT,
      state: "closed",
    });
    await filing().filed({ key, repo: REPO, issue: 46 });
    fakeGitHub().failNext("GET", `/${REPO}/issues/46`, 410);
    const result = await file({ report });
    expect(result.decision?.action).toBe("open");
    expect(result.issue).not.toBe(46);
    expect(created()).toHaveLength(1);
    expect((await filing().keyed(key))?.issue).toBe(result.issue);
  });

  it("goes on without the report's own issue when it was deleted (410)", async () => {
    const report = failure(225);
    fakeGitHub().failNext("GET", `/${REPO}/issues/225`, 410);
    const result = await file({ report });
    expect(result.decision?.action).toBe("open");
    expect(created()).toHaveLength(1);
  });

  it("files nothing at all when the repository has agents.self_filing off", async () => {
    const result = await file({ report: failure(225), config: DEFAULT_CONFIG });
    expect(result.decision).toBeNull();
    expect(result.issue).toBeNull();
    expect(created()).toHaveLength(0);
    expect(await filing().ledger()).toEqual(emptyLedger());
  });
});
