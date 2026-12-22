import { describe, expect, it } from "vite-plus/test";
import {
  CAPTAIN_ACTION_NAMES,
  CAPTAIN_ACTION_TIERS,
  CAPTAIN_APPROVING_ACTIONS,
  MAX_APPROVING_ACTIONS,
  MAX_CROSS_REFERENCE_ACTIONS,
  MAX_OPEN_ISSUE_ACTIONS,
  MAX_TRIAGE_ACTIONS,
  captainActionCap,
  captainActionProblemReason,
  captainActionSchema,
  captainActionTier,
  captainActionsProblem,
  captainActionsSchema,
  captainLabel,
  captainVerbAction,
  isCaptainApprovingAction,
  renderCaptainActionCaps,
  renderCaptainActions,
  renderCaptainVerbs,
  type CaptainAction,
  type CaptainActionName,
} from "./actions.ts";

/** One action of each name, with the parameters that action needs. */
function action(name: CaptainActionName): CaptainAction {
  switch (name) {
    case "open_issue":
      return { action: name, title: "The command crashes", body: "It crashes on `vp test`." };
    case "triage":
      return { action: name, issue: 7 };
    case "cross_reference":
      return { action: name, number: 12, note: "The same bug as this request." };
    case "implement_run":
      return { action: name, issue: 7 };
    case "plan_run":
      return { action: name, issue: 7 };
  }
}

describe("the action list", () => {
  it("holds the five actions, and each one's tier is fixed in code", () => {
    expect([...CAPTAIN_ACTION_NAMES]).toEqual([
      "open_issue",
      "triage",
      "cross_reference",
      "implement_run",
      "plan_run",
    ]);
    expect(Object.keys(CAPTAIN_ACTION_TIERS).sort()).toEqual([...CAPTAIN_ACTION_NAMES].sort());
    expect(CAPTAIN_ACTION_TIERS).toEqual({
      open_issue: "safe-write",
      triage: "safe-write",
      cross_reference: "safe-write",
      implement_run: "approving",
      plan_run: "approving",
    });
    for (const name of CAPTAIN_ACTION_NAMES) {
      expect(captainActionTier(name)).toBe(CAPTAIN_ACTION_TIERS[name]);
      expect(isCaptainApprovingAction(name)).toBe(CAPTAIN_ACTION_TIERS[name] === "approving");
    }
    // The approving actions are exactly the ones whose tier says so, and the two a verb may ask for.
    expect(CAPTAIN_ACTION_NAMES.filter((name) => isCaptainApprovingAction(name))).toEqual([
      ...CAPTAIN_APPROVING_ACTIONS,
    ]);
  });

  it("is closed: an action outside the list fails, and so does a tier in a report", () => {
    expect([...captainActionSchema.options].map((option) => option.shape.action.value)).toEqual([
      ...CAPTAIN_ACTION_NAMES,
    ]);
    expect(captainActionSchema.safeParse({ action: "close", number: 7 }).success).toBe(false);
    expect(captainActionSchema.safeParse({ action: "push", branch: "main" }).success).toBe(false);
    // A skill cannot widen a tier, and neither can a report: the tier is code's, never a field.
    expect(
      captainActionSchema.safeParse({
        action: "open_issue",
        title: "A bug",
        body: "Body.",
        tier: "approving",
      }).success,
    ).toBe(false);
    // A parameter an action needs is required.
    expect(captainActionSchema.safeParse({ action: "open_issue", title: "A bug" }).success).toBe(
      false,
    );
    for (const name of CAPTAIN_ACTION_NAMES) {
      expect(Object.keys(action(name))).not.toContain("tier");
      expect(captainActionSchema.safeParse(action(name)).success).toBe(true);
    }
  });
});

describe("the caps", () => {
  it("keeps one open_issue, one approving action, one triage and three cross_reference", () => {
    expect([
      MAX_OPEN_ISSUE_ACTIONS,
      MAX_APPROVING_ACTIONS,
      MAX_TRIAGE_ACTIONS,
      MAX_CROSS_REFERENCE_ACTIONS,
    ]).toEqual([1, 1, 1, 3]);
    expect(captainActionCap("open_issue")).toBe(MAX_OPEN_ISSUE_ACTIONS);
    expect(captainActionCap("triage")).toBe(MAX_TRIAGE_ACTIONS);
    expect(captainActionCap("cross_reference")).toBe(MAX_CROSS_REFERENCE_ACTIONS);
    expect(captainActionCap("implement_run")).toBe(MAX_APPROVING_ACTIONS);
    expect(captainActionCap("plan_run")).toBe(MAX_APPROVING_ACTIONS);
  });

  it("allows a report up to every cap, and no more", () => {
    const allowed = [
      action("open_issue"),
      action("triage"),
      action("cross_reference"),
      action("cross_reference"),
      action("cross_reference"),
      action("implement_run"),
    ];
    expect(captainActionsProblem(allowed)).toBeNull();
    expect(captainActionsSchema.safeParse(allowed).success).toBe(true);
    expect(captainActionsProblem([])).toBeNull();
    expect(captainActionsSchema.safeParse([]).success).toBe(true);
  });

  it("refuses a second open_issue", () => {
    const actions = [action("open_issue"), action("open_issue")];
    expect(captainActionsProblem(actions)).toBe("too-many-open-issues");
    const parsed = captainActionsSchema.safeParse(actions);
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map((issue) => issue.message)).toEqual([
      captainActionProblemReason("too-many-open-issues"),
    ]);
    expect(parsed.error?.issues[0]?.path).toEqual([]);
  });

  it("refuses a second approving action, whether the two are the same or one of each", () => {
    for (const second of ["implement_run", "plan_run"] as const) {
      const actions = [action("implement_run"), action(second)];
      expect(captainActionsProblem(actions)).toBe("too-many-approving");
      const parsed = captainActionsSchema.safeParse(actions);
      expect(parsed.success).toBe(false);
      expect(parsed.error?.issues.map((issue) => issue.message)).toEqual([
        captainActionProblemReason("too-many-approving"),
      ]);
    }
    expect(captainActionsSchema.safeParse([action("plan_run"), action("plan_run")]).success).toBe(
      false,
    );
  });

  it("refuses a second triage", () => {
    const actions = [action("triage"), action("triage")];
    expect(captainActionsProblem(actions)).toBe("too-many-triage");
    expect(captainActionsSchema.safeParse(actions).success).toBe(false);
  });

  it("refuses a fourth cross_reference", () => {
    const three = [action("cross_reference"), action("cross_reference"), action("cross_reference")];
    expect(captainActionsProblem(three)).toBeNull();
    const four = [...three, action("cross_reference")];
    expect(captainActionsProblem(four)).toBe("too-many-cross-references");
    const parsed = captainActionsSchema.safeParse(four);
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map((issue) => issue.message)).toEqual([
      captainActionProblemReason("too-many-cross-references"),
    ]);
  });

  it("states each cap in a fixed phrase, never the model's words", () => {
    expect(captainActionProblemReason("too-many-open-issues")).toBe(
      `at most ${MAX_OPEN_ISSUE_ACTIONS} open_issue action per report`,
    );
    expect(captainActionProblemReason("too-many-triage")).toBe(
      `at most ${MAX_TRIAGE_ACTIONS} triage action per report`,
    );
    expect(captainActionProblemReason("too-many-cross-references")).toBe(
      `at most ${MAX_CROSS_REFERENCE_ACTIONS} cross_reference actions per report`,
    );
    expect(captainActionProblemReason("too-many-approving")).toBe(
      `at most ${MAX_APPROVING_ACTIONS} approving action per report: implement_run or plan_run, never both`,
    );
  });
});

describe("the verb gate", () => {
  it("maps fix and implement to implement_run, and plan and re-plan to plan_run", () => {
    expect(captainVerbAction("fix the flaky test")).toBe("implement_run");
    expect(captainVerbAction("implement a fix for #12")).toBe("implement_run");
    expect(captainVerbAction("plan the work on #12")).toBe("plan_run");
    expect(captainVerbAction("re-plan #12, it is too big")).toBe("plan_run");
  });

  it("reads an optional please, any case, and the punctuation a person writes", () => {
    expect(captainVerbAction("please fix it")).toBe("implement_run");
    expect(captainVerbAction("Please, plan #12")).toBe("plan_run");
    expect(captainVerbAction("  Please re-plan it")).toBe("plan_run");
    expect(captainVerbAction("Fix: the crash in #12")).toBe("implement_run");
    expect(captainVerbAction("IMPLEMENT it")).toBe("implement_run");
    // A mention a caller did not cut off is not the first word of the request.
    expect(captainVerbAction("@oxc-captain please fix it")).toBe("implement_run");
  });

  it("allows no approving action for any other first word", () => {
    for (const request of [
      "is #12 solved?",
      "what does t03 do?",
      "review this pull request",
      "triage #5",
      "open an issue about it",
      "close #12",
      "merge it",
      "the fix is in #12, is it not?",
      "constructor is broken",
      // A mention that runs into the word is no mention, as `isCaptainCommand()` reads it.
      "@oxc-captainfix it",
      "@oxc-captain, fix it",
      "please tell me",
      "please",
      "",
      "   ",
    ]) {
      expect(captainVerbAction(request)).toBeNull();
    }
  });
});

describe("captainLabel", () => {
  it("names the label each approving action adds, as the plan agent spells it", () => {
    expect(captainLabel("implement_run")).toBe("implement: run");
    expect(captainLabel("plan_run")).toBe("plan: run");
  });
});

describe("what a prompt renders", () => {
  it("lists each action with its tier and its cap, one line each", () => {
    const lines = renderCaptainActions().split("\n");
    expect(lines).toHaveLength(CAPTAIN_ACTION_NAMES.length);
    for (const [index, name] of CAPTAIN_ACTION_NAMES.entries()) {
      expect(lines[index]).toContain(`\`${name}\``);
      expect(lines[index]).toContain(`(${CAPTAIN_ACTION_TIERS[name]})`);
    }
    expect(lines[0]).toContain("At most one.");
    expect(lines[2]).toContain(`At most ${MAX_CROSS_REFERENCE_ACTIONS}.`);
  });

  it("states the caps and the verbs, built from the code that enforces them", () => {
    expect(renderCaptainActionCaps()).toContain(
      `${MAX_OPEN_ISSUE_ACTIONS} \`open_issue\`, ${MAX_APPROVING_ACTIONS} approving action`,
    );
    expect(renderCaptainActionCaps()).toContain(
      `${MAX_TRIAGE_ACTIONS} \`triage\` and ${MAX_CROSS_REFERENCE_ACTIONS} \`cross_reference\``,
    );
    expect(renderCaptainVerbs()).toBe(
      "`fix` and `implement` ask for `implement_run`, and `plan` and `re-plan` ask for `plan_run`",
    );
  });
});
