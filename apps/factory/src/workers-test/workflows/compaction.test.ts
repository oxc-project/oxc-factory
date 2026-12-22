/**
 * Compaction in workerd: a turn whose model call Workers AI refuses with 413 (a prompt past the
 * model's context window) is not the end of the run. `SandboxAgent.classifyChatError()` names the
 * 413 a `context_overflow`, Think compacts the conversation with the factory's own function
 * (`src/compaction.ts`, registered in `configureSession()`) and re-runs the turn, which then
 * returns its report.
 *
 * The run is the plan Workflow: after a questions round that asks nothing, the planner's turn
 * fills the conversation with tool output and reports a plan the factory refuses, and the fix
 * round's first call is the one that overflows. The fakes answer GitHub, the sandbox and the
 * model; the model's answers are scripted in the order the production code asks for them.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { planRunId, type PlanTrigger } from "../../plan/webhook.ts";
import { fakeSandbox } from "../fakes/container.ts";
import { fakeGitHub } from "../fakes/github.ts";
import { fakeModel } from "../fakes/model.ts";
import { reset, setupFakes, startRun, teardownFakes } from "../fakes/runs.ts";

const REPO = "oxc-project/oxc-factory";
const ISSUE = 7;

/** What the fix-plan prompt says, and what the overflow's answers are scripted by. */
const REFUSED = "The factory refused your plan";

/** The issue's body, which the plan prompt wraps in `<body>`: text no summary may repeat. */
const SECRET_BODY = "The issue's own body, which the planner read as data.";

/** The body of the extra skill the planner loads, which a summary must not repeat either. */
const SECRET_SKILL = "The skill's own body, which the planner loaded as data.";

/** A plan `validatePlan()` refuses: it depends on a task that is not there. */
const INVALID_PLAN = {
  summary: "Add a page to the website.",
  tasks: [
    {
      id: "t01",
      title: "Add the page",
      depends_on: ["t99"],
      files: ["apps/website/src/"],
      brief: "Add the page.",
      done: ["the page is served"],
      size: "S",
    },
  ],
  questions: [],
  out_of_scope: [],
};

/** A phrase of the questions round's prompt, which comes before the planner's turn. */
const DESIGN_TEST = "decide whether the plan depends on a design decision";

/** The questions round the planner returns: no design decision, so the run goes on to the plan. */
const NO_QUESTIONS = { summary: "Add a page to the website.", questions: [], outline: [] };

/** The plan the fix round reports: the same, without the dependency that is not a task. */
const PLAN = {
  ...INVALID_PLAN,
  tasks: [{ ...INVALID_PLAN.tasks[0], depends_on: [] }],
};

const TRIGGER: PlanTrigger = {
  issue: ISSUE,
  kind: "plan",
  deliveryId: "delivery-1",
  labeler: "maintainer",
};

describe("a turn that overflows its context window", () => {
  let head = "";

  beforeAll(setupFakes);
  afterAll(teardownFakes);
  beforeEach(async () => {
    reset();
    const github = fakeGitHub().seedRepository({ owner: "oxc-project", repo: "oxc-factory" });
    github.seedPermission("maintainer", "admin");
    head = await github.seedCommit({
      message: "Seed the repository",
      files: {
        "AGENTS.md": "# Agents\n",
        ".agents/skills/plan/SKILL.md": "---\nname: plan\ndescription: plan\n---\nPlan it.\n",
        ".agents/skills/plan/lint/SKILL.md": `---\nname: lint\ndescription: Run the linter.\n---\n${SECRET_SKILL}\n`,
        "apps/website/src/index.ts": "export {};\n",
      },
    });
    github.seedBranch("main", head);
    fakeSandbox()
      .scriptPrepare({ headSha: head })
      // Each read prints 20,000 characters: five of them take the conversation past the tokens a
      // compaction keeps, which is what a real turn's file reads do.
      .also([
        {
          command: /^bash -lc read-more$/,
          answer: { stdout: "x".repeat(10_000), stderr: "y".repeat(10_000) },
        },
      ]);
    fakeGitHub().seedIssue({
      number: ISSUE,
      title: "A direction",
      body: SECRET_BODY,
      labels: ["plan: run"],
      events: [{ event: "labeled", label: "plan: run", actor: "maintainer" }],
    });
    fakeModel().answer(
      // The questions round, which asks nothing. First, since its prompt names the issue too.
      {
        when: DESIGN_TEST,
        times: 1,
        toolCalls: [{ name: "think_final_answer", args: NO_QUESTIONS }],
      },
      // The planner's turn: a skill load, five file reads, then a plan the factory refuses.
      {
        when: "A direction",
        times: 1,
        toolCalls: [{ name: "activate_skill", args: { name: "lint" } }],
      },
      {
        when: "A direction",
        times: 5,
        toolCalls: [{ name: "run_command", args: { command: "read-more" } }],
      },
      {
        when: "A direction",
        times: 1,
        toolCalls: [{ name: "think_final_answer", args: INVALID_PLAN }],
      },
      // The fix round's first call overflows: Workers AI answers 413 for the primary, and for the
      // fallback the primary's failure sends it to.
      { when: REFUSED, errorStatus: 413, times: 1 },
      { when: REFUSED, errorStatus: 413, times: 1 },
      // The summary the compaction asks for, and then the turn again, which reports the plan.
      {
        when: "Summarize this conversation",
        text: "The planner read the code and wrote a plan the factory refused for a dependency that is not a task.",
      },
      { when: REFUSED, toolCalls: [{ name: "think_final_answer", args: PLAN }] },
    );
  });

  it("compacts the conversation and re-runs the turn, which reports", async () => {
    const run = await startRun({
      workflow: "WORKFLOW_PLAN",
      agent: { binding: "PLAN_AGENT", name: `${REPO}#${ISSUE}` },
      id: planRunId(TRIGGER),
      params: TRIGGER,
    });
    try {
      expect(await run.step("validate-plan")).toMatchObject({ ok: false });
      expect(await run.step("fix-plan:submit")).toEqual({ submissionId: expect.any(String) });
      expect(await run.step("validate-fixed-plan")).toMatchObject({ ok: true });
      await run.waitForStatus("complete");
      expect(await run.output()).toMatchObject({ status: "published", tasks: 1 });
    } finally {
      await run.dispose();
    }

    const requests = fakeModel().requests.map((request) => request.lastUserText);
    // The fix round asked first, and Workers AI refused that call with a 413.
    const refused = requests.findIndex((text) => text.includes(REFUSED));
    expect(refused).toBeGreaterThan(-1);
    const summarized = requests.findIndex((text) => text.startsWith("Summarize this conversation"));
    expect(summarized).toBeGreaterThan(refused);
    // The turn ran again after the summary, from its own prompt, and reported the fixed plan.
    expect(requests.slice(summarized + 1).some((text) => text.includes(REFUSED))).toBe(true);

    // The summarize prompt holds the conversation's work, not the 20,000 characters of a read.
    const prompt = requests[summarized] ?? "";
    expect(prompt).toContain("[Tool: run_command]");
    expect(prompt).not.toContain("y".repeat(1000));
    // The issue the planner read is data its prompt wrapped (`<direction>`, `<body>`): the
    // summarize prompt records that a direction was there, and nothing of what it said.
    expect(prompt).toMatch(/\[wrapped data omitted: [^\]]*\bdirection\b[^\]]*\]/);
    expect(prompt).not.toContain(SECRET_BODY);
    // The skill the planner loaded is a note, not its text, and the turn's other tool calls stay.
    expect(prompt).toContain("skill `lint` was loaded");
    expect(prompt).not.toContain(SECRET_SKILL);
    // So is the repository's root guide, which came with the first command's answer.
    expect(prompt).toContain("[repository guides omitted: AGENTS.md]");
    expect(prompt).not.toContain("# Agents");
    expect(prompt).toContain("[Tool: run_command]");
  });
});
