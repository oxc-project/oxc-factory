import { describe, expect, it } from "vite-plus/test";
import { CAPTAIN_COMMAND } from "../captain/webhook.ts";
import { decide } from "../run-queue-decision.ts";
import { planCommandSha256 } from "./amend-command.ts";
import { planBoxLine } from "./answers.ts";
import type { WebhookPayload } from "../webhook.ts";
import {
  PLAN_COMMAND,
  buildBranch,
  bumpTrigger,
  doneBoxes,
  doneLabel,
  doneTicks,
  isImplementLabel,
  isPlanLabel,
  liveStatus,
  parseBuildBranch,
  personBuildLine,
  personBuildLineText,
  planAuthority,
  planRunId,
  route,
  routeBuildClosed,
  routeDefaultBranchMerged,
  shownStatus,
  statusMarker,
  statusRevisionMarker,
  triggerLabel,
  type PlanTrigger,
} from "./webhook.ts";

const REPO = "oxc-project/oxc-factory";
const DELIVERY = "72d3162e-cc78-11e3-81ab-4c9367dc0958";

function labeled(
  label: string | undefined,
  options: { sender?: string; state?: string; pr?: boolean } = {},
): WebhookPayload {
  const sender = options.sender ?? "bob";
  return {
    action: "labeled",
    sender: { login: sender, type: sender.endsWith("[bot]") ? "Bot" : "User" },
    repository: { full_name: REPO },
    issue: {
      number: 42,
      state: options.state ?? "open",
      user: { login: "alice", type: "User" },
      labels: label ? [{ name: label }] : [],
      ...(options.pr ? { pull_request: {} } : {}),
    },
    ...(label === undefined ? {} : { label: { name: label } }),
  };
}

describe("isPlanLabel", () => {
  it("matches every plan: label, in any case", () => {
    for (const name of [
      "plan: run",
      "plan: planning",
      "Plan: Ready",
      "plan: approved",
      "plan:x",
      " PLAN: y",
    ]) {
      expect(isPlanLabel(name)).toBe(true);
    }
    for (const name of ["planning", "plan", "triage: implement", "direction"]) {
      expect(isPlanLabel(name)).toBe(false);
    }
  });
});

describe("route", () => {
  it("turns plan: run and plan: approved into triggers, with the sender as labeler", () => {
    expect(route("issues", labeled("plan: run"), REPO, DELIVERY)).toEqual({
      trigger: { issue: 42, kind: "plan", deliveryId: DELIVERY, labeler: "bob" },
    });
    expect(route("issues", labeled("Plan: Approved"), REPO, DELIVERY)).toEqual({
      trigger: { issue: 42, kind: "approve", deliveryId: DELIVERY, labeler: "bob" },
    });
  });

  it("ignores everything else", () => {
    const cases: [string, WebhookPayload][] = [
      ["issue_comment", { ...labeled("plan: run"), action: "created" }],
      ["issues", { ...labeled("plan: run"), action: "unlabeled" }],
      ["issues", { ...labeled("plan: run"), action: "opened" }],
      ["issues", labeled("plan: ready")],
      // The factory's own progress label, whoever adds or removes it.
      ["issues", labeled("plan: planning")],
      ["issues", { ...labeled("plan: planning"), action: "unlabeled" }],
      ["issues", labeled("direction")],
      ["issues", labeled(undefined)],
      ["issues", { ...labeled("plan: run"), repository: { full_name: "a/b" } }],
      ["issues", labeled("plan: run", { pr: true })],
      ["issues", labeled("plan: run", { sender: "oxc-captain[bot]" })],
      ["issues", labeled("plan: approved", { state: "closed" })],
    ];
    for (const [event, payload] of cases) {
      expect(route(event, payload, REPO, DELIVERY)).toHaveProperty("ignore");
    }
  });

  it("matches the repository without case", () => {
    const payload = {
      ...labeled("plan: run"),
      repository: { full_name: "OXC-Project/OXC-Factory" },
    };
    expect(route("issues", payload, REPO, DELIVERY)).toHaveProperty("trigger");
  });
});

describe("planRunId", () => {
  it("separates plan and approval runs of the same delivery", () => {
    const base = { issue: 123456, deliveryId: DELIVERY };
    const plan = planRunId({ ...base, kind: "plan" });
    const approve = planRunId({ ...base, kind: "approve" });
    expect(plan).toBe(`plan-123456-${DELIVERY}`);
    expect(approve).toBe(`approve-123456-${DELIVERY}`);
    expect(plan.length).toBeLessThanOrEqual(100);
  });
});

describe("planAuthority", () => {
  it("checks the sender live, and trusts no trigger without one", () => {
    const base: PlanTrigger = { issue: 42, kind: "plan", deliveryId: DELIVERY };
    expect(planAuthority({ ...base, labeler: "bob" })).toEqual({ kind: "writer", login: "bob" });
    expect(planAuthority({ ...base, kind: "approve", labeler: "bob" })).toEqual({
      kind: "writer",
      login: "bob",
    });
    expect(planAuthority(base)).toEqual({ kind: "unverified" });
  });

  it("trusts a captain hand-off's maintainer as a writer, and no trigger without one", () => {
    const captain = {
      repo: REPO,
      request: { issue: 42, kind: "issue" as const, comment: 900, bodyHash: "a".repeat(64) },
      run: "captain-42-run-1",
    };
    const implement: PlanTrigger = {
      issue: 42,
      kind: "implement",
      deliveryId: "captain-42-run-1-a0",
      labeler: "alice",
      captain,
    };
    // The maintainer the request names is the labeler, so the queue checks them live as any
    // writer's label is checked; the run checks the proof itself before it acts.
    expect(planAuthority(implement)).toEqual({ kind: "writer", login: "alice" });
    expect(planAuthority({ ...implement, kind: "plan" })).toEqual({
      kind: "writer",
      login: "alice",
    });
    expect(planAuthority({ ...implement, labeler: undefined })).toEqual({ kind: "unverified" });
  });

  it("never trusts a tasks trigger, which an answer run starts itself", () => {
    const tasks: PlanTrigger = {
      issue: 42,
      kind: "tasks",
      deliveryId: "answer-42-a-tasks",
      tip: "a".repeat(40),
    };
    expect(planAuthority(tasks)).toEqual({ kind: "unverified" });
    // Named after the answer run's own id, so a retried step finds its run.
    expect(planRunId(tasks)).toBe("tasks-42-answer-42-a-tasks");
    // It takes the pending slot only while it is empty, and never displaces a run in it.
    expect(
      decide({ active: "answer-42-a", pending: null }, planRunId(tasks), "unverified"),
    ).toEqual({ action: "queue", replaces: null });
    expect(
      decide({ active: "answer-42-a", pending: "plan-42-c" }, planRunId(tasks), "unverified"),
    ).toEqual({ action: "keep-pending" });
  });

  it("trusts a bug hand-off as the factory's own event, with no sender to check", () => {
    const trigger: PlanTrigger = {
      issue: 42,
      kind: "bug",
      deliveryId: "triage-42-run",
      bug: {
        summary: "It crashes.",
        steps: "Run it.",
        evidence: "TypeError",
        rootCause: "",
        files: ["src/a.ts"],
        approved: true,
      },
    };
    expect(planAuthority(trigger)).toEqual({ kind: "event" });
    // The triage run's id names the run, so a redelivery dedupes.
    expect(planRunId(trigger)).toBe("bug-42-triage-42-run");
  });

  it("trusts the weekly upgrade as the factory's own event, with no sender to check", () => {
    const trigger = bumpTrigger({ issue: 43, week: "2026-12-08", deliveryId: "2026-12-08" });
    expect(trigger).toEqual({
      issue: 43,
      kind: "bump",
      deliveryId: "2026-12-08",
      week: "2026-12-08",
    });
    expect(planAuthority(trigger)).toEqual({ kind: "event" });
    // The cron's delivery id is the date, so a re-delivered cron finds the run it started.
    expect(planRunId(trigger)).toBe("bump-43-2026-12-08");
    expect(planRunId(trigger).length).toBeLessThanOrEqual(100);
    // A manual run's id is its own, so it never collides with the cron's.
    expect(
      planRunId(bumpTrigger({ issue: 43, week: "2026-12-08", deliveryId: "bump-manual-1" })),
    ).toBe("bump-43-bump-manual-1");
    // An event is trusted: it takes the pending slot, and replaces what waits in it.
    const busy = { active: "plan-43-a", pending: "advance-43-b" };
    expect(decide(busy, planRunId(trigger), planAuthority(trigger).kind)).toEqual({
      action: "queue",
      replaces: "advance-43-b",
    });
  });

  it("never lets a labeler who cannot push take or displace the pending slot", () => {
    const authority = planAuthority({
      issue: 42,
      kind: "approve",
      deliveryId: DELIVERY,
      labeler: "tess",
    }).kind;
    const busy = { active: "plan-42-a", pending: null };
    expect(decide(busy, "approve-42-b", authority)).toEqual({ action: "check" });
    expect(decide(busy, "approve-42-b", authority, false)).toEqual({ action: "keep-pending" });
    const pending = { active: "plan-42-a", pending: "plan-42-c" };
    expect(decide(pending, "approve-42-b", authority, false)).toEqual({ action: "keep-pending" });
  });
});

describe("triggerLabel", () => {
  it("names the label each trigger adds", () => {
    expect(triggerLabel("plan")).toBe("plan: run");
    expect(triggerLabel("approve")).toBe("plan: approved");
    expect(triggerLabel("implement")).toBe("implement: run");
  });
});

describe("implement: run", () => {
  it("starts an implement run, with the sender as the labeler the queue and the run check", () => {
    const routed = route("issues", labeled("Implement: Run"), REPO, DELIVERY);
    expect(routed).toEqual({
      trigger: { issue: 42, kind: "implement", deliveryId: DELIVERY, labeler: "bob" },
    });
    const trigger = (routed as { trigger: PlanTrigger }).trigger;
    expect(planAuthority(trigger)).toEqual({ kind: "writer", login: "bob" });
    expect(planRunId(trigger)).toBe(`implement-42-${DELIVERY}`);
    // A labeler who cannot push never takes or displaces the pending slot.
    const busy = { active: "plan-42-a", pending: "plan-42-c" };
    expect(decide(busy, planRunId(trigger), "writer", false)).toEqual({ action: "keep-pending" });
  });

  it("ignores a bot's label, a closed issue, a pull request and other implement: labels", () => {
    expect(
      route("issues", labeled("implement: run", { sender: "x[bot]" }), REPO, DELIVERY),
    ).toEqual({ ignore: "sender x[bot] is a bot" });
    expect(route("issues", labeled("implement: run", { state: "closed" }), REPO, DELIVERY)).toEqual(
      { ignore: "issue is closed" },
    );
    expect(route("issues", labeled("implement: run", { pr: true }), REPO, DELIVERY)).toEqual({
      ignore: "pull request",
    });
    expect(route("issues", labeled("implement: later"), REPO, DELIVERY)).toHaveProperty("ignore");
  });

  it("matches every implement: label, in any case", () => {
    for (const name of ["implement: run", "Implement: Other", " IMPLEMENT:x"]) {
      expect(isImplementLabel(name)).toBe(true);
    }
    for (const name of ["implement", "triage: implement", "plan: run"]) {
      expect(isImplementLabel(name)).toBe(false);
    }
  });
});

describe("routeAnswer", () => {
  const SHA = "0123456789abcdef0123456789abcdef01234567";
  const status = [
    "<!-- oxc-factory:direction issue=42 -->",
    `<!-- oxc-factory:revision sha=${SHA} -->`,
    "Question q1: Which?",
    "- [ ] **q1 a.** x",
    "- [x] **q1 b.** y (recommended)",
    "- [ ] **q1 other.** Other",
    planBoxLine(),
  ].join("\n");

  function comment(
    action: string,
    body: string,
    options: {
      sender?: string;
      author?: string;
      from?: string;
      labels?: string[];
      state?: string;
      pr?: boolean;
    } = {},
  ): WebhookPayload {
    const sender = options.sender ?? "bob";
    const author = options.author ?? "oxc-factory[bot]";
    return {
      action,
      sender: { login: sender, type: sender.endsWith("[bot]") ? "Bot" : "User" },
      repository: { full_name: REPO },
      issue: {
        number: 42,
        state: options.state ?? "open",
        labels: (options.labels ?? ["plan: ready"]).map((name) => ({ name })),
        ...(options.pr ? { pull_request: {} } : {}),
      },
      comment: {
        id: 7,
        body,
        user: { login: author, type: author.endsWith("[bot]") ? "Bot" : "User" },
        updated_at: "2026-12-04T03:00:00Z",
      },
      ...(options.from === undefined ? {} : { changes: { body: { from: options.from } } }),
    };
  }
  const ticked = status.replace("- [ ] **q1 a.**", "- [x] **q1 a.**");

  it("turns a tick in the status comment into an answer trigger", () => {
    expect(
      route("issue_comment", comment("edited", ticked, { from: status }), REPO, DELIVERY),
    ).toEqual({
      trigger: {
        issue: 42,
        kind: "answer",
        deliveryId: DELIVERY,
        sender: "bob",
        edit: {
          comment: 7,
          revision: SHA,
          ticks: [{ kind: "option", question: "q1", choice: "a" }],
          at: "2026-12-04T03:00:00Z",
        },
      },
    });
  });

  it("turns a tick of a questions revision's plan box into an answer trigger", () => {
    const box = planBoxLine();
    const planTicked = status.replace(box, box.replace("- [ ]", "- [x]"));
    expect(
      route("issue_comment", comment("edited", planTicked, { from: status }), REPO, DELIVERY),
    ).toEqual({
      trigger: {
        issue: 42,
        kind: "answer",
        deliveryId: DELIVERY,
        sender: "bob",
        edit: {
          comment: 7,
          revision: SHA,
          ticks: [{ kind: "plan" }],
          at: "2026-12-04T03:00:00Z",
        },
      },
    });
  });

  it("turns a quote-reply of a question into an answer trigger", () => {
    const reply = comment("created", "> Question q1: Which?\n\nNeither: do z.", { author: "bob" });
    expect(route("issue_comment", reply, REPO, DELIVERY)).toEqual({
      trigger: { issue: 42, kind: "answer", deliveryId: DELIVERY, sender: "bob", comment: 7 },
    });
  });

  it("turns a quote-reply of a task into an answer trigger", () => {
    const reply = comment("created", "> Task t02: Add it\n\nSplit it in two.", { author: "bob" });
    expect(route("issue_comment", reply, REPO, DELIVERY)).toEqual({
      trigger: { issue: 42, kind: "answer", deliveryId: DELIVERY, sender: "bob", comment: 7 },
    });
  });

  it("turns a comment with an exact Hold: line into a hold advance", () => {
    const hold = comment("created", "Hold: t02 t03", { author: "bob" });
    expect(route("issue_comment", hold, REPO, DELIVERY)).toEqual({
      trigger: {
        issue: 42,
        kind: "advance",
        reason: "hold",
        deliveryId: DELIVERY,
        sender: "bob",
        comment: 7,
      },
    });
  });

  it("reads a Hold: line as a command, or as prose, when it is not a line of its own", () => {
    // A command comes first: it changes the board, and the run reads it as a command.
    const command = comment("created", "/plan edit t02 Hold: t03", { author: "bob" });
    expect(route("issue_comment", command, REPO, DELIVERY)).toMatchObject({
      trigger: { kind: "amend", comment: 7 },
    });
    // A `tNN` in prose, or a quoted Hold line, holds nothing and quotes no line.
    const ignored = (body: string) =>
      "ignore" in
      route("issue_comment", comment("created", body, { author: "bob" }), REPO, DELIVERY);
    expect(ignored("Hold t02 until I look")).toBe(true);
    expect(ignored("Please hold t02")).toBe(true);
    expect(ignored("> Hold: t02\n\nIt does.")).toBe(true);
    expect(ignored("**Hold: t02**")).toBe(true);
  });

  it("turns the deletion of a comment that held a task into a hold advance, which lifts it", () => {
    for (const body of ["Hold: t02", "> Task t02: Add it\n\nWait for t01."]) {
      expect(
        route("issue_comment", comment("deleted", body, { author: "bob" }), REPO, DELIVERY),
      ).toEqual({
        trigger: {
          issue: 42,
          kind: "advance",
          reason: "hold",
          deliveryId: DELIVERY,
          sender: "bob",
          comment: 7,
        },
      });
    }
  });

  it("routes no deletion of a comment that held nothing, or of a bot's comment", () => {
    const ignored = (payload: WebhookPayload) =>
      "ignore" in route("issue_comment", payload, REPO, DELIVERY);
    expect(ignored(comment("deleted", "Thanks, that works.", { author: "bob" }))).toBe(true);
    expect(ignored(comment("deleted", "t02 looks wrong to me", { author: "bob" }))).toBe(true);
    // A bot's comment never holds, whoever deletes it, and a bot's delivery starts nothing.
    expect(ignored(comment("deleted", "Hold: t02", { author: "oxc-factory[bot]" }))).toBe(true);
    expect(ignored(comment("deleted", "Hold: t02", { author: "bob", sender: "x[bot]" }))).toBe(
      true,
    );
    // A deletion elsewhere starts nothing: no plan label, a closed issue, a pull request.
    expect(ignored(comment("deleted", "Hold: t02", { author: "bob", labels: [] }))).toBe(true);
    expect(ignored(comment("deleted", "Hold: t02", { author: "bob", state: "closed" }))).toBe(true);
    expect(ignored(comment("deleted", "Hold: t02", { author: "bob", pr: true }))).toBe(true);
  });

  it("leaves a captain mention to the captain, even one that quotes a question", () => {
    const mention = comment("created", `${CAPTAIN_COMMAND} is #42 solved?`, { author: "bob" });
    expect("ignore" in route("issue_comment", mention, REPO, DELIVERY)).toBe(true);
    const quoting = comment("created", `${CAPTAIN_COMMAND}\n\n> Question q1: Which?\n\nb`, {
      author: "bob",
    });
    expect("ignore" in route("issue_comment", quoting, REPO, DELIVERY)).toBe(true);
  });

  it("ignores everything else", () => {
    const ignored = (payload: WebhookPayload) =>
      "ignore" in route("issue_comment", payload, REPO, DELIVERY);
    // An edit that ticked nothing, unticked a box, or had no `changes`.
    expect(ignored(comment("edited", status, { from: status }))).toBe(true);
    expect(ignored(comment("edited", status, { from: ticked }))).toBe(true);
    expect(ignored(comment("edited", ticked))).toBe(true);
    // An edit with no time to record the answer at.
    const timeless = comment("edited", ticked, { from: status });
    delete timeless.comment!.updated_at;
    expect(ignored(timeless)).toBe(true);
    // An edit of someone else's comment, or of a bot comment without the status marker.
    expect(ignored(comment("edited", ticked, { from: status, author: "carol" }))).toBe(true);
    expect(
      ignored(
        comment("edited", ticked.replace("issue=42", "issue=43"), {
          from: status.replace("issue=42", "issue=43"),
        }),
      ),
    ).toBe(true);
    // A bot's edit: the factory's own re-render.
    expect(ignored(comment("edited", ticked, { from: status, sender: "x[bot]" }))).toBe(true);
    // A comment that quotes no question, or on an issue without a plan label, closed, or a PR.
    expect(ignored(comment("created", "> Question\nhi", { author: "bob" }))).toBe(true);
    const reply = "> Question q1: Which?\nz";
    expect(ignored(comment("created", reply, { author: "bob", labels: [] }))).toBe(true);
    expect(ignored(comment("created", reply, { author: "bob", state: "closed" }))).toBe(true);
    expect(ignored(comment("created", reply, { author: "bob", pr: true }))).toBe(true);
    expect(ignored(comment("deleted", reply, { author: "bob" }))).toBe(true);
  });

  it("turns a writer's /plan command into an amend trigger: the comment id and the body's sha256", () => {
    for (const body of [
      "/plan add Split the parser out",
      "  /plan edit t02 Keep the old flag\nand test it",
      "/PLAN DROP T03",
      "\n/plan confirm t04",
    ]) {
      const routed = route(
        "issue_comment",
        comment("created", body, { author: "bob" }),
        REPO,
        DELIVERY,
      );
      // Only the id and the hash: no body and no parsed command, which the run reads again.
      expect(routed).toEqual({
        trigger: {
          issue: 42,
          kind: "amend",
          deliveryId: DELIVERY,
          sender: "bob",
          comment: 7,
          sha256: planCommandSha256(body),
        },
      });
    }
  });

  it("routes a /plan command before the quote check, on any plan label", () => {
    const quoting = "/plan edit t02 Split it\n> Task t02: Add it\n\nas above";
    expect(
      route("issue_comment", comment("created", quoting, { author: "bob" }), REPO, DELIVERY),
    ).toMatchObject({ trigger: { kind: "amend", comment: 7 } });
    for (const labels of [["plan: approved"], ["plan: building"], ["plan: stop"]]) {
      const routed = route(
        "issue_comment",
        comment("created", "/plan drop t03", { author: "bob", labels }),
        REPO,
        DELIVERY,
      );
      expect(routed).toMatchObject({ trigger: { kind: "amend" } });
    }
  });

  it("routes no /plan comment that is not a person's command on an open plan issue", () => {
    const ignored = (payload: WebhookPayload) =>
      "ignore" in route("issue_comment", payload, REPO, DELIVERY);
    const command = "/plan drop t03";
    // A bot's comment, as its sender or as its author.
    expect(ignored(comment("created", command, { sender: "x[bot]", author: "x[bot]" }))).toBe(true);
    expect(ignored(comment("created", command, { author: "x[bot]" }))).toBe(true);
    // A captain request stays the captain's, whatever it holds.
    expect(ignored(comment("created", `${CAPTAIN_COMMAND} ${command}`, { author: "bob" }))).toBe(
      true,
    );
    expect(ignored(comment("created", `${CAPTAIN_COMMAND}\n${command}`, { author: "bob" }))).toBe(
      true,
    );
    // A closed issue, an issue with no plan label, a pull request.
    expect(ignored(comment("created", command, { author: "bob", state: "closed" }))).toBe(true);
    expect(ignored(comment("created", command, { author: "bob", labels: [] }))).toBe(true);
    expect(ignored(comment("created", command, { author: "bob", labels: ["bug"] }))).toBe(true);
    expect(ignored(comment("created", command, { author: "bob", pr: true }))).toBe(true);
    // An edit or a deletion of a command, which the run of its own delivery reads live.
    expect(ignored(comment("edited", command, { author: "bob", from: "/plan drop t02" }))).toBe(
      true,
    );
    expect(ignored(comment("deleted", command, { author: "bob" }))).toBe(true);
    // A comment that only mentions the command, or a shape the parser does not read.
    expect(ignored(comment("created", `Should we ${command}?`, { author: "bob" }))).toBe(true);
    expect(ignored(comment("created", "/plan add", { author: "bob" }))).toBe(true);
    expect(ignored(comment("created", "/plan drop t03 t04", { author: "bob" }))).toBe(true);
    // A command with no comment id names nothing the run could read.
    const anonymous = comment("created", command, { author: "bob" });
    delete anonymous.comment!.id;
    expect(ignored(anonymous)).toBe(true);
  });

  it("gives an amend's sender to the queue to check as a writer, outside the label kinds", () => {
    const trigger: PlanTrigger = {
      issue: 42,
      kind: "amend",
      deliveryId: "d",
      sender: "bob",
      comment: 7,
      sha256: "a".repeat(64),
    };
    expect(planAuthority(trigger)).toEqual({ kind: "writer", login: "bob" });
    expect(planAuthority({ ...trigger, sender: undefined })).toEqual({ kind: "unverified" });
    expect(planRunId(trigger)).toBe("amend-42-d");
    expect(PLAN_COMMAND).toBe("/plan");
    // @ts-expect-error -- an amend is no label kind: no label starts it, and no labeler is checked.
    expect(triggerLabel("amend")).not.toBe("");
  });

  it("gives the sender's write access to the queue to check, and its own run id", () => {
    const trigger: PlanTrigger = { issue: 42, kind: "answer", deliveryId: "d", sender: "bob" };
    expect(planAuthority(trigger)).toEqual({ kind: "writer", login: "bob" });
    expect(planAuthority({ ...trigger, sender: undefined })).toEqual({ kind: "unverified" });
    expect(planRunId(trigger)).toBe("answer-42-d");
  });
});

describe("plan: stop", () => {
  it("starts an advance, which the queue does not trust", () => {
    const routed = route("issues", labeled("Plan: Stop"), REPO, DELIVERY);
    expect(routed).toEqual({
      trigger: { issue: 42, kind: "advance", reason: "stop", deliveryId: DELIVERY, labeler: "bob" },
    });
    const trigger = (routed as { trigger: PlanTrigger }).trigger;
    expect(planAuthority(trigger)).toEqual({ kind: "unverified" });
    // Dropped behind a pending run, which advances the board anyway; never displaces it.
    expect(decide({ active: "a", pending: "p" }, "x", planAuthority(trigger).kind)).toEqual({
      action: "keep-pending",
    });
  });

  it("ignores a bot's stop and one on a closed issue", () => {
    expect(
      "ignore" in route("issues", labeled("plan: stop", { sender: "x[bot]" }), REPO, DELIVERY),
    ).toBe(true);
    expect(
      "ignore" in route("issues", labeled("plan: stop", { state: "closed" }), REPO, DELIVERY),
    ).toBe(true);
  });
});

describe("close-out boxes", () => {
  const TIP = "e".repeat(40);
  const status = [
    "<!-- oxc-factory:direction issue=42 -->",
    statusRevisionMarker(TIP),
    "Question q1: Which?",
    "- [x] **q1 b.** y (recommended)",
    `- [ ] ${doneLabel("t02")} My pull request for t02 is merged`,
    `- [ ] ${doneLabel("t03")} My pull request for t03 is merged`,
  ].join("\n");
  const ticked = status.replace(`- [ ] ${doneLabel("t02")}`, `- [x] ${doneLabel("t02")}`);

  it("reads the status a comment shows and the boxes an edit ticked", () => {
    expect(shownStatus(status)).toBe(TIP);
    expect(shownStatus(`${status}\n${statusRevisionMarker("f".repeat(40))}`)).toBe(null);
    expect(doneBoxes(ticked)).toEqual(
      new Map([
        ["t02", true],
        ["t03", false],
      ]),
    );
    expect(doneTicks(status, ticked)).toEqual(["t02"]);
    expect(doneTicks(ticked, status)).toEqual([]);
    // A box listed twice is not the factory's.
    expect(doneTicks(status, `${ticked}\n- [x] ${doneLabel("t02")} again`)).toEqual([]);
  });

  function edit(from: string, to: string, sender = "bob"): WebhookPayload {
    return {
      action: "edited",
      sender: { login: sender, type: "User" },
      repository: { full_name: REPO },
      issue: { number: 42, state: "open", labels: [{ name: "plan: building" }] },
      comment: {
        id: 7,
        body: to,
        user: { login: "oxc-factory[bot]", type: "Bot" },
        updated_at: "2026-12-04T03:00:00Z",
      },
      changes: { body: { from } },
    };
  }

  it("turns a tick of a close-out box into a close-out advance, which never displaces a run", () => {
    const routed = route("issue_comment", edit(status, ticked), REPO, DELIVERY);
    expect(routed).toEqual({
      trigger: {
        issue: 42,
        kind: "advance",
        reason: "close-out",
        deliveryId: DELIVERY,
        sender: "bob",
        closeOut: { comment: 7, status: TIP, tasks: ["t02"], at: "2026-12-04T03:00:00Z" },
      },
    });
    const trigger = (routed as { trigger: PlanTrigger }).trigger;
    const authority = planAuthority(trigger).kind;
    expect(authority).toBe("unverified");
    // A writer's pending `plan: run` stays; the run it starts ends by advancing the board.
    const pending = { active: "plan-42-a", pending: "plan-42-c" };
    expect(decide(pending, planRunId(trigger), authority)).toEqual({ action: "keep-pending" });
    expect(decide({ active: null, pending: "plan-42-c" }, planRunId(trigger), authority)).toEqual({
      action: "start-pending",
      queueAfter: true,
    });
    // It may take an empty slot behind the active run.
    expect(decide({ active: "plan-42-a", pending: null }, planRunId(trigger), authority)).toEqual({
      action: "queue",
      replaces: null,
    });
  });

  it("keeps a close-out ticked with an answer, which an approved board no longer records", () => {
    const both = ticked.replace("- [x] **q1 b.**", "- [ ] **q1 b.**\n- [x] **q1 a.**");
    const routed = route("issue_comment", edit(status, both), REPO, DELIVERY);
    expect((routed as { trigger: PlanTrigger }).trigger).toMatchObject({
      kind: "advance",
      reason: "close-out",
      closeOut: { comment: 7, status: TIP, tasks: ["t02"] },
    });
  });

  it("keeps an answer ticked with a close-out box on a comment that shows no build status", () => {
    const unbuilt = status.replace(`${statusRevisionMarker(TIP)}\n`, "");
    const both = unbuilt
      .replace(`- [ ] ${doneLabel("t02")}`, `- [x] ${doneLabel("t02")}`)
      .replace("- [x] **q1 b.**", "- [ ] **q1 b.**\n- [x] **q1 a.**");
    const routed = route("issue_comment", edit(unbuilt, both), REPO, DELIVERY);
    expect((routed as { trigger: PlanTrigger }).trigger.kind).toBe("answer");
  });
});

describe("personBuildLine", () => {
  it("reads the first line that is exactly `Builds #<n> t<NN>`", () => {
    expect(personBuildLine("Builds #176 t04")).toEqual({ issue: 176, task: "t04" });
    expect(personBuildLine("Closes it out.\n\nBuilds #7 t01\n\nThanks.")).toEqual({
      issue: 7,
      task: "t01",
    });
    expect(personBuildLine("Builds #7 t01\r\nBuilds #8 t02")).toEqual({ issue: 7, task: "t01" });
  });

  it("renders the line it reads back, from the issue and task a person names", () => {
    expect(personBuildLineText("176", "t04")).toBe("Builds #176 t04");
    expect(personBuildLine(personBuildLineText("176", "t04"))).toEqual({ issue: 176, task: "t04" });
    // What the reference shows: the shape, with the placeholders a prompt reads.
    expect(personBuildLineText("<n>", "t<NN>")).toBe("Builds #<n> t<NN>");
  });

  it("reads nothing looser than that line", () => {
    for (const body of [
      "",
      "Builds #176 t04.\n",
      "Builds #176 t04 and more",
      " Builds #176 t04",
      "Builds  #176 t04",
      "Builds #176  t04",
      "Builds #176 t4",
      "Builds #176 t004",
      "Builds #0176 t04",
      "Builds #0 t04",
      "builds #176 t04",
      "Fixes #176 t04",
      "> Builds #176 t04",
      "- Builds #176 t04",
      "Builds #176 t04 #177 t05",
    ]) {
      expect(personBuildLine(body)).toBe(null);
    }
  });
});

describe("routeBuildClosed", () => {
  function closed(
    ref: string,
    options: {
      headRepo?: string | null;
      action?: string;
      repo?: string;
      merged?: boolean;
      body?: string;
    } = {},
  ): WebhookPayload {
    const headRepo = options.headRepo === undefined ? REPO : options.headRepo;
    return {
      action: options.action ?? "closed",
      sender: { login: "bob", type: "User" },
      repository: { full_name: options.repo ?? REPO },
      pull_request: {
        number: 9,
        state: "closed",
        ...(options.merged === undefined ? {} : { merged: options.merged }),
        ...(options.body === undefined ? {} : { body: options.body }),
        head: { ref, ...(headRepo === null ? { repo: null } : { repo: { full_name: headRepo } }) },
      } as WebhookPayload["pull_request"],
    };
  }

  it("names the build branch's issue and task", () => {
    expect(buildBranch(42, "t03")).toBe("factory/build-42-t03");
    expect(parseBuildBranch("factory/build-42-t03")).toEqual({ issue: 42, task: "t03" });
    for (const ref of [
      "factory/build-0-t01",
      "factory/build-42-t1",
      "factory/build-42-t01/x",
      "factory/triage-42",
    ]) {
      expect(parseBuildBranch(ref)).toBe(null);
    }
  });

  it("starts an untrusted advance of the issue's board when a build pull request closes", () => {
    const routed = routeBuildClosed(
      "pull_request_target",
      closed("factory/build-42-t01"),
      REPO,
      DELIVERY,
    );
    expect(routed).toEqual({
      trigger: { issue: 42, kind: "advance", reason: "pr-closed", pr: 9, deliveryId: DELIVERY },
    });
    expect(planAuthority((routed as { trigger: PlanTrigger }).trigger)).toEqual({
      kind: "unverified",
    });
  });

  it("starts an advance of the issue a person's merged pull request names in its body", () => {
    const routed = routeBuildClosed(
      "pull_request",
      closed("person/t04", { merged: true, body: "Some work.\n\nBuilds #176 t04\n" }),
      REPO,
      DELIVERY,
    );
    expect(routed).toEqual({
      trigger: {
        issue: 176,
        kind: "advance",
        reason: "person-pr",
        pr: 9,
        deliveryId: DELIVERY,
      },
    });
    expect(planAuthority((routed as { trigger: PlanTrigger }).trigger)).toEqual({
      kind: "unverified",
    });
  });

  it("keeps the build branch's route first, whatever the body says", () => {
    const routed = routeBuildClosed(
      "pull_request_target",
      closed("factory/build-42-t01", { merged: true, body: "Builds #176 t04" }),
      REPO,
      DELIVERY,
    );
    expect((routed as { trigger: PlanTrigger }).trigger).toMatchObject({
      issue: 42,
      reason: "pr-closed",
    });
  });

  it("ignores a person's pull request that closed unmerged, or names no task", () => {
    const ignored = (payload: WebhookPayload) =>
      "ignore" in routeBuildClosed("pull_request", payload, REPO, DELIVERY);
    expect(ignored(closed("person/t04", { merged: false, body: "Builds #176 t04" }))).toBe(true);
    expect(ignored(closed("person/t04", { body: "Builds #176 t04" }))).toBe(true);
    expect(ignored(closed("person/t04", { merged: true, body: "No line here." }))).toBe(true);
    expect(ignored(closed("person/t04", { merged: true }))).toBe(true);
  });

  it("ignores other pull requests, forks, other events and other repositories", () => {
    const ignored = (event: string, payload: WebhookPayload) =>
      "ignore" in routeBuildClosed(event, payload, REPO, DELIVERY);
    expect(ignored("pull_request_target", closed("factory/triage-42"))).toBe(true);
    expect(
      ignored("pull_request_target", closed("factory/build-42-t01", { headRepo: "eve/fork" })),
    ).toBe(true);
    expect(ignored("pull_request_target", closed("factory/build-42-t01", { headRepo: null }))).toBe(
      true,
    );
    expect(
      ignored("pull_request_target", closed("factory/build-42-t01", { action: "opened" })),
    ).toBe(true);
    expect(ignored("pull_request_target", closed("factory/build-42-t01", { repo: "x/y" }))).toBe(
      true,
    );
    expect(ignored("issues", closed("factory/build-42-t01"))).toBe(true);
  });
});

describe("routeDefaultBranchMerged", () => {
  function mergedPull(
    options: {
      merged?: boolean;
      headRef?: string;
      headRepo?: string | null;
      baseRef?: string;
      defaultBranch?: string;
      sender?: string;
      action?: string;
      repo?: string;
      body?: string;
    } = {},
  ): WebhookPayload {
    const headRepo = options.headRepo === undefined ? REPO : options.headRepo;
    const sender = options.sender ?? "bob";
    return {
      action: options.action ?? "closed",
      sender: { login: sender, type: sender.endsWith("[bot]") ? "Bot" : "User" },
      repository: { full_name: options.repo ?? REPO },
      pull_request: {
        number: 300,
        state: "closed",
        merged: options.merged ?? true,
        body: options.body ?? "",
        head: {
          ref: options.headRef ?? "feature/thing",
          ...(headRepo === null ? { repo: null } : { repo: { full_name: headRepo } }),
        },
        base: {
          ref: options.baseRef ?? "main",
          repo: { default_branch: options.defaultBranch ?? "main" },
        },
      } as WebhookPayload["pull_request"],
    };
  }

  it("returns the merged pull request's number, head ref and body, and reads nothing", () => {
    for (const event of ["pull_request", "pull_request_target"]) {
      expect(routeDefaultBranchMerged(event, mergedPull({ body: "Some work.\n" }), REPO)).toEqual({
        merged: { number: 300, headRef: "feature/thing", body: "Some work.\n" },
      });
    }
  });

  it("answers for a build branch's merge too, so both routes fire for one delivery", () => {
    const payload = mergedPull({ headRef: "factory/build-42-t01" });
    expect(routeDefaultBranchMerged("pull_request", payload, REPO)).toEqual({
      merged: { number: 300, headRef: "factory/build-42-t01", body: "" },
    });
    expect(routeBuildClosed("pull_request", payload, REPO, DELIVERY)).toEqual({
      trigger: { issue: 42, kind: "advance", reason: "pr-closed", pr: 300, deliveryId: DELIVERY },
    });
  });

  it("ignores a closed unmerged pull request, another base branch and another repository", () => {
    const ignored = (payload: WebhookPayload) =>
      "ignore" in routeDefaultBranchMerged("pull_request", payload, REPO);
    expect(ignored(mergedPull({ merged: false }))).toBe(true);
    expect(ignored(mergedPull({ baseRef: "release" }))).toBe(true);
    expect(ignored(mergedPull({ defaultBranch: "trunk" }))).toBe(true);
    expect(ignored(mergedPull({ repo: "x/y" }))).toBe(true);
  });

  it("ignores a bot's delivery, a head in another repository, other actions and events", () => {
    const ignored = (event: string, payload: WebhookPayload) =>
      "ignore" in routeDefaultBranchMerged(event, payload, REPO);
    expect(ignored("pull_request", mergedPull({ sender: "oxc-captain[bot]" }))).toBe(true);
    expect(ignored("pull_request", mergedPull({ headRepo: "eve/fork" }))).toBe(true);
    expect(ignored("pull_request", mergedPull({ headRepo: null }))).toBe(true);
    expect(ignored("pull_request", mergedPull({ action: "opened" }))).toBe(true);
    expect(ignored("issues", mergedPull())).toBe(true);
    expect(ignored("issue_comment", mergedPull())).toBe(true);
  });
});

describe("liveStatus", () => {
  const CURRENT = "oxc-factory[bot]";
  const FORMER = "oxc-captain[bot]";
  const own = [CURRENT, FORMER] as const;
  const status = (id: number, login: string, issue = 42) => ({
    id,
    user: { login },
    body: `${statusMarker(issue)}\nThe board.`,
  });

  it("reads a former App's status comment while the current App has posted none", () => {
    // What a switch does today: with the current App alone, the board shows no status comment.
    expect(liveStatus([status(1, FORMER)], [CURRENT], 42)).toBeNull();
    expect(liveStatus([status(1, FORMER)], own, 42)?.id).toBe(1);
  });

  it("reads the current App's once it has posted one beside the former App's", () => {
    expect(liveStatus([status(1, FORMER), status(2, CURRENT)], own, 42)?.id).toBe(2);
  });

  it("never reads another bot's, or another issue's", () => {
    expect(liveStatus([status(1, "renovate[bot]")], own, 42)).toBeNull();
    expect(liveStatus([status(1, FORMER, 7)], own, 42)).toBeNull();
  });
});
