import { SELF } from "cloudflare:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { factory, fastRetries, find, triage } from "./drive.ts";
import { BOT } from "./fakes/github.ts";

fastRetries();

describe("other people's pull requests", () => {
  it("are reviewed on each commit and merged only on /merge", async () => {
    const f = await factory();
    const finding = {
      path: "src/a.ts",
      line: 2,
      severity: "warning",
      title: "Off by one",
      body: "cc @all",
    };
    f.world.reports.review = [
      { assessment: "Read it.", findings: [finding, { ...finding, line: 99 }] },
    ];
    const number = f.github.pull("Improve it", "stranger");
    await f.settle();
    expect(f.github.reviews).toHaveLength(1);
    expect(f.github.reviews[0]!.comments).toMatchObject([{ path: "src/a.ts", line: 2 }]);
    expect(f.github.reviews[0]!.body).toContain("src/a.ts:99");
    expect(JSON.stringify(f.github.reviews)).not.toContain("@all");
    expect(f.github.pulls.get(number)?.merged).toBe(false);

    f.github.push(number, "their-2");
    await f.settle();
    expect(f.github.reviews).toHaveLength(2);
    f.github.comment(number, "ann", "/merge");
    await f.settle();
    expect(f.github.pulls.get(number)?.merged).toBe(true);
  });
  it("lose the /merge when the author pushes after it", async () => {
    const f = await factory();
    const number = f.github.pull("Improve it", "stranger");
    f.github.defaultCi = "pending";
    f.github.comment(number, "ann", "/merge their-1");
    expect(find(await f.settle(), `pr-${number}`).data.mergeRequest?.head).toBe("their-1");
    f.github.push(number, "sneaky");
    f.github.defaultCi = "success";
    await f.settle();
    expect(f.github.pulls.get(number)?.merged).toBe(false);
  });
  it("do not merge a commit pushed between the maintainer's look and the next pass", async () => {
    const f = await factory();
    const number = f.github.pull("Improve it", "stranger");
    await f.settle();
    f.github.comment(number, "ann", "/merge");
    f.github.push(number, "sneaky");
    await f.settle();
    expect(f.github.pulls.get(number)?.merged).toBe(false);
    expect(f.github.comments.at(-1)?.body).toContain("`/merge sneaky`");
  });
  it("do not merge into a branch the author chose after /merge", async () => {
    const f = await factory();
    const number = f.github.pull("Improve it", "stranger");
    f.github.defaultCi = "pending";
    f.github.comment(number, "ann", "/merge their-1");
    await f.settle();
    f.github.pulls.get(number)!.base.ref = "release";
    f.github.defaultCi = "success";
    await f.settle();
    expect(f.github.pulls.get(number)?.merged).toBe(false);
  });
  it("get a second, security-only pass when the risk is high", async () => {
    const f = await factory();
    f.github.changed = [{ filename: "package.json", changes: 1, patch: "" }];
    f.github.pull("Add a dependency", "stranger");
    await f.settle();
    expect(
      f.world.prompts.some((p) => p.agent === "review" && p.text.includes("only for security")),
    ).toBe(true);
    expect(f.github.reviews).toHaveLength(1);
  });
});

describe("conflicts", () => {
  it("are resolved with a merge commit on the factory's own branch", async () => {
    const f = await factory({ level: 2 });
    const number = f.github.issue("It crashes");
    const before = find(await f.settle(), `task-${number}-1`);
    const pull = f.github.pulls.get(before.data.pr!)!;
    pull.mergeable = false;
    f.world.reports.rebase = [{ summary: "Kept both." }];
    f.sandbox
      .on(/^git diff --name-only -z --diff-filter=U/, { out: "src/a.ts\0test/a.test.ts\0" })
      .on(/^git grep/, { code: 1 })
      .on(/^git merge-tree/, { code: 1, out: `${"c".repeat(40)}\n` });
    f.github.comment(before.data.pr!, "someone", "it conflicts");
    const end = await f.settle();
    const after = find(end, `task-${number}-1`);
    expect(f.github.commits.get(after.data.head!)?.parents).toEqual([before.data.head, "main-1"]);
    expect(after).toMatchObject({
      state: "merging",
      data: { proven: after.data.head, verified: after.data.head, approved: after.data.head },
    });
  });
});

describe("levels", () => {
  it("holds a triage question at level 0 until the level allows comments", async () => {
    const f = await factory({ level: 0 });
    f.world.reports.triage = [{ ...triage, questions: ["Which version?"] }, triage];
    const number = f.github.issue("It crashes");
    const waiting = await f.settle();
    expect(find(waiting, `issue-${number}`).state).toBe("waiting");
    expect(f.github.comments.filter((c) => c.user === BOT)).toEqual([]);
    await f.stub.saveSettings({ ...waiting.settings, level: 1 }, "test");
    await f.settle();
    expect(f.github.comments.some((c) => c.body.includes("Waiting for a person"))).toBe(true);
    expect(f.github.comments.some((c) => c.body.includes("1. Which version?"))).toBe(true);
    await f.settle();
    expect(f.github.comments.filter((c) => c.body.includes("1. Which version?"))).toHaveLength(1);
  });
  it("holds a /merge head-mismatch notice at level 0 until the level allows comments", async () => {
    const f = await factory({ level: 0 });
    const number = f.github.pull("Improve it", "stranger");
    await f.settle();
    f.github.comment(number, "ann", "/merge abcdef0");
    const held = await f.settle();
    expect(f.github.comments.filter((c) => c.user === BOT)).toEqual([]);
    await f.stub.saveSettings({ ...held.settings, level: 1 }, "test");
    await f.settle();
    expect(
      f.github.comments.some((c) => c.user === BOT && c.body.includes("The head is now their-1")),
    ).toBe(true);
  });
});

describe("maintainers", () => {
  it("ask the captain, who acts only through commands", async () => {
    const f = await factory({ level: 2 });
    const number = f.github.issue("It crashes");
    await f.settle();
    f.world.reports.captain = [
      {
        reply: "Stopping it, @ann.",
        actions: [{ action: "stop", title: "", text: "" }],
      },
    ];
    f.github.comment(number, "stranger", "@factory-app stop this");
    f.github.comment(number, "ann", "@factory-app stop this");
    const end = await f.settle();
    expect(end.runs.filter((run) => run.agent === "captain")).toHaveLength(1);
    expect(f.github.comments.some((c) => c.user === BOT && c.body.startsWith("Stopping it"))).toBe(
      true,
    );
    expect(find(end, `task-${number}-1`)).toMatchObject({
      state: "needs-human",
      note: "Stopped by ann.",
    });
    f.github.comment(number, "ann", "/retry");
    expect(find(await f.settle(), `task-${number}-1`).state).toBe("merging");
  });
  it("cannot merge or approve through the captain, and it rests while paused", async () => {
    const f = await factory({ level: 2 });
    const number = f.github.pull("Improve it", "stranger");
    await f.settle();
    const act = (action: string) => ({ reply: "Ok.", actions: [{ action, title: "", text: "" }] });
    f.world.reports.captain = [act("merge")];
    f.github.comment(number, "ann", "@factory-app what is this?");
    const end = await f.settle();
    expect(end.runs.find((run) => run.agent === "captain")?.status).toBe("failed");
    expect(f.github.pulls.get(number)?.merged).toBe(false);

    await f.stub.saveSettings({ ...end.settings, paused: true }, "test");
    f.github.comment(number, "ann", "@factory-app and now?");
    const paused = await f.settle();
    expect(paused.runs.filter((run) => run.agent === "captain")).toHaveLength(1);
  });
  it("take a pull request out of the merge queue with /stop", async () => {
    const f = await factory();
    f.github.queue = true;
    const number = f.github.issue("It crashes");
    const { data } = find(await f.settle(), `task-${number}-1`);
    f.github.comment(number, "ann", "/stop");
    await f.settle();
    expect(f.github.dequeued).toEqual([data.pr]);
  });
  it("bring in an issue from the backlog with /triage", async () => {
    const f = await factory({ level: 1 });
    const number = f.github.issue("Old");
    f.github.issues.get(number)!.created_at = "2020-01-01T00:00:00Z";
    expect((await f.settle()).items).toEqual([]);
    f.github.comment(number, "ann", "/triage");
    expect(find(await f.settle(), `issue-${number}`).state).toBe("tracking");
  });
});

describe("when things fail", () => {
  it("tries a failed run again, then hands it to a person and lowers the level", async () => {
    const f = await factory();
    delete f.world.reports.triage;
    const [a, b] = [f.github.issue("One"), f.github.issue("Two")];
    const end = await f.settle();
    expect(find(end, `issue-${a}`).state).toBe("needs-human");
    expect(find(end, `issue-${b}`).state).toBe("needs-human");
    expect(end.runs.filter((run) => run.status === "failed")).toHaveLength(6);
    expect(end.settings.level).toBe(2);
  });
  it("starts again after a run that was lost midway", async () => {
    const f = await factory({ level: 1 });
    let lost = true;
    f.sandbox.on(/^git fetch/, () => (lost ? new Promise(() => {}) : {}));
    const number = f.github.issue("It crashes");
    await f.stub.tick();
    expect((await f.stub.overview()).runs[0]).toMatchObject({ agent: "triage", status: "running" });
    lost = false;
    f.world.ahead = 10 * 3_600_000;
    const end = await f.settle();
    expect(end.runs.map((run) => run.status)).toEqual(["done", "failed", "done"]);
    expect(find(end, `issue-${number}`).state).toBe("tracking");
  });
  it("hands a merge GitHub refuses to a person, with the reason", async () => {
    const f = await factory();
    f.github.refuse = true;
    const number = f.github.issue("It crashes");
    const task = find(await f.settle(), `task-${number}-1`);
    expect(task).toMatchObject({ state: "needs-human" });
    expect(task.note).toContain("Approval required");
  });
  it("counts what a cancelled run cost", async () => {
    const f = await factory({ level: 2 });
    // The model has finished when the factory tries the checks it wrote, and that hangs.
    f.sandbox.on(/pipefail -c run-hidden-check/, () => new Promise(() => {}));
    const number = f.github.issue("It crashes");
    await vi.waitFor(
      async () => {
        await f.stub.tick();
        expect(f.sandbox.ran(/pipefail -c run-hidden-check/, "verify")).toHaveLength(1);
      },
      { timeout: 10_000, interval: 50 },
    );
    f.github.comment(number, "ann", "/stop");
    await f.stub.tick();
    const [run] = (await f.stub.overview()).runs;
    expect(run).toMatchObject({ agent: "verify", status: "cancelled" });
    expect(run!.costUsd).toBeGreaterThan(0);
  });
  it("keeps commenting when one issue was deleted", async () => {
    const f = await factory({ level: 1 });
    const gone = f.github.issue("Spam");
    await f.stub.tick();
    f.github.issues.delete(gone);
    f.github.deleted.add(gone);
    const number = f.github.issue("It crashes");
    await f.settle();
    expect(f.github.comments.some((c) => c.number === number)).toBe(true);
  });
  it("stops starting runs when the budget is spent or it is paused", async () => {
    const f = await factory({ dailyBudgetUsd: 0 });
    const number = f.github.issue("It crashes");
    expect(find(await f.settle(), `issue-${number}`)).toMatchObject({
      state: "new",
      note: "Today's budget is spent.",
    });
    const g = await factory({ paused: true });
    g.github.issue("It crashes");
    expect((await g.settle()).runs).toEqual([]);
  });
  it("says so when the repository has no configuration, and starts nothing", async () => {
    const f = await factory();
    f.github.files.delete(".agents/factory.json");
    f.github.branches.set("main", "main-2");
    f.github.issue("It crashes");
    const end = await f.settle();
    expect(end.problem).toContain(".agents/factory.json");
    expect(end.runs.map((run) => run.agent)).toEqual(["environment"]);
  });
});

describe("the scout", () => {
  it("does not open an issue twice when GitHub's answer is lost", async () => {
    const f = await factory({ scout: true, level: 1 });
    f.world.reports.scout = [{ issues: [{ title: "CI is flaky", body: "One time in five." }] }];
    f.github.loseNext = true;
    f.world.ahead = 25 * 3_600_000;
    const end = await f.settle();
    expect(f.github.loseNext).toBe(false);
    expect(end.runs.find((run) => run.agent === "scout")?.status).toBe("done");
    expect(f.github.issues.size).toBe(1);
  });
  it("opens issues once a day, and none while its own are open", async () => {
    const f = await factory({ scout: true, level: 1 });
    f.world.reports.scout = [
      { issues: [{ title: "CI is flaky", body: "Fails one time in five." }] },
    ];
    f.world.ahead = 25 * 3_600_000;
    const end = await f.settle();
    const own = [...f.github.issues.values()];
    expect(own).toMatchObject([{ title: "CI is flaky", user: BOT }]);
    expect(find(end, `issue-${own[0]!.number}`).data.own).toBe(true);
    f.world.ahead *= 2;
    await f.settle();
    expect(f.github.issues.size).toBe(1);
  });
});

describe("the website", () => {
  afterEach(() => vi.restoreAllMocks());

  async function as(email: string) {
    const { publicKey, privateKey } = await keys;
    const jwk = { ...(await exportJWK(publicKey)), kid: "k", alg: "RS256" };
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ keys: [jwk] }));
    const token = await new SignJWT({ email })
      .setProtectedHeader({ alg: "RS256", kid: "k" })
      .setIssuer("https://team.example")
      .setAudience("aud")
      .setExpirationTime("1h")
      .sign(privateKey);
    return { "Cf-Access-Jwt-Assertion": token };
  }
  const keys = generateKeyPair("RS256", { extractable: true });
  const page = "https://factory.test/acme/web/settings";
  const form = () =>
    new URLSearchParams({
      level: "3",
      "merge-bug": "person",
      "merge-feature": "low-risk",
      "merge-chore": "proven",
      maxRuns: "2",
      dailyBudgetUsd: "5",
      lowRiskPaths: "docs/**",
      buildModel: "@cf/deepseek-ai/deepseek-v4.1-flash-1214",
      reviewModel: "@cf/zai-org/glm-5.3",
    });
  const save = (headers: Record<string, string>, body = form()) =>
    SELF.fetch(page, { method: "POST", headers, body, redirect: "manual" });

  it("shows nothing without a valid Access token", async () => {
    for (const path of ["/", "/acme/web", "/acme/web/settings", "/acme/web/runs/x"]) {
      expect((await SELF.fetch(`https://factory.test${path}`)).status).toBe(403);
    }
  });
  it("shows every page to a signed-in viewer, and no unknown repository", async () => {
    const headers = await as("cy@x.dev");
    for (const path of ["/", "/acme/web", "/acme/web/settings"]) {
      const response = await SELF.fetch(`https://factory.test${path}`, { headers });
      expect(response.status).toBe(200);
      // Any stricter policy makes browsers hide the origin of the settings form.
      expect(response.headers.get("Referrer-Policy")).toBe("same-origin");
    }
    expect((await SELF.fetch("https://factory.test/evil/repo", { headers })).status).toBe(404);
  });
  it("saves settings only for an admin, from this site", async () => {
    const Origin = "https://factory.test";
    expect((await save({ ...(await as("cy@x.dev")), Origin })).status).toBe(403);
    expect((await save(await as("ann@x.dev"))).status).toBe(403);
    expect((await save({ ...(await as("ann@x.dev")), Origin: "https://evil.test" })).status).toBe(
      403,
    );
    expect((await save({ ...(await as("ann@x.dev")), Origin })).status).toBe(303);
    const text = await (await SELF.fetch(page, { headers: await as("ann@x.dev") })).text();
    expect(text).toMatch(/value="3" checked/);
    expect(text).toMatch(/name="merge-bug"><option value="person" selected/);
    expect(text).toMatch(/value="proven" selected/);
    const same = form();
    same.set("reviewModel", same.get("buildModel")!);
    expect((await save({ ...(await as("ann@x.dev")), Origin }, same)).status).toBe(400);
  });
});
