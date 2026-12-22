/**
 * The filing object in workerd: `FilingAgent` (`src/filing/agent.ts`), the repository's plain
 * Durable Object against its real storage, and the one helper every step files through
 * (`src/filing/step.ts`) against the fake GitHub's live answers.
 *
 * The pure decisions are unit-tested in Node (`src/filing/decide.test.ts`); what is tested here is
 * the live object: the boards the sweep watches, the day's ledger with no cap, the key → issue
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
import type { FailureWhy } from "../../build/progress.ts";
import type { PlanAgent } from "../../plan/agent.ts";
import { DEFAULT_CONFIG, type RepositoryConfig } from "../../environment.ts";
import type { FilingAgent, FilingAskInput } from "../../filing/agent.ts";
import { ledgerDay } from "../../filing/budget.ts";
import {
  PENDING_NOTE_LEASE_MS,
  PENDING_OPEN_LEASE_MS,
  type FilingCaller,
} from "../../filing/decide.ts";
import { SELF_FILED_LABEL } from "../../filing/labels.ts";
import {
  FAILED_RUN_EVENT,
  buildFailureReport,
  firstCheckReport,
  incompleteReviewReport,
  mainRedReport,
  planFailureReport,
  repeatErrorReport,
  repeatKey,
  reportKey,
  reportRun,
  stuckRunReport,
  unansweredCommandReport,
  type Report,
} from "../../filing/report.ts";
import { fileReport, type FilingStepInput, type FilingStepResult } from "../../filing/step.ts";
import { GROUP_WINDOW_MS } from "../../filing/group.ts";
import { MAX_GROUP_BODY_CHARS, filedMarker } from "../../filing/text.ts";
import { appCredentials, connectApp, parseRepo } from "../../github.ts";
import { fakeGitHub } from "../fakes/github.ts";
import { reset, setupFakes, teardownFakes } from "../fakes/runs.ts";

const REPO = "oxc-project/oxc-factory";
/** A repository a run worked on: the switch decides what the factory writes there. */
const TARGET = "oxc-project/oxc";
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

/** The failure most tests file: one cause, whatever the issue. */
const VERIFY_ERROR: FailureWhy = { kind: "error", step: "verify", timeout: false };

/** The caller of one step of one run. */
const CALLER: FilingCaller = { run: "build-1-aaaaaaaa", step: "file-failure" };

/** The repository's filing records, as a step reaches them. */
function filing(): DurableObjectStub<FilingAgent> {
  return filingAgent(env, REPO);
}

/** One caller, as a run and a step name it. */
function caller(run: string, step = "file-failure"): FilingCaller {
  return { run, step };
}

/** A build failure on issue `issue`, of the kind the scheduler files: an error in `verify`. */
function failure(issue: number, why: FailureWhy = VERIFY_ERROR): Report {
  const report = buildFailureReport({
    repo: REPO,
    issue,
    task: "t01",
    rev: REV,
    run: `build-${issue}-aaaaaaaa`,
    why,
    base: null,
  });
  if (report === null) throw new Error("expected a report");
  return report;
}

/** A stuck run on `t02` of issue #1. */
function stuck(run: string): Report {
  return stuckRunReport({ repo: REPO, issue: 1, task: "t02", run, agent: "build" });
}

/** What a step asks the object, with everything a plain open needs unless a test says otherwise. */
function ask(report: Report, overrides: Partial<FilingAskInput> = {}): FilingAskInput {
  return {
    report,
    config: CONFIG,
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

/** Every write the factory made to `repo`: what it creates, edits or deletes there. */
function writesTo(repo: string): readonly { method: string; url: string }[] {
  return fakeGitHub().requests.filter(
    (request) =>
      ["POST", "PATCH", "PUT", "DELETE"].includes(request.method) &&
      request.url.includes(`/repos/${repo}/`),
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

  it("opens one issue for a report, and records the pending open", async () => {
    const answer = await filing().decide(ask(failure(225)));
    expect(answer.decision?.action).toBe("open");
    expect(answer.pending?.caller).toEqual(CALLER);
    expect(await filing().ledger()).toEqual({ day: ledgerDay(NOW), noted: {} });
  });

  it("comments once on the key's open issue, and files no second one", async () => {
    const report = failure(225);
    const key = reportKey(report);
    await filing().filed({ key, repo: REPO, issue: 12 });
    const keyed = { repo: REPO, issue: 12, open: true, closedReason: null, closedAt: null };
    const first = await filing().decide(ask(report, { keyed }));
    expect(first.decision?.action).toBe("comment");
    expect(first.decision?.action === "comment" && first.decision.issue).toBe(12);
    // The day's note waits for the step's write: `filed()` records it.
    expect((await filing().ledger()).noted).toEqual({});
    await filing().filed({ key, repo: REPO, issue: 12, noted: NOW });
    expect((await filing().ledger()).noted).toEqual({ [`${REPO}#12`]: ledgerDay(NOW) });
    const second = await filing().decide(ask(report, { keyed, now: NOW + 60_000 }));
    expect(second.decision?.action).toBe("record");
    expect(second.decision?.action === "record" && second.decision.reason).toBe("noted");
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
  });

  it("sets no daily cap: every new cause of any kind opens its own issue", async () => {
    const steps = ["verify", "implement", "prepare", "pull-request", "record", "self-review"];
    for (const [index, step] of steps.entries()) {
      const report = failure(index + 1, { kind: "error", step, timeout: false });
      const answer = await filing().decide(ask(report, { caller: caller(`build-${index}`) }));
      expect(answer.decision?.action).toBe("open");
    }
    expect((await filing().decide(ask(mainRedReport(REPO)))).decision?.action).toBe("open");
    expect((await filing().decide(ask(stuck("build-2")))).decision?.action).toBe("open");
    expect(await filing().ledger()).toEqual({ day: ledgerDay(NOW), noted: {} });
  });

  it("joins a report of the same cause to the cause's group instead of opening another", async () => {
    const first = await filing().decide(ask(failure(1)));
    expect(first.decision?.action).toBe("open");
    // A second run's report while the first is still opening: it waits in the group, no issue.
    const second = await filing().decide(ask(failure(2), { caller: caller("build-2-bbbbbbbb") }));
    expect(second.decision).toMatchObject({ action: "join", issue: null, sync: false });
    const group = first.decision?.action === "open" ? first.decision.group : undefined;
    expect(group).toBeDefined();
    // The open reports its issue: the waiting member maps to it, and its body lists one of two.
    const filed = await filing().filed({
      key: reportKey(failure(1)),
      repo: REPO,
      issue: 31,
      group,
      caller: CALLER,
      now: NOW,
    });
    expect(filed).toEqual({ resync: true });
    expect((await filing().keyed(reportKey(failure(2))))?.issue).toBe(31);
    const stored = await filing().group(group!.cause);
    expect(stored).toMatchObject({ issue: 31, count: 2, shown: 1, waiting: [] });
    expect(stored?.lease?.caller).toEqual(CALLER);
  });

  it("reads a ledger stored under the old day's cap as its day and notes alone", async () => {
    await runInDurableObject(filing(), async (_agent, state) => {
      await state.storage.put("ledger", {
        day: ledgerDay(NOW),
        normal: 5,
        reserved: 2,
        noted: { [`${REPO}#12`]: ledgerDay(NOW) },
        kept: [{ key: "k", kind: "main", title: "t", at: NOW }],
      });
    });
    expect(await filing().ledger()).toEqual({
      day: ledgerDay(NOW),
      noted: { [`${REPO}#12`]: ledgerDay(NOW) },
    });
    expect((await filing().decide(ask(failure(6)))).decision?.action).toBe("open");
    expect(await filing().ledger()).toEqual({
      day: ledgerDay(NOW),
      noted: { [`${REPO}#12`]: ledgerDay(NOW) },
    });
  });

  it("answers the same caller with the same open", async () => {
    const first = await filing().decide(ask(failure(225)));
    const second = await filing().decide(ask(failure(225)));
    expect(second.decision?.action).toBe("open");
    expect(second.decision?.action === "open" && second.decision.body).toBe(
      first.decision?.action === "open" ? first.decision.body : "",
    );
    expect(second.pending).toEqual(first.pending);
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

  it("decides a factory kind with agents.self_filing off, and nothing for the three it gates", async () => {
    // A build's own failure is the factory's, so the switch does not cover it.
    const answer = await filing().decide(ask(failure(225), { config: DEFAULT_CONFIG }));
    expect(answer.decision?.action).toBe("open");
    expect(answer.pending?.caller).toEqual(CALLER);
    expect(await filing().ledger()).toEqual({ day: ledgerDay(NOW), noted: {} });
    // A red main opens in the repository itself, so the switch still covers it.
    const main = await filing().decide(ask(mainRedReport(REPO), { config: DEFAULT_CONFIG }));
    expect(main.decision).toBeNull();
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

  it("lists two builds of one cause in one issue: two rows, and no comment", async () => {
    const first = await file({ report: failure(225) });
    expect(first.decision?.action).toBe("open");
    const second = await file({ report: failure(226), caller: caller("build-226-bbbbbbbb") });
    expect(second.decision).toMatchObject({ action: "join", issue: first.issue, sync: true });
    expect(second.issue).toBe(first.issue);
    expect(created()).toHaveLength(1);
    const issue = fakeGitHub().issue(first.issue ?? 0);
    expect(issue?.comments).toHaveLength(0);
    expect(issue?.title).toBe("Factory: several builds failed (error)");
    expect(issue?.body).toContain("Runs (2):");
    expect(issue?.body).toContain("build-225-aaaaaaaa");
    expect(issue?.body).toContain("build-226-aaaaaaaa");
    // Each member's own key maps to the issue, so its repeat is that key's, once a day.
    expect((await filing().keyed(reportKey(failure(226))))?.issue).toBe(first.issue);
    const repeat = await file({
      report: failure(226),
      caller: caller("build-226-cccccccc"),
      now: NOW + 60_000,
    });
    expect(repeat.decision?.action).toBe("comment");
    expect(created()).toHaveLength(1);
  });

  it("answers a join whose edit failed with the join again on the step's retry", async () => {
    const first = await file({ report: failure(225) });
    const other = caller("build-226-bbbbbbbb");
    fakeGitHub().failNext("PATCH", `/${REPO}/issues/${first.issue}`);
    await expect(file({ report: failure(226), caller: other })).rejects.toThrow();
    const retry = await file({ report: failure(226), caller: other });
    expect(retry.decision?.action).toBe("join");
    const issue = fakeGitHub().issue(first.issue ?? 0);
    expect(issue?.comments).toHaveLength(0);
    expect(issue?.body).toContain("Runs (2):");
  });

  it("opens a second issue for a build that failed of another cause", async () => {
    const first = await file({ report: failure(225) });
    const second = await file({
      report: failure(226, { kind: "sandbox-lost" }),
      caller: caller("build-226-bbbbbbbb"),
    });
    expect(second.decision?.action).toBe("open");
    expect(second.issue).not.toBe(first.issue);
    expect(created()).toHaveLength(2);
  });

  it("opens a new issue once the cause's group had no new member for its window", async () => {
    const first = await file({ report: failure(225) });
    const later = await file({
      report: failure(226),
      caller: caller("build-226-bbbbbbbb"),
      now: NOW + GROUP_WINDOW_MS + 1,
    });
    expect(later.decision?.action).toBe("open");
    expect(later.issue).not.toBe(first.issue);
    expect(created()).toHaveLength(2);
    expect(fakeGitHub().issue(first.issue ?? 0)?.body).toContain("Runs (1):");
  });

  it("opens a new issue once the cause's group's issue was closed", async () => {
    const first = await file({ report: failure(225) });
    const closed = fakeGitHub().issue(first.issue ?? 0)!;
    closed.state = "closed";
    closed.stateReason = "not_planned";
    closed.closedAt = new Date(NOW - 1000).toISOString();
    const later = await file({ report: failure(226), caller: caller("build-226-bbbbbbbb") });
    expect(later.decision?.action).toBe("open");
    expect(created()).toHaveLength(2);
  });

  it("files two reports of one cause that arrive at once as one issue listing both", async () => {
    const [one, two] = await Promise.all([
      file({ report: failure(225) }),
      file({ report: failure(226), caller: caller("build-226-bbbbbbbb") }),
    ]);
    expect(created()).toHaveLength(1);
    expect(new Set([one.decision?.action, two.decision?.action])).toEqual(
      new Set(["join", "open"]),
    );
    const number = one.decision?.action === "open" ? one.issue : two.issue;
    const issue = fakeGitHub().issue(number ?? 0);
    expect(issue?.body).toContain("Runs (2):");
    expect(issue?.comments).toHaveLength(0);
    for (const report of [failure(225), failure(226)]) {
      expect((await filing().keyed(reportKey(report)))?.issue).toBe(number);
    }
  });

  it("lists a report that joined while the issue was being opened, once it is", async () => {
    // The first caller is told to open, and has not created the issue yet.
    const opening = await filing().decide(ask(failure(225)));
    expect(opening.decision?.action).toBe("open");
    const waiting = await file({ report: failure(226), caller: caller("build-226-bbbbbbbb") });
    expect(waiting.decision).toMatchObject({ action: "join", issue: null });
    expect(created()).toHaveLength(0);
    // The first caller's step goes on: one issue, listing both.
    const opened = await file({ report: failure(225) });
    expect(opened.decision?.action).toBe("open");
    expect(created()).toHaveLength(1);
    expect(fakeGitHub().issue(opened.issue ?? 0)?.body).toContain("Runs (2):");
    expect((await filing().keyed(reportKey(failure(226))))?.issue).toBe(opened.issue);
  });

  it("files a build failure in the factory's own repository with agents.self_filing off", async () => {
    const result = await file({ report: failure(225), config: DEFAULT_CONFIG });
    expect(result.decision?.action).toBe("open");
    expect(result.issue).not.toBeNull();
    expect(created()).toHaveLength(1);
    expect(
      fakeGitHub()
        .issue(result.issue ?? 0)
        ?.labels.map((label) => label.name),
    ).toEqual([SELF_FILED_LABEL]);
  });
});

describe("the filing step with self filing off", () => {
  beforeAll(setupFakes);
  afterAll(teardownFakes);
  beforeEach(async () => {
    reset();
    // The factory's own repository, which the App is installed on, and one a run worked on.
    fakeGitHub().seedRepository({ owner: "oxc-project", repo: "oxc-factory" });
    fakeGitHub().seedInstalledRepository(TARGET);
    for (const repo of [REPO, TARGET]) {
      await runInDurableObject(filingAgent(env, repo), async (_agent, state) => {
        await state.storage.deleteAll();
      });
    }
  });

  /** A build failure on `issue` of the repository the run worked on. */
  function buildOnTarget(issue: number): Report {
    const report = buildFailureReport({
      repo: TARGET,
      issue,
      task: "t01",
      rev: REV,
      run: `build-${issue}-aaaaaaaa`,
      why: VERIFY_ERROR,
      base: null,
    });
    if (report === null) throw new Error("expected a report");
    return report;
  }

  it("files each of the factory's own five kinds in the factory's own repository", async () => {
    const reports: Report[] = [
      buildOnTarget(225),
      planFailureReport({
        repo: TARGET,
        issue: 225,
        rev: REV,
        run: "plan-225-aaaaaaaa",
        cause: { step: "questions", timedOut: false },
      })!,
      incompleteReviewReport({
        repo: TARGET,
        pr: 123,
        rev: REV,
        run: "review-123-aaaaaaaa",
        why: "sandbox",
      }),
      stuckRunReport({
        repo: TARGET,
        issue: 225,
        task: "t01",
        run: "build-225-bbbbbbbb",
        agent: "build",
      }),
      unansweredCommandReport({
        repo: TARGET,
        issue: 225,
        comment: 9,
        run: "review-225-aaaaaaaa",
      }),
    ];

    const issues: (number | null)[] = [];
    for (const report of reports) {
      const result = await file({ report, config: DEFAULT_CONFIG });
      expect(result.decision?.action).toBe("open");
      issues.push(result.issue);
    }

    // One issue each, created in the factory's own repository, and no write to the other.
    expect(issues.every((issue) => issue !== null)).toBe(true);
    expect(created()).toHaveLength(reports.length);
    expect(writesTo(TARGET)).toEqual([]);
    // The issue is about the other repository, so its text names that issue in code.
    const body = fakeGitHub().issue(issues[0] ?? 0)?.body ?? "";
    expect(body).toContain("`oxc-project/oxc#225`");
    expect(body).not.toMatch(/(?<![\w/])#225/);
  });

  it("files here for a plan failure on the issue the factory opened in the other repository", async () => {
    const report = planFailureReport({
      repo: TARGET,
      issue: 225,
      rev: REV,
      run: "plan-225-aaaaaaaa",
      cause: { step: "questions", timedOut: false },
    })!;
    const key = reportKey(report);
    // The week's issue in the other repository: the App's own and labelled, with an earlier
    // failure's comment on it, which the filing object recorded for the key.
    fakeGitHub().seedIssue({
      number: 225,
      title: "The week's dependency upgrade",
      body: "Upgrade the dependencies.",
      labels: [SELF_FILED_LABEL],
      user: BOT,
    });
    await filingAgent(env, TARGET).filed({ key, repo: TARGET, issue: 225 });

    const result = await file({ report, config: DEFAULT_CONFIG });

    expect(result.decision?.action).toBe("open");
    expect(created()).toHaveLength(1);
    expect(fakeGitHub().issue(result.issue ?? 0)?.title).toBe(
      "Factory: `oxc-project/oxc#225` plan run failed (planner)",
    );
    // The key maps to the new issue now, in the factory's own repository.
    expect(await filingAgent(env, TARGET).keyed(key)).toMatchObject({
      repo: REPO,
      issue: result.issue,
    });
    expect(writesTo(TARGET)).toEqual([]);
  });
});

describe("the filing step's stored runs", () => {
  beforeAll(setupFakes);
  afterAll(teardownFakes);
  beforeEach(async () => {
    reset();
    fakeGitHub().seedRepository({ owner: "oxc-project", repo: "oxc-factory" });
    fakeGitHub().seedInstalledRepository(TARGET);
    for (const repo of [REPO, TARGET]) {
      await runInDurableObject(filingAgent(env, repo), async (_agent, state) => {
        await state.storage.deleteAll();
      });
    }
  });

  /** A build failure on `issue` of the repository the run worked on. */
  function buildOnTarget(issue: number): Report {
    const report = buildFailureReport({
      repo: TARGET,
      issue,
      task: "t01",
      rev: REV,
      run: `build-${issue}-aaaaaaaa`,
      why: VERIFY_ERROR,
      base: null,
    });
    if (report === null) throw new Error("expected a report");
    return report;
  }

  /** A repeating error of the triage agent's `failed-run`, with three runs. */
  function failedRuns(): Report {
    return repeatErrorReport({
      repo: REPO,
      agent: "triage",
      event: FAILED_RUN_EVENT,
      runs: [
        { run: "triage-1-aaaaaaaa", started: NOW - 3000, events: ["model-http-500"] },
        { run: "triage-2-bbbbbbbb", started: NOW - 2000 },
        { run: "triage-3-cccccccc", started: NOW - 1000 },
      ],
    });
  }

  it("stores a report's run in the factory's own object, even when it joins a group", async () => {
    const first = await file({ report: buildOnTarget(225), config: DEFAULT_CONFIG });
    expect(first.decision?.action).toBe("open");
    const second = await file({
      report: buildOnTarget(226),
      caller: caller("build-226-bbbbbbbb"),
      config: DEFAULT_CONFIG,
    });
    expect(second.decision).toMatchObject({ action: "join", issue: first.issue });
    // One entry each, in the factory's own filing object, whatever repository the report is about.
    expect((await filingAgent(env, REPO).storedRuns(NOW)).map((one) => one.run)).toEqual([
      "build-225-aaaaaaaa",
      "build-226-aaaaaaaa",
    ]);
    expect(await filingAgent(env, TARGET).storedRuns(NOW)).toEqual([]);
  });

  it("stores the run of each of today's kinds, whatever it decides", async () => {
    const reports: Report[] = [
      buildOnTarget(225),
      planFailureReport({
        repo: TARGET,
        issue: 226,
        rev: REV,
        run: "plan-226-aaaaaaaa",
        cause: { step: "questions", timedOut: false },
      })!,
      incompleteReviewReport({
        repo: TARGET,
        pr: 123,
        rev: REV,
        run: "review-123-aaaaaaaa",
        why: "sandbox",
      }),
      stuckRunReport({
        repo: TARGET,
        issue: 227,
        task: "t01",
        run: "build-227-bbbbbbbb",
        agent: "build",
      }),
      unansweredCommandReport({ repo: TARGET, issue: 228, comment: 9, run: "review-228-aaaaaaaa" }),
    ];
    for (const report of reports) {
      const result = await file({
        report,
        config: DEFAULT_CONFIG,
        caller: caller(`run-${reportRun(report) ?? "none"}`),
      });
      expect(result.decision).not.toBeNull();
    }
    expect((await filingAgent(env, REPO).storedRuns(NOW)).map((one) => one.run).sort()).toEqual(
      reports.map((report) => reportRun(report) ?? "").sort(),
    );
  });

  it("stores the run of a report that writes nothing, and forgets an old one", async () => {
    const report = buildOnTarget(225);
    const key = reportKey(report);
    fakeGitHub().seedIssue({
      number: 50,
      title: "Factory: `oxc-project/oxc#225` t01 build failed (error)",
      body: filedMarker(key),
      labels: [SELF_FILED_LABEL],
      user: BOT,
    });
    // The key's record lives in the object of the repository the report is about, as for every
    // report: the run is the one thing stored in the factory's own object.
    await filingAgent(env, TARGET).filed({ key, repo: REPO, issue: 50, noted: NOW });
    const result = await file({ report, config: DEFAULT_CONFIG });
    expect(result.decision?.action).toBe("record");
    expect((await filingAgent(env, REPO).storedRuns(NOW)).map((one) => one.run)).toEqual([
      reportRun(report),
    ]);
    // An entry older than the object keeps is dropped as it is read.
    await filingAgent(env, REPO).storeRun("build-9-aaaaaaaa", NOW - 15 * 24 * 60 * 60 * 1000);
    expect((await filingAgent(env, REPO).storedRuns(NOW)).map((one) => one.run)).toEqual([
      reportRun(report),
    ]);
  });

  it("files a log report with the switch off, once, and stores no run", async () => {
    const report = failedRuns();
    const result = await file({ report, config: DEFAULT_CONFIG });
    expect(result.decision?.action).toBe("open");
    expect(created()).toHaveLength(1);
    const issue = fakeGitHub().issue(result.issue ?? 0);
    expect(issue?.body).toContain("triage-1-aaaaaaaa");
    expect(issue?.body).toContain("errors `model-http-500`");
    // While the key's issue is open a later check writes nothing at all.
    const again = await file({ report, config: DEFAULT_CONFIG, now: NOW + 60_000 });
    expect(again.decision?.action).toBe("record");
    expect(created()).toHaveLength(1);
    // The logs' kinds never store a run: a stored one would hide the runs a check counts.
    expect(await filingAgent(env, REPO).storedRuns(NOW)).toEqual([]);
  });

  it("maps every error of the first check to its issue, and records the first check", async () => {
    const errors = Array.from({ length: 31 }, (_, index) => ({
      agent: "build" as const,
      event: `error-${index}`,
      runs: [{ run: `build-${index}-aaaaaaaa`, started: NOW - 1000 }],
    }));
    const report = firstCheckReport({ repo: REPO, errors });
    const result = await file({ report, config: DEFAULT_CONFIG });
    expect(result.decision?.action).toBe("open");
    for (const error of errors) {
      expect((await filingAgent(env, REPO).keyed(repeatKey(error.agent, error.event)))?.issue).toBe(
        result.issue,
      );
    }
    expect(await filingAgent(env, REPO).firstCheck()).toBe(result.issue);
    const body = fakeGitHub().issue(result.issue ?? 0)?.body ?? "";
    expect(body).toContain("- …and 1 more error.");
    expect(body.length).toBeLessThanOrEqual(MAX_GROUP_BODY_CHARS);
    // The record ends the first check: a second one writes nothing.
    const again = await file({ report, config: DEFAULT_CONFIG, now: NOW + 60_000 });
    expect(again.decision?.action).toBe("record");
    expect(created()).toHaveLength(1);
  });
});
