/**
 * The captain Workflow in workerd: a maintainer's `@oxc-captain` mention, from the signed webhook
 * delivery to the one reply it gets (`docs/design/captain-agent.md` §1, §5).
 *
 * The fakes answer GitHub and the model, and the run reads GitHub with its own per-turn read-only
 * token, which the test shows never reaches the sandbox, a tool's output or a step's result, and is
 * revoked when the turn ends. Nothing here scripts a step: what runs is what production runs, so a
 * run that holds its turn holds it in the model call.
 */
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import type { CaptainAgent } from "../../captain/agent.ts";
import { captainDeliveryId } from "../../captain/command.ts";
import { MAX_CAPTAIN_HISTORY_COMMITS, MAX_NEEDS_CONTINUATIONS } from "../../captain/limits.ts";
import { attemptWrite } from "../../captain/record.ts";
import {
  crossReferenceMarker,
  failureMarker,
  openIssueMarker,
  replyMarker,
} from "../../captain/report.ts";
import { captainRunId } from "../../captain/webhook.ts";
import { triageRunId } from "../../triage/webhook.ts";
import { fakeSandbox } from "../fakes/container.ts";
import { fakeGitHub } from "../fakes/github.ts";
import { fakeModel } from "../fakes/model.ts";
import { reset, setupFakes, teardownFakes, trackRun, type RunHandle } from "../fakes/runs.ts";
import { terminateRun, waitForRunStatus } from "../queues/support.ts";
import { post } from "../webhook/delivery.ts";

const REPO = "oxc-project/oxc-factory";
/** The issue the maintainer asks on. */
const ISSUE = 191;
/** The issues the organization-member tests ask on, each its own queue. */
const MEMBER_ISSUE = 291;
/** The issue the request asks about, which the read tools then read. */
const SOLVED = 7;
const REQUEST = "@oxc-captain is #7 already solved?";
const ANSWER = `Yes: #${SOLVED} was solved by pull request #12 (commit abc1234).`;
const FINDINGS = [`#12 solved it at abc1234`];
const SKILL = "---\nname: answer\ndescription: answer a maintainer's request\n---\nAnswer it.\n";
/** An extra skill the repository commits for the captain, beside its core skill. */
const EXTRA_SKILL =
  "---\nname: triage-history\ndescription: Find the commit that broke a command.\n---\nBisect the range the report names.\n";

/** The request that reports a regression, and the commit a bisect finds for it. */
const REGRESSION = "@oxc-captain the logs script regressed with --dry-run: find the commit";
const CULPRIT = "d".repeat(40);
const CULPRIT_ANSWER = `The regression came in with ${CULPRIT}: it changed the dry-run branch of the logs script.`;
/** The line a continuation prompt opens with once the factory has given the turn a sandbox. */
const ASKED_SANDBOX = "what it asked for: a sandbox.";
/** The same, once the clone's history is deepened too. */
const ASKED_HISTORY = "what it asked for: a sandbox and more git history";
/** The line the continuation prompt opens with once a request has had every sandbox and history step. */
const REFUSED_NEEDS = `has had all ${MAX_NEEDS_CONTINUATIONS} sandbox and history steps`;

/** A report tool call, with the fields the test does not name left empty. */
function report(args: Record<string, unknown>) {
  return { name: "think_final_answer", args: { answer: "", findings: [], ...args } };
}

/** A captain run's id, as the webhook derives it from the delivery. */
function runIdOf(deliveryId: string): string {
  return captainRunId({ issue: ISSUE, deliveryId });
}

/** An `issue_comment` `created` delivery: a person's comment on issue `number`. */
function commentDelivery(options: {
  deliveryId: string;
  comment: number;
  user?: string;
  body?: string;
  number?: number;
}) {
  const user = options.user ?? "maintainer";
  const author = { login: user, type: "User" as const };
  return {
    event: "issue_comment",
    deliveryId: options.deliveryId,
    payload: {
      action: "created",
      sender: author,
      repository: { full_name: REPO },
      issue: { number: options.number ?? ISSUE, state: "open", labels: [] },
      comment: { id: options.comment, body: options.body ?? REQUEST, user: author },
    },
  };
}

/** The report the fake model returns for the answer turn. */
const REPORT = { answer: ANSWER, findings: FINDINGS };

/** What a report asks the factory to open, and the marker of the private repository's text. */
const OPEN_TITLE = "The logs script crashes with --dry-run";
const OPEN_BODY = "It crashes on `vp test`. See [the note](docs/note.md).";
const SECRET = "private-rollout-plan-7f3a";

/** How many issues the App opened on the repository, from the creates it asked for. */
function createdIssues(): number {
  return fakeGitHub().requests.filter(
    (request) =>
      request.method === "POST" && request.url === `https://api.github.com/repos/${REPO}/issues`,
  ).length;
}

/** The comments the App posted on `issue`, oldest first. */
function appComments(issue: number): string[] {
  return (fakeGitHub().issue(issue)?.comments ?? [])
    .filter((comment) => comment.user.login === "oxc-factory[bot]")
    .map((comment) => comment.body);
}

/** The installation tokens the captain asked for to read GitHub, rather than to connect the App. */
function readTokens() {
  return fakeGitHub().tokenRequests.filter((request) => request.permissions?.issues === "read");
}

/** The comments the App posted on the issue, oldest first. */
function posted(): string[] {
  const bot = "oxc-factory[bot]";
  return (fakeGitHub().issue(ISSUE)?.comments ?? [])
    .filter((comment) => comment.user.login === bot)
    .map((comment) => comment.body);
}

/** The request's comment, seeded as the maintainer wrote it, and its id. */
function seedRequest(user = "maintainer"): number {
  return fakeGitHub().seedComment(ISSUE, { body: REQUEST, user }).id;
}

/** Waits until `check` holds, or fails after `timeoutMs`. */
async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("The condition the test waited for never held.");
}

/**
 * The sandboxes a request's own steps started: every start but the one each build of the
 * repository's environment takes, which prepare makes once per environment key, whichever test
 * of this file asks first.
 */
function requestStarts(): number {
  const builds = fakeSandbox().snapshots.filter((taken) => taken.name?.includes(":env:")).length;
  return fakeSandbox().starts.length - builds;
}

describe("the captain Workflow", () => {
  /** The commit the repository is seeded at: what `prepare()` checks out. */
  let head = "";
  /** The runs each test started, stopped after it: none may keep running into the next test. */
  const started: RunHandle[] = [];

  beforeAll(setupFakes);
  afterAll(teardownFakes);
  beforeEach(async () => {
    reset();
    const github = fakeGitHub()
      .seedRepository({ owner: "oxc-project", repo: "oxc-factory" })
      .seedPermission("maintainer", "admin")
      .seedPermission("writer", "write")
      .seedPermission("outsider", "read");
    head = await github.seedCommit({
      message: "Seed the repository",
      files: {
        "AGENTS.md": "# Agents\n",
        ".agents/skills/captain/answer/SKILL.md": SKILL,
        ".agents/captain.json": '{"repositories": ["oxc-project/oxc"]}',
      },
    });
    github.seedBranch("main", head);
    // The allowlist's other repository: installed, and public, so the turn may read it.
    github.seedInstalledRepository("oxc-project/oxc");
    github.seedIssue({
      number: SOLVED,
      title: "The logs script crashes with --dry-run",
      body: "Run it with --dry-run and it crashes.",
      state: "closed",
    });
    github.seedIssue({
      number: ISSUE,
      title: "Is the logs crash solved?",
      body: "The crash we saw last week.",
      user: "reporter",
      events: [
        {
          event: "cross-referenced",
          source: { number: SOLVED, title: "The logs script crashes with --dry-run" },
        },
      ],
    });
    fakeModel()
      .answer({
        when: REQUEST,
        times: 1,
        toolCalls: [{ name: "read_issue", args: { number: SOLVED } }],
      })
      .answer({ when: REQUEST, toolCalls: [{ name: "think_final_answer", args: REPORT }] });
  });
  afterEach(async () => {
    fakeModel().release();
    for (const run of started.splice(0)) {
      await run.terminate().catch(() => {});
      await run.dispose().catch(() => {});
    }
  });

  it("answers a maintainer's mention with one read-only reply", async () => {
    const comment = seedRequest();
    const delivery = commentDelivery({ deliveryId: "d1", comment });
    const run = await trackRun("CAPTAIN_WORKFLOW", runIdOf("d1"));
    started.push(run);

    const response = await post(delivery);
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ disposition: "started", id: runIdOf("d1") });

    await waitForRunStatus("CAPTAIN_WORKFLOW", runIdOf("d1"), "complete");
    expect(await run.output()).toMatchObject({ status: "answered", comment });

    // One reply, the answer, quoting the request it answers.
    const comments = posted();
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain(ANSWER);
    expect(comments[0]).toContain("is #7 already solved?");
    expect(comments[0]).toContain(`oxc-factory:captain run=${runIdOf("d1")}`);

    // The turn read the issue it was asked about with its read tools, on a read-only token.
    expect(fakeGitHub().requests).toContainEqual({
      method: "GET",
      url: "https://api.github.com/repos/oxc-project/oxc-factory/issues/7",
    });
    const tokens = readTokens();
    expect(tokens).toHaveLength(1);
    expect(tokens[0]?.repositories).toEqual(["oxc-factory", "oxc"]);
    // Only the reads the App holds: the README's setup grants no Actions, so none is asked for.
    expect(tokens[0]?.permissions).toEqual({
      issues: "read",
      pull_requests: "read",
      contents: "read",
      checks: "read",
    });
    // The read token is revoked when the turn ends, so GitHub no longer lists it. (The App's own
    // client mints a token for each connect, which the factory does not revoke.)
    const read = tokens[0]?.token ?? "";
    expect(read).toContain("ghs_");
    expect(fakeGitHub().tokens).not.toContain(read);
    expect(fakeGitHub().requests).toContainEqual({
      method: "DELETE",
      url: "https://api.github.com/installation/token",
    });

    // The prompt gave the turn the request as the one instruction, and the rest as data.
    const asked = fakeModel().requests[0]?.lastUserText ?? "";
    expect(asked).toContain(`<request comment="${comment}" author="maintainer">`);
    expect(asked).toContain("is #7 already solved?");
    expect(asked).toContain("<body>");
    expect(asked).toContain("<linked>");
    expect(asked).toContain("<record>");
    expect(asked).toContain("<skill>");

    // The thread's record now holds what this request found, for the next one on the thread.
    const record = await (await captainAgent(ISSUE)).record();
    expect(record).toHaveLength(1);
    expect(record[0]).toMatchObject({ comment, author: "maintainer", findings: FINDINGS });
  });

  it("lists an extra skill and answers load_skill on a turn with no sandbox", async () => {
    // A commit on top of the head that adds a skill the captain may load.
    const withSkill = await fakeGitHub().seedCommit({
      message: "Add a skill the captain may load",
      parents: [head],
      files: {
        "AGENTS.md": "# Agents\n",
        ".agents/skills/captain/answer/SKILL.md": SKILL,
        ".agents/captain.json": '{"repositories": ["oxc-project/oxc"]}',
        ".agents/skills/captain/triage-history/SKILL.md": EXTRA_SKILL,
      },
    });
    fakeGitHub().seedBranch("main", withSkill);
    const ask = "@oxc-captain how do I bisect a regression?";
    const question = "how do I bisect a regression?";
    // The turn loads the extra, then answers: the first turn has no sandbox at all.
    fakeModel().answers([
      {
        when: question,
        times: 1,
        toolCalls: [{ name: "load_skill", args: { name: "triage-history" } }],
      },
      { when: question, toolCalls: [{ name: "think_final_answer", args: REPORT }] },
    ]);
    const comment = fakeGitHub().seedComment(ISSUE, { body: ask, user: "maintainer" }).id;
    const run = await trackRun("CAPTAIN_WORKFLOW", runIdOf("d12"));
    started.push(run);
    const response = await post(commentDelivery({ deliveryId: "d12", comment, body: ask }));
    expect(response.status).toBe(202);
    await waitForRunStatus("CAPTAIN_WORKFLOW", runIdOf("d12"), "complete");
    expect(await run.output()).toMatchObject({ status: "answered", comment });

    // The step read the core skill and the index of the extras, through the API.
    const read = (await run.step("read-skills")) as { core: string; index: { name: string }[] };
    expect(read.core).toContain("Answer it.");
    expect(read.index.map((entry) => entry.name)).toEqual(["triage-history"]);

    // The turn's prompt lists the extra below its skill, and never its path.
    const asked = fakeModel().requests[0]?.lastUserText ?? "";
    expect(asked).toContain(
      "<skills>\n- triage-history: Find the commit that broke a command.\n</skills>",
    );
    expect(asked).not.toContain(".agents/skills/captain/triage-history");

    // The load answered with the skill's text, and no sandbox ever started: `load_skill` is
    // active on the turn that has none.
    const toolResults = JSON.stringify(
      (fakeModel().requests[1]?.body.messages ?? []).filter((message) => message.role === "tool"),
    );
    expect(toolResults).toContain("Bisect the range the report names.");
    expect(fakeSandbox().starts).toHaveLength(0);

    // The run is the workflow instance, and the step set that id before the first turn: no
    // `prepare()` ran, so the id in the agent's own store is the step's.
    await runInDurableObject(await captainAgent(ISSUE), async (_agent, state) => {
      expect(await state.storage.get("runId")).toBe(runIdOf("d12"));
    });
  });

  it("gives a file's guides with read_file, in this repository alone", async () => {
    const guided = await fakeGitHub().seedCommit({
      message: "Add guides",
      parents: [head],
      files: {
        "AGENTS.md": "The root guide.\n",
        "docs/AGENTS.md": "The docs guide.\n",
        "docs/a.md": "A note.\n",
        ".agents/skills/captain/answer/SKILL.md": SKILL,
        ".agents/captain.json": '{"repositories": ["oxc-project/oxc"]}',
      },
    });
    fakeGitHub().seedBranch("main", guided);
    const question = "what does the docs guide say?";
    const ask = `@oxc-captain ${question}`;
    const readA = (id: string, repo?: string) => ({
      when: question,
      times: 1,
      toolCalls: [
        {
          name: "read_file",
          args: { path: "/docs/a.md", ref: guided, ...(repo === undefined ? {} : { repo }) },
          id,
        },
      ],
    });
    fakeModel().answers([
      readA("read-other", "oxc-project/oxc"),
      readA("read-own", REPO),
      { when: question, toolCalls: [{ name: "think_final_answer", args: REPORT }] },
    ]);
    const comment = fakeGitHub().seedComment(ISSUE, { body: ask, user: "maintainer" }).id;
    const run = await trackRun("CAPTAIN_WORKFLOW", runIdOf("d13g"));
    started.push(run);
    const response = await post(commentDelivery({ deliveryId: "d13g", comment, body: ask }));
    expect(response.status).toBe(202);
    await waitForRunStatus("CAPTAIN_WORKFLOW", runIdOf("d13g"), "complete");

    const answers = (fakeModel().requests[2]?.body.messages ?? []).filter(
      (message) => message.role === "tool",
    );
    expect(answers).toHaveLength(2);
    expect(JSON.stringify(answers[0])).not.toContain("repository_guides");
    expect(JSON.stringify(answers[1])).toContain("The docs guide.");
  });

  it("never lets the read token reach the sandbox, a tool result or a step result", async () => {
    const comment = seedRequest();
    const run = await trackRun("CAPTAIN_WORKFLOW", runIdOf("d2"));
    started.push(run);
    const response = await post(commentDelivery({ deliveryId: "d2", comment }));
    expect(response.status).toBe(202);
    await waitForRunStatus("CAPTAIN_WORKFLOW", runIdOf("d2"), "complete");

    // The turn did read GitHub, so a token existed for it.
    expect(readTokens().length).toBeGreaterThan(0);
    const secrets = (value: unknown) => JSON.stringify(value).includes("ghs_");
    // Not in what the turn was asked, in its tool results (the messages the model then saw) or in
    // the report the run stored as its answer step's result.
    expect(secrets(await run.step("answer:submit"))).toBe(false);
    expect(secrets(fakeModel().requests)).toBe(false);
    // Nor in the sandbox, which the turn never even started.
    expect(
      fakeSandbox()
        .commands.map((command) => command.line)
        .join("\n"),
    ).not.toContain("ghs_");
    expect(fakeSandbox().starts).toHaveLength(0);
    // And revoked when the turn ended, so nothing the run leaves behind can read GitHub again.
    expect(fakeGitHub().tokens).not.toContain(readTokens()[0]?.token);
  });

  it("still reads when the App lacks Actions, and its job-log read says why it cannot", async () => {
    const ask = "@oxc-captain did #7's CI fail?";
    fakeModel().answer(
      { when: ask, times: 1, toolCalls: [{ name: "read_issue", args: { number: SOLVED } }] },
      { when: ask, times: 1, toolCalls: [{ name: "read_job_log", args: { job_id: 42 } }] },
      { when: ask, toolCalls: [{ name: "think_final_answer", args: REPORT }] },
    );
    const comment = fakeGitHub().seedComment(ISSUE, { body: ask, user: "maintainer" }).id;
    const run = await trackRun("CAPTAIN_WORKFLOW", runIdOf("p1"));
    started.push(run);
    const response = await post(commentDelivery({ deliveryId: "p1", comment, body: ask }));
    expect(response.status).toBe(202);
    await waitForRunStatus("CAPTAIN_WORKFLOW", runIdOf("p1"), "complete");
    expect(await run.output()).toMatchObject({ status: "answered", comment });

    // The token was made, without Actions, and the issue read ran on it.
    const tokens = readTokens();
    expect(tokens).toHaveLength(1);
    expect(tokens[0]?.permissions).not.toHaveProperty("actions");
    expect(fakeGitHub().requests).toContainEqual({
      method: "GET",
      url: "https://api.github.com/repos/oxc-project/oxc-factory/issues/7",
    });
    // The job-log read asked GitHub nothing, and told the model which permission is missing.
    expect(fakeGitHub().requests.some((request) => request.url.includes("/actions/"))).toBe(false);
    const seen = JSON.stringify(fakeModel().requests.at(-1));
    expect(seen).toContain("the actions permission");
    expect(seen).toContain("The logs script crashes with --dry-run");
  });

  it("tells the model what its refused token asked for and what the App holds", async () => {
    fakeGitHub().seedTokenRefusal();
    const comment = seedRequest();
    const run = await trackRun("CAPTAIN_WORKFLOW", runIdOf("p3"));
    started.push(run);
    const response = await post(commentDelivery({ deliveryId: "p3", comment }));
    expect(response.status).toBe(202);
    await waitForRunStatus("CAPTAIN_WORKFLOW", runIdOf("p3"), "complete");

    // The read failed, and its error, which the model saw, names both lists and no token.
    const seen = JSON.stringify(fakeModel().requests.at(-1));
    expect(seen).toContain("The permissions requested are not granted to this installation.");
    expect(seen).toContain(
      "Asked for: checks (read), contents (read), issues (read), pull_requests (read).",
    );
    expect(seen).toContain("The installation lists: checks (read), contents (write)");
    expect(seen).not.toContain("ghs_");
  });

  it("asks for Actions once the App holds it", async () => {
    fakeGitHub().seedAppActionsPermission();
    const comment = seedRequest();
    const run = await trackRun("CAPTAIN_WORKFLOW", runIdOf("p2"));
    started.push(run);
    const response = await post(commentDelivery({ deliveryId: "p2", comment }));
    expect(response.status).toBe(202);
    await waitForRunStatus("CAPTAIN_WORKFLOW", runIdOf("p2"), "complete");
    expect(readTokens()[0]?.permissions).toEqual({
      issues: "read",
      pull_requests: "read",
      contents: "read",
      checks: "read",
      actions: "read",
    });
  });

  it("answers a member of the organization, and sees a private member with Members", async () => {
    // Its own issue, so its queue never meets another test's runs.
    const issue = MEMBER_ISSUE;
    const id = (deliveryId: string) => captainRunId({ issue, deliveryId });
    fakeGitHub().seedIssue({ number: issue, title: "Is the logs crash solved?", body: "Is it?" });
    // A private member with only read on the repository, which the App sees with Members.
    fakeGitHub()
      .seedPermission("member", "read")
      .seedOrgMember("member", "private")
      .seedAppMembersPermission();
    // The member's request holds its turn in the model call, so the next meets the queue's check.
    fakeModel().hold();
    const first = fakeGitHub().seedComment(issue, { body: REQUEST, user: "member" }).id;
    const run = await trackRun("CAPTAIN_WORKFLOW", id("m1"));
    started.push(run);
    const response = await post(
      commentDelivery({ deliveryId: "m1", comment: first, user: "member", number: issue }),
    );
    expect(response.status).toBe(202);
    await waitFor(async () => (await runStatusOf(id("m1"))) === "running");
    await waitFor(async () => fakeModel().requests.length > 0);

    // While the member's run is active, the queue checks the next request live, on a token that
    // asked for Members, since the App holds it, and for nothing that writes. An outsider's request
    // is turned away, so no run waits behind this one when the test ends.
    const second = fakeGitHub().seedComment(issue, { body: REQUEST, user: "outsider" }).id;
    const dropped = await post(
      commentDelivery({ deliveryId: "m2", comment: second, user: "outsider", number: issue }),
    );
    expect(await dropped.json()).toMatchObject({ disposition: "dropped" });
    expect(fakeGitHub().tokenRequests).toContainEqual(
      expect.objectContaining({ permissions: { metadata: "read", members: "read" } }),
    );

    // The run checked the member again by the comment's id, and answered.
    fakeModel().release();
    await waitForRunStatus("CAPTAIN_WORKFLOW", id("m1"), "complete");
    expect(await run.output()).toMatchObject({ status: "answered", comment: first });
    expect(
      fakeGitHub()
        .issue(issue)
        ?.comments.filter((one) => one.user.login === "oxc-factory[bot]"),
    ).toHaveLength(1);
  });

  it("refuses a private member the App cannot see, and asks for no Members it lacks", async () => {
    const issue = MEMBER_ISSUE + 1;
    const id = (deliveryId: string) => captainRunId({ issue, deliveryId });
    fakeGitHub().seedIssue({ number: issue, title: "Is the logs crash solved?", body: "Is it?" });
    fakeGitHub().seedPermission("member", "write").seedOrgMember("member", "private");
    fakeModel().hold();
    const first = fakeGitHub().seedComment(issue, { body: REQUEST, user: "maintainer" }).id;
    const runA = await trackRun("CAPTAIN_WORKFLOW", id("m3"));
    started.push(runA);
    await post(commentDelivery({ deliveryId: "m3", comment: first, number: issue }));
    await waitFor(async () => (await runStatusOf(id("m3"))) === "running");
    await waitFor(async () => fakeModel().requests.length > 0);

    // The queue turns the member away: the App lacks Members, so the token never asked for it,
    // and GitHub refuses the private check.
    const comment = fakeGitHub().seedComment(issue, { body: REQUEST, user: "member" }).id;
    const dropped = await post(
      commentDelivery({ deliveryId: "m4", comment, user: "member", number: issue }),
    );
    expect(await dropped.json()).toMatchObject({ disposition: "dropped" });
    expect(fakeGitHub().tokenRequests.length).toBeGreaterThan(0);
    for (const request of fakeGitHub().tokenRequests) {
      expect(request.permissions?.members).toBeUndefined();
    }
    fakeModel().release();
    await waitForRunStatus("CAPTAIN_WORKFLOW", id("m3"), "complete");
  });

  it("starts nothing for a writer without maintain, an outsider, and an issue body", async () => {
    for (const [deliveryId, user] of [
      ["d3", "writer"],
      ["d4", "outsider"],
    ] as const) {
      const comment = seedRequest(user);
      const run = await trackRun("CAPTAIN_WORKFLOW", runIdOf(deliveryId));
      started.push(run);
      const response = await post(commentDelivery({ deliveryId, comment, user }));
      expect(response.status).toBe(202);
      // The queue had nothing active, so it started the run; the run re-reads the comment and
      // refuses it, which is what the requester sees: no reply at all.
      await waitForRunStatus("CAPTAIN_WORKFLOW", runIdOf(deliveryId), "complete");
      expect(await run.output()).toEqual({
        status: "refused",
        reason:
          "its author is neither a maintainer of the repository nor a member of its organization",
      });
      expect(posted()).toEqual([]);
      expect(readTokens()).toEqual([]);
    }

    // An issue's body is not a comment, so the captain's route ignores it and no captain run
    // starts. (Triage takes the issue, as it takes any new issue; the test stops its run.)
    const response = await post({
      event: "issues",
      deliveryId: "d5",
      payload: {
        action: "opened",
        sender: { login: "maintainer", type: "User" },
        repository: { full_name: REPO },
        issue: { number: ISSUE, state: "open", labels: [] },
      },
    });
    expect(response.status).toBe(202);
    await terminateRun("TRIAGE_WORKFLOW", triageRunId({ issue: ISSUE, deliveryId: "d5" }));
    expect(await runStatusOf(runIdOf("d5"))).toBeNull();
    expect(readTokens()).toEqual([]);
  });

  it("refuses a comment edited after its delivery, with no reply and no record", async () => {
    // The delivery carries the body the maintainer wrote; the comment is then edited. The mention
    // stays its first word and its author stays the same, so only the body's hash tells.
    const comment = fakeGitHub().seedComment(ISSUE, { body: REQUEST, user: "maintainer" });
    const delivery = commentDelivery({ deliveryId: "e1", comment: comment.id });
    comment.body = `${REQUEST} The crash is on main.`;
    // What the thread's record already holds, which this refused request must leave as it is.
    const before = await (await captainAgent(ISSUE)).record();
    const run = await trackRun("CAPTAIN_WORKFLOW", runIdOf("e1"));
    started.push(run);

    const response = await post(delivery);
    expect(response.status).toBe(202);
    await waitForRunStatus("CAPTAIN_WORKFLOW", runIdOf("e1"), "complete");
    expect(await run.output()).toEqual({
      status: "refused",
      reason: "the @oxc-captain comment was edited after it was delivered",
    });

    // No reply, no turn, and nothing added to the thread's record for the next request.
    expect(posted()).toEqual([]);
    expect(fakeModel().requests).toEqual([]);
    expect(await (await captainAgent(ISSUE)).record()).toEqual(before);
  });

  it("notes the request a newer one replaced, from the reply step, not the webhook", async () => {
    // The first run holds its turn in the model call, so the queue has one active run.
    fakeModel().hold();
    const first = seedRequest();
    const runA = await trackRun("CAPTAIN_WORKFLOW", runIdOf("d6"));
    started.push(runA);
    await post(commentDelivery({ deliveryId: "d6", comment: first }));
    await waitFor(async () => (await runStatusOf(runIdOf("d6"))) === "running");
    await waitFor(async () => fakeModel().requests.length > 0);

    // One request waits, then a third replaces it in the one pending slot.
    const second = fakeGitHub().seedComment(ISSUE, {
      body: "@oxc-captain and #12?",
      user: "maintainer",
    }).id;
    const queued = await post(commentDelivery({ deliveryId: "d7", comment: second }));
    expect(await queued.json()).toEqual({ disposition: "queued", id: runIdOf("d7") });
    const third = fakeGitHub().seedComment(ISSUE, {
      body: "@oxc-captain and #13?",
      user: "maintainer",
    }).id;
    const replacing = await post(commentDelivery({ deliveryId: "d8", comment: third }));
    expect(await replacing.json()).toEqual({ disposition: "queued", id: runIdOf("d8") });

    // The webhook posted nothing: the queue recorded the request it could not take.
    expect(posted()).toEqual([]);

    // The active run's reply step posts its answer and the one fixed note for the replaced request.
    fakeModel().release();
    await waitForRunStatus("CAPTAIN_WORKFLOW", runIdOf("d6"), "complete");
    const notes = posted().filter((body) => body.includes("could not take this request"));
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain(`oxc-factory:captain run=${runIdOf("d7")}`);
    expect(notes[0]).toContain("Mention the captain again once that run ends.");

    // The request that replaced the waiting one starts once the active run reports. Let it finish
    // rather than stop it halfway: a run terminated mid-step can leave the next test's run on this
    // issue stuck in its first step.
    fakeModel().answer({
      when: "and #13?",
      toolCalls: [{ name: "think_final_answer", args: REPORT }],
    });
    await waitForRunStatus("CAPTAIN_WORKFLOW", runIdOf("d8"), "complete");
  });

  it("gives a regression request a sandbox, bounded history, and the commit that broke it", async () => {
    const comment = fakeGitHub().seedComment(ISSUE, { body: REGRESSION, user: "maintainer" }).id;
    fakeSandbox()
      .scriptPrepare({ headSha: head })
      .also([
        { command: "git rev-parse --is-shallow-repository", answer: { stdout: "true\n" } },
        { command: "git rev-list --count HEAD", answer: { stdout: "5000\n" } },
        { command: "git bisect", answer: { stdout: `${CULPRIT} is the first bad commit\n` } },
      ]);
    fakeModel()
      // The turn starts with GitHub reads only: it asks for a sandbox instead of answering.
      .answer({
        when: REGRESSION,
        times: 1,
        toolCalls: [report({ needs: { sandbox: true } })],
      })
      // In the sandbox it finds it needs history, and asks for far more than the factory allows.
      .answer({
        when: ASKED_SANDBOX,
        times: 1,
        toolCalls: [report({ needs: { history: 1_000_000 } })],
      })
      // With the clone deepened it bisects, and answers with the commit it found.
      .answer({
        when: ASKED_HISTORY,
        times: 1,
        toolCalls: [{ name: "run_command", args: { command: "git bisect start" } }],
      })
      .answer({
        when: ASKED_HISTORY,
        toolCalls: [report({ answer: CULPRIT_ANSWER, findings: [`${CULPRIT} broke it`] })],
      });
    const run = await trackRun("CAPTAIN_WORKFLOW", runIdOf("d9"));
    started.push(run);
    const response = await post(commentDelivery({ deliveryId: "d9", comment, body: REGRESSION }));
    expect(response.status).toBe(202);
    await waitForRunStatus("CAPTAIN_WORKFLOW", runIdOf("d9"), "complete");
    expect(await run.output()).toMatchObject({ status: "answered", comment });

    // The request's sandbox: `prepare()` started one, at the default branch's head, in its own
    // step, and the conversation went on in it.
    const prepared = await run.step("prepare-1");
    expect(prepared).toMatchObject({ headSha: head, baseSha: head });
    expect(requestStarts()).toBe(1);
    expect(fakeModel().requests[1]?.lastUserText).toContain(`A sandbox is ready at commit ${head}`);
    expect(fakeModel().requests[1]?.lastUserText).toContain("is still the only instruction");

    // The deepen: one fetch, bounded by what the factory allows, whatever the turn asked for.
    const deepen = await run.step("deepen-2");
    expect(deepen).toMatchObject({ commits: 5000, headSha: head });
    const fetches = fakeSandbox().ran("--deepen=");
    expect(fetches).toHaveLength(1);
    expect(fetches[0]?.line).toContain(`--deepen=${MAX_CAPTAIN_HISTORY_COMMITS}`);
    expect(fetches[0]?.line).not.toContain("1000000");

    // The deepen's clone token was created and revoked inside its own step. It reached only that
    // fetch, through git's environment config: never the turn's commands, a tool result, a step
    // result or the model.
    const header = fetches[0]?.env?.GIT_CONFIG_VALUE_0 ?? "";
    const cloneToken = atob(header.replace("AUTHORIZATION: basic ", "")).replace(
      "x-access-token:",
      "",
    );
    expect(cloneToken).toContain("ghs_");
    expect(fakeGitHub().tokenRequests.map((request) => request.token)).toContain(cloneToken);
    expect(fakeGitHub().tokens).not.toContain(cloneToken);
    for (const command of fakeSandbox().ran("bash -lc")) {
      expect(command.env?.GIT_CONFIG_VALUE_0).toBeUndefined();
    }
    expect(JSON.stringify(await run.step("deepen-2"))).not.toContain(cloneToken);
    expect(JSON.stringify(await run.step("check-report-3"))).not.toContain(cloneToken);
    expect(JSON.stringify(fakeModel().requests)).not.toContain(cloneToken);
    expect(JSON.stringify(fakeModel().requests)).not.toContain(header);

    // The sandbox ran the turn's bisect, and the one reply names the commit that broke it.
    expect(fakeSandbox().ran("git bisect")).toHaveLength(1);
    const comments = posted();
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain(CULPRIT_ANSWER);
    expect(comments[0]).toContain("logs script regressed");
  });

  it("fails a step whose sandbox is gone instead of starting another one", async () => {
    const comment = fakeGitHub().seedComment(ISSUE, { body: REGRESSION, user: "maintainer" }).id;
    fakeSandbox()
      .scriptPrepare({ headSha: head })
      .also([
        { command: "git rev-parse --is-shallow-repository", answer: { stdout: "true\n" } },
        { command: "vp run ready", answer: { stops: true } },
      ]);
    fakeModel()
      .answer({ when: REGRESSION, times: 1, toolCalls: [report({ needs: { sandbox: true } })] })
      // The turn takes the sandbox down with a command, then asks for history it can only have
      // from the clone that went with it.
      .answer({
        when: ASKED_SANDBOX,
        times: 1,
        toolCalls: [{ name: "run_command", args: { command: "vp run ready" } }],
      })
      .answer({
        when: ASKED_SANDBOX,
        times: 1,
        toolCalls: [report({ needs: { history: 50 } })],
      });
    const run = await trackRun("CAPTAIN_WORKFLOW", runIdOf("d10"));
    started.push(run);
    const response = await post(commentDelivery({ deliveryId: "d10", comment, body: REGRESSION }));
    expect(response.status).toBe(202);
    // The deepen step fails, retries and fails again: no step starts a sandbox of its own.
    await waitForRunStatus("CAPTAIN_WORKFLOW", runIdOf("d10"), "errored");
    expect(requestStarts()).toBe(1);
    expect(fakeSandbox().ran("--deepen=")).toHaveLength(0);
    expect(posted()).toEqual([]);
  });

  it("gives a request no more sandbox and history steps than it allows", async () => {
    const comment = fakeGitHub().seedComment(ISSUE, { body: REGRESSION, user: "maintainer" }).id;
    fakeSandbox().scriptPrepare({ headSha: head });
    const asks = report({ needs: { sandbox: true } });
    fakeModel()
      // The first turn asks for a sandbox, and so does every continuation it is given.
      .answer({ when: REGRESSION, times: 1, toolCalls: [asks] })
      .answer({ when: ASKED_SANDBOX, times: MAX_NEEDS_CONTINUATIONS, toolCalls: [asks] })
      // One ask past the limit is refused, and the turn answers with the sandbox it already has.
      .answer({
        when: REFUSED_NEEDS,
        times: 1,
        toolCalls: [report({ answer: CULPRIT_ANSWER, findings: [`${CULPRIT} broke it`] })],
      });
    const run = await trackRun("CAPTAIN_WORKFLOW", runIdOf("d11"));
    started.push(run);
    const response = await post(commentDelivery({ deliveryId: "d11", comment, body: REGRESSION }));
    expect(response.status).toBe(202);
    await waitForRunStatus("CAPTAIN_WORKFLOW", runIdOf("d11"), "complete");
    expect(await run.output()).toMatchObject({ status: "answered", comment });

    // One sandbox for the whole request: the asks after the first reuse the one `prepare()` started.
    expect(fakeSandbox().starts).toHaveLength(1);
    expect(await run.step("prepare-1")).toMatchObject({ headSha: head });
    // The ask past the limit got the refusal prompt, and the request still got its one reply.
    expect(fakeModel().requests).toHaveLength(MAX_NEEDS_CONTINUATIONS + 2);
    expect(fakeModel().requests[MAX_NEEDS_CONTINUATIONS + 1]?.lastUserText).toContain(
      REFUSED_NEEDS,
    );
    const comments = posted();
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain(CULPRIT_ANSWER);
  });
  it("opens the issue a report proposes, and lists the write in its reply and its record", async () => {
    const github = fakeGitHub();
    // The repository's labels: classification ones, and labels no agent may choose.
    github.seedLabel("bug");
    github.seedLabel("documentation");
    github.seedLabel("factory: self-filed");
    github.seedLabel("merge: run");
    const comment = seedRequest();
    fakeModel().answers([
      {
        when: REQUEST,
        toolCalls: [
          report({
            answer: "I opened an issue for it.",
            findings: ["The crash is in scripts/logs.ts"],
            actions: [
              {
                action: "open_issue",
                title: "The logs script crashes for @alice, which fixes #7",
                body: OPEN_BODY,
                related: [SOLVED, 12345],
                labels: ["bug", "documentation", "factory: self-filed", "merge: run", "made-up"],
              },
            ],
          }),
        ],
      },
    ]);
    const run = await trackRun("CAPTAIN_WORKFLOW", runIdOf("w1"));
    started.push(run);
    const response = await post(commentDelivery({ deliveryId: "w1", comment }));
    expect(response.status).toBe(202);
    await waitForRunStatus("CAPTAIN_WORKFLOW", runIdOf("w1"), "complete");

    const written = (await run.step("write-open-issue-0")) as { number: number; url: string };
    const opened = github.issue(written.number)!;
    // The title and the body went through markdown.ts: one line, no mention, no closing keyword,
    // and a relative link made absolute at the commit the turn read.
    expect(opened.title).toContain("The logs script crashes for @\u200balice");
    expect(opened.title).toContain("f\u200bixes #7");
    expect(opened.body?.split("\n")[0]).toBe(openIssueMarker(runIdOf("w1"), 0));
    expect(opened.body).toContain(`https://github.com/${REPO}/blob/${head}/docs/note.md`);
    // The related numbers were read live in this repository: #7 is there, #12345 is not.
    expect(opened.body).toContain("Related: #7");
    expect(opened.body).not.toContain("12345");
    // Only the repository's classification labels, never a factory: or merge: one.
    expect(opened.labels.map((label) => label.name).sort()).toEqual(["bug", "documentation"]);

    // The reply lists the write, the result names it, and the thread's record holds it.
    expect(posted()).toHaveLength(1);
    expect(posted()[0]).toContain("The factory wrote:");
    expect(posted()[0]).toContain(`- \`open_issue\`: opened #${written.number}`);
    expect(await run.output()).toMatchObject({ status: "answered", writes: 1 });
    expect((await (await captainAgent(ISSUE)).record()).at(-1)?.actions).toEqual([
      { name: "open_issue", result: `opened #${written.number}` },
    ]);

    // The write landed before the reply: the create is older than the reply's comment.
    const order = github.requests.map((request) => `${request.method} ${request.url}`);
    const create = order.indexOf(`POST https://api.github.com/repos/${REPO}/issues`);
    const replied = order.findLastIndex((one) =>
      one.startsWith(`POST https://api.github.com/repos/${REPO}/issues/${ISSUE}/comments`),
    );
    expect(create).toBeGreaterThanOrEqual(0);
    expect(create).toBeLessThan(replied);
  });

  it("records the attempt before the create, and opens no second issue on a retry", async () => {
    const runId = runIdOf("w2");
    const comment = seedRequest();
    // The earlier attempt reached the API and died after it: the run's record holds the attempt,
    // and the repository holds the issue the App opened, carrying the run's marker.
    const agent = await captainAgent(ISSUE);
    await runInDurableObject(agent, async (instance) => {
      await instance.appendWrite(runId, attemptWrite("open_issue", 0));
    });
    fakeGitHub().seedIssue({
      number: 300,
      title: OPEN_TITLE,
      body: `${openIssueMarker(runId, 0)}\nThe logs script crashes.`,
      user: "oxc-factory[bot]",
    });
    fakeModel().answers([
      {
        when: REQUEST,
        toolCalls: [
          report({
            answer: "I opened an issue for it.",
            findings: [],
            actions: [{ action: "open_issue", title: OPEN_TITLE, body: OPEN_BODY }],
          }),
        ],
      },
    ]);
    const run = await trackRun("CAPTAIN_WORKFLOW", runId);
    started.push(run);
    await post(commentDelivery({ deliveryId: "w2", comment }));
    await waitForRunStatus("CAPTAIN_WORKFLOW", runId, "complete");

    // The step found the issue through the repository's issues, by the run's marker: no create.
    expect(await run.step("write-open-issue-0")).toMatchObject({ number: 300 });
    expect(createdIssues()).toBe(0);
    expect(posted()[0]).toContain("- `open_issue`: opened #300");
    // One attempt and one result, where a retried step records one entry and not two.
    expect(await (await captainAgent(ISSUE)).writes(runId)).toEqual([
      { name: "open_issue", result: "", action: 0, state: "attempted" },
      { name: "open_issue", result: "opened #300", action: 0, state: "written" },
    ]);
  }, 60_000);

  it("records the attempt before the API call, so a step that retries it opens one issue", async () => {
    const runId = runIdOf("w3");
    const comment = seedRequest();
    fakeModel().answers([
      {
        when: REQUEST,
        toolCalls: [
          report({
            answer: "I opened an issue for it.",
            findings: [],
            actions: [{ action: "open_issue", title: OPEN_TITLE, body: OPEN_BODY }],
          }),
        ],
      },
    ]);
    // The create is in the air, and the run's record already holds the attempt.
    const held = fakeGitHub().hold("POST", `/repos/${REPO}/issues`);
    const run = await trackRun("CAPTAIN_WORKFLOW", runId);
    started.push(run);
    await post(commentDelivery({ deliveryId: "w3", comment }));
    await held.reached();
    expect(await (await captainAgent(ISSUE)).writes(runId)).toEqual([
      { name: "open_issue", result: "", action: 0, state: "attempted" },
    ]);
    held.release();
    await waitForRunStatus("CAPTAIN_WORKFLOW", runId, "complete");
    expect(createdIssues()).toBe(1);
  }, 60_000);

  it("starts a triage of the issue a report names, as a maintainer's command", async () => {
    const target = 292;
    fakeGitHub().seedIssue({
      number: target,
      title: "The logs script crashes",
      body: "It crashes.",
    });
    const comment = seedRequest();
    fakeModel().answers([
      {
        when: REQUEST,
        toolCalls: [
          report({
            answer: "I asked for a triage.",
            findings: [],
            actions: [{ action: "triage", issue: target }],
          }),
        ],
      },
    ]);
    // The trigger's delivery id is the run's and the action's index, so the run it starts is known
    // before the write: the triage agent queues it, and the triage run takes it.
    const deliveryId = captainDeliveryId(runIdOf("w4"), 0);
    const triage = await trackRun("TRIAGE_WORKFLOW", triageRunId({ issue: target, deliveryId }));
    started.push(triage);
    const run = await trackRun("CAPTAIN_WORKFLOW", runIdOf("w4"));
    started.push(run);
    await post(commentDelivery({ deliveryId: "w4", comment }));
    await waitForRunStatus("CAPTAIN_WORKFLOW", runIdOf("w4"), "complete");

    // The triage run's load-issue accepted the trigger: its commenter can push, so the run goes on.
    const loaded = (await triage.step("load-issue")) as { skip?: string } | null;
    expect(loaded).not.toBeNull();
    expect(loaded !== null && "skip" in loaded).toBe(false);
    expect(posted()[0]).toContain(`- \`triage\`: started a triage of #${target}`);
    await triage.terminate();
  }, 60_000);

  it("posts one note on another issue, under a fixed prefix that links the reply's thread", async () => {
    const comment = seedRequest();
    fakeModel().answers([
      {
        when: REQUEST,
        toolCalls: [
          report({
            answer: "It is the same crash.",
            findings: [],
            actions: [
              {
                action: "cross_reference",
                number: SOLVED,
                note: "The same crash as @alice saw in the logs script.",
              },
            ],
          }),
        ],
      },
    ]);
    const run = await trackRun("CAPTAIN_WORKFLOW", runIdOf("w5"));
    started.push(run);
    await post(commentDelivery({ deliveryId: "w5", comment }));
    await waitForRunStatus("CAPTAIN_WORKFLOW", runIdOf("w5"), "complete");

    const notes = appComments(SOLVED);
    expect(notes).toHaveLength(1);
    expect(notes[0]?.split("\n")[0]).toBe(crossReferenceMarker(runIdOf("w5"), 0));
    expect(notes[0]).toContain("> The same crash as @\u200balice saw in the logs script.");
    // The reply is posted after every write, so the note links the request's thread, where it is.
    expect(notes[0]).toContain(
      `https://github.com/${REPO}/issues/${ISSUE}#issuecomment-${comment}`,
    );
    expect(posted()[0]).toContain(`- \`cross_reference\`: commented on #${SOLVED}`);
  });

  it("keeps a member's answer and writes nothing", async () => {
    fakeGitHub().seedOrgMember("member", "public");
    const comment = fakeGitHub().seedComment(ISSUE, { body: REQUEST, user: "member" }).id;
    fakeModel().answers([
      {
        when: REQUEST,
        toolCalls: [
          report({
            answer: "I opened an issue for it.",
            findings: [],
            actions: [{ action: "open_issue", title: OPEN_TITLE, body: OPEN_BODY }],
          }),
        ],
      },
    ]);
    const run = await trackRun("CAPTAIN_WORKFLOW", runIdOf("w6"));
    started.push(run);
    await post(commentDelivery({ deliveryId: "w6", comment, user: "member" }));
    await waitForRunStatus("CAPTAIN_WORKFLOW", runIdOf("w6"), "complete");

    // The answer stands, and the live maintain-or-admin check refused every write.
    expect(await run.output()).toMatchObject({ status: "answered", writes: 0 });
    expect(await run.step("check-actions")).toEqual({ maintainer: false, writes: [] });
    expect(posted()).toHaveLength(1);
    expect(posted()[0]).not.toContain("The factory wrote:");
    expect(createdIssues()).toBe(0);
  });

  it("skips a private repository the allowlist names, so its text reaches no issue the run opens", async () => {
    const github = fakeGitHub();
    // The allowlist names a public repository and a private one, and the App is installed on both:
    // the deployment serves several repositories, and the run answers on the public one.
    const configured = await github.seedCommit({
      message: "Name a private repository too",
      parents: [head],
      files: {
        "AGENTS.md": "# Agents\n",
        ".agents/skills/captain/answer/SKILL.md": SKILL,
        ".agents/captain.json":
          '{"repositories": ["oxc-project/oxc", "oxc-project/private-notes"]}',
      },
    });
    github.seedBranch("main", configured);
    github.seedInstalledRepository("oxc-project/private-notes", { private: true });
    // The private repository's text: an issue the fake answers for it, with a marker no reply and
    // no issue the run opens may carry.
    github.seedIssue({ number: 5, title: `The ${SECRET}`, body: `Plan: ${SECRET}.` });
    const comment = seedRequest();
    fakeModel().answers([
      {
        when: REQUEST,
        times: 1,
        toolCalls: [{ name: "read_issue", args: { number: 5, repo: "oxc-project/private-notes" } }],
      },
    ]);
    // The turn is held in each of its model calls, so the test can see what the tool answered.
    fakeModel().hold();
    const run = await trackRun("CAPTAIN_WORKFLOW", runIdOf("w7"));
    started.push(run);
    await post(commentDelivery({ deliveryId: "w7", comment }));
    await waitFor(() => fakeModel().requests.length >= 1);
    fakeModel().release();
    fakeModel().hold();
    await waitFor(() => fakeModel().requests.length >= 2);
    const toolResult = JSON.stringify(
      (fakeModel().requests[1]?.body.messages ?? []).filter((message) => message.role === "tool"),
    );
    // The read was refused: the turn never saw the private repository's text.
    expect(toolResult).toContain("may not read oxc-project/private-notes");
    expect(toolResult).not.toContain(SECRET);
    // The turn opens an issue with what it was told, and it has nothing but the refusal.
    fakeModel().answer({
      when: REQUEST,
      toolCalls: [
        report({
          answer: "I could not read the other repository.",
          findings: [],
          actions: [{ action: "open_issue", title: OPEN_TITLE, body: `I read: ${toolResult}` }],
        }),
      ],
    });
    fakeModel().release();
    await waitForRunStatus("CAPTAIN_WORKFLOW", runIdOf("w7"), "complete");

    // The turn's read token never covered the private repository, and the issue it opened carries
    // none of that repository's text.
    expect(readTokens()[0]?.repositories).toEqual(["oxc-factory", "oxc"]);
    const written = (await run.step("write-open-issue-0")) as { number: number };
    const opened = github.issue(written.number)!;
    expect(opened.body).toContain("may not read oxc-project/private-notes");
    expect(opened.body).not.toContain(SECRET);
    expect(opened.title).not.toContain(SECRET);
  }, 90_000);

  it("posts a fixed note listing its writes when a run fails after one", async () => {
    const comment = seedRequest();
    fakeModel().answers([
      {
        when: REQUEST,
        toolCalls: [
          report({
            answer: "I opened an issue for it.",
            findings: [],
            actions: [{ action: "open_issue", title: OPEN_TITLE, body: OPEN_BODY }],
          }),
        ],
      },
    ]);
    // The reply step's own call fails every time its retries try, so the run ends in an error
    // after the write landed.
    for (let attempt = 0; attempt < 6; attempt++) {
      fakeGitHub().failNext("POST", `/repos/${REPO}/issues/${ISSUE}/comments`);
    }
    const run = await trackRun("CAPTAIN_WORKFLOW", runIdOf("w8"));
    started.push(run);
    await post(commentDelivery({ deliveryId: "w8", comment }));
    await waitForRunStatus("CAPTAIN_WORKFLOW", runIdOf("w8"), "errored");

    const written = (await run.step("write-open-issue-0")) as { number: number };
    const notes = appComments(ISSUE);
    expect(notes).toHaveLength(1);
    expect(notes[0]?.split("\n")[0]).toBe(failureMarker(runIdOf("w8")));
    expect(notes[0]).toContain(`- \`open_issue\`: opened #${written.number}`);
    expect(notes[0]).toContain("It wrote nothing else.");
    // Never the reply's marker: a failure after a reply does not replace the answer.
    expect(notes[0]).not.toContain(replyMarker(runIdOf("w8")));
  }, 60_000);
});

/** The captain agent of `issue`, as the webhook's route reaches it. */
async function captainAgent(issue: number): Promise<DurableObjectStub<CaptainAgent>> {
  const namespace = env.CAPTAIN_AGENT as DurableObjectNamespace<CaptainAgent>;
  return await getAgentByName(namespace, `${REPO}#${issue}`);
}

/** The Workflows API's status of a captain run, or null when there is no such run. */
async function runStatusOf(id: string): Promise<string | null> {
  try {
    const { status } = await (await env.CAPTAIN_WORKFLOW.get(id)).status();
    return status;
  } catch {
    return null;
  }
}
