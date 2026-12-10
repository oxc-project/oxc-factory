import { describe, expect, it } from "vite-plus/test";
import { NO_POLICY } from "../policy.ts";
import { buildReport, renderReport } from "./report.ts";
import type { PlanCase } from "./case.ts";
import { scoreCase } from "./score.ts";
import {
  COMMAND_TIMEOUT_S,
  PLAN_TOOLS,
  REPORT_TOOL,
  resolveClonePath,
  runPlanCase,
  type EvalModel,
  type ModelAnswer,
  type ModelRequest,
  type ToolHost,
  type ToolResult,
} from "./harness.ts";
import { evalRunName } from "./run.ts";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const CLONE = "/tmp/factory-eval/repo";
const MODEL = "@cf/zai-org/glm-5.3";

const CASE: PlanCase = {
  id: "plan-121",
  agent: "plan",
  commit: COMMIT,
  input: {
    repo: "oxc-project/oxc-factory",
    issue: 121,
    title: "Measure models with an eval set",
    body: "The factory cannot say how well a model does an agent's work.",
  },
  expected: { kind: "plan" },
  caps: { steps: 4, fixRounds: 0 },
};

/** A plan that passes `validatePlan()` with the root below. */
const VALID_PLAN = {
  summary: "Run the eval against a model.",
  tasks: [
    {
      id: "t01",
      title: "The runner",
      depends_on: [],
      files: ["apps/factory/scripts/"],
      brief: "Drive a model through a planner case.",
      done: ["it runs"],
      size: "S",
    },
  ],
  questions: [],
  out_of_scope: [],
};

const ROOT = ["apps", "docs", "package.json"];

interface FakeHost extends ToolHost {
  commands: { command: string; timeoutSeconds: number }[];
  writes: { path: string; content: string }[];
  fetches: string[];
}

/** A stand-in for the clone: it records what the tools were asked to do, and touches nothing. */
function fakeHost(options: { stdout?: string } = {}): FakeHost {
  const commands: { command: string; timeoutSeconds: number }[] = [];
  const writes: { path: string; content: string }[] = [];
  const fetches: string[] = [];
  return {
    root: CLONE,
    commands,
    writes,
    fetches,
    async runCommand(command, timeoutSeconds) {
      commands.push({ command, timeoutSeconds });
      return { exitCode: 0, stdout: options.stdout ?? "", stderr: "" };
    },
    async writeFile(path, content) {
      writes.push({ path, content });
    },
    async fetchUrl(url) {
      fetches.push(url);
      return { status: 200, text: "release notes" };
    },
  };
}

/** A model that answers with the scripted steps in order, and records what it was asked. */
function scripted(answers: readonly ModelAnswer[]): {
  model: EvalModel;
  requests: ModelRequest[];
} {
  const requests: ModelRequest[] = [];
  const model: EvalModel = async (request) => {
    requests.push(request);
    const answer = answers[requests.length - 1];
    if (answer === undefined) throw new Error("the scripted model has no answer left");
    return answer;
  };
  return { model, requests };
}

function plan(overrides: Partial<PlanCase> = {}): PlanCase {
  return { ...CASE, ...overrides };
}

function run(options: { host?: FakeHost; model: EvalModel; limit?: number; entry?: PlanCase }) {
  return runPlanCase({
    case: options.entry ?? CASE,
    modelId: MODEL,
    model: options.model,
    tools: options.host ?? fakeHost(),
    skill: "Plan a direction into tasks, with file areas.",
    policy: NO_POLICY,
    root: ROOT,
    ...(options.limit === undefined ? {} : { limit: options.limit }),
  });
}

function promptOf(request: ModelRequest): string {
  const first = request.messages[0];
  if (first === undefined || first.role !== "user") throw new Error("no prompt");
  return first.text;
}

function resultsOf(request: ModelRequest): readonly ToolResult[] {
  const last = request.messages.at(-1);
  if (last === undefined || last.role !== "tool") throw new Error("no tool results");
  return last.results;
}

describe("runPlanCase", () => {
  it("builds the plan step's prompt from the case, and ends on the report", async () => {
    const { model, requests } = scripted([
      { text: "", calls: [{ name: REPORT_TOOL, input: VALID_PLAN }] },
    ]);
    const outcome = await run({ model });

    expect(outcome).toMatchObject({
      case: "plan-121",
      model: MODEL,
      agent: "plan",
      finished: true,
      reason: "",
    });
    expect(requests).toHaveLength(1);
    const request = requests[0]!;
    expect(request.system).toContain("oxc-factory **plan** agent");
    expect(request.requireToolCall).toBe(true);
    expect(request.tools.map((tool) => tool.name)).toEqual([
      ...PLAN_TOOLS.map((tool) => tool.name),
      REPORT_TOOL,
    ]);
    const prompt = promptOf(request);
    expect(prompt).toContain("Measure models with an eval set");
    expect(prompt).toContain("The factory cannot say how well a model does an agent's work.");
    expect(prompt).toContain("Plan a direction into tasks, with file areas.");
    expect(prompt).toContain(`commit ${COMMIT}`);
    // The prompts name the sandbox's `/workspace`; the harness names the clone instead.
    expect(prompt).toContain(CLONE);
    expect(prompt).not.toContain("/workspace");
    expect(request.system).not.toContain("/workspace");
    expect(request.tools[0]!.description).not.toContain("/workspace");
  });

  it("runs the tools the model asks for in the clone, and gives the results back", async () => {
    const host = fakeHost({ stdout: '{"name":"oxc-factory"}' });
    const { model, requests } = scripted([
      {
        text: "Reading the manifest.",
        calls: [
          { name: "run_command", input: { command: "cat package.json" } },
          {
            name: "write_file",
            input: { path: "notes/found.md", content: "it is a pnpm workspace" },
          },
        ],
      },
      { text: "", calls: [{ name: REPORT_TOOL, input: VALID_PLAN }] },
    ]);
    const outcome = await run({ host, model });

    expect(outcome.finished).toBe(true);
    expect(host.commands).toEqual([
      { command: "cat package.json", timeoutSeconds: COMMAND_TIMEOUT_S },
    ]);
    expect(host.writes).toEqual([
      { path: `${CLONE}/notes/found.md`, content: "it is a pnpm workspace" },
    ]);
    const second = requests[1]!;
    const assistant = second.messages[1];
    if (assistant === undefined || assistant.role !== "assistant") throw new Error("no answer");
    expect(assistant.text).toBe("Reading the manifest.");
    expect(assistant.calls.map((call) => call.name)).toEqual(["run_command", "write_file"]);
    const results = resultsOf(second);
    expect(results.map((result) => result.id)).toEqual(assistant.calls.map((call) => call.id));
    expect(results[0]!.output).toBe(
      '{"exitCode":0,"stdout":"{\\"name\\":\\"oxc-factory\\"}","stderr":""}',
    );
    expect(results[1]!.output).toBe(`Wrote ${CLONE}/notes/found.md`);
  });

  it("keeps the tail of a long command's output, as the sandbox tool does", async () => {
    const host = fakeHost({ stdout: `${"a".repeat(20_000)}the error` });
    const { model, requests } = scripted([
      { text: "", calls: [{ name: "run_command", input: { command: "vp run ready" } }] },
      { text: "", calls: [{ name: REPORT_TOOL, input: VALID_PLAN }] },
    ]);
    await run({ host, model });
    const output = resultsOf(requests[1]!)[0]!.output;
    expect(output).toContain("earlier characters truncated");
    expect(output).toContain("the error");
  });

  it("caps the turn at the limit, and gives its last step only the report", async () => {
    const answers = Array.from({ length: 3 }, () => ({
      text: "",
      calls: [{ name: "run_command", input: { command: "ls" } }],
    }));
    const { model, requests } = scripted(answers);
    const outcome = await run({ model, limit: 3 });

    expect(requests).toHaveLength(3);
    expect(requests.map((request) => request.tools.map((tool) => tool.name))).toEqual([
      [...PLAN_TOOLS.map((tool) => tool.name), REPORT_TOOL],
      [...PLAN_TOOLS.map((tool) => tool.name), REPORT_TOOL],
      [REPORT_TOOL],
    ]);
    expect(outcome.finished).toBe(false);
    expect(outcome.plan).toBeNull();
    expect(outcome.reason).toBe("the turn used its 3-step budget without a report");
  });

  it("uses the case's own cap when the run names none", async () => {
    const answers = Array.from({ length: CASE.caps.steps }, () => ({
      text: "",
      calls: [{ name: "run_command", input: { command: "ls" } }],
    }));
    const { model, requests } = scripted(answers);
    const outcome = await run({ model });
    expect(requests).toHaveLength(CASE.caps.steps);
    expect(outcome.reason).toContain(`${CASE.caps.steps}-step budget`);
  });

  it("does not finish when the model answers with text alone", async () => {
    const { model } = scripted([{ text: "I would plan it like this.", calls: [] }]);
    const outcome = await run({ model });
    expect(outcome.finished).toBe(false);
    expect(outcome.reason).toBe(
      "the model answered without a tool call: I would plan it like this.",
    );
  });

  it("does not finish when a model call throws", async () => {
    const model: EvalModel = async () => {
      throw new Error("413: context window exceeded");
    };
    const outcome = await run({ model });
    expect(outcome.finished).toBe(false);
    expect(outcome.reason).toBe("the model call failed: 413: context window exceeded");
  });

  it("does not finish when the report does not match the plan's schema", async () => {
    const { model } = scripted([
      { text: "", calls: [{ name: REPORT_TOOL, input: { summary: "", tasks: "none" } }] },
    ]);
    const outcome = await run({ model });
    expect(outcome.finished).toBe(false);
    expect(outcome.reason).toContain("the report did not match the plan's schema");
    expect(outcome.reason).toContain("tasks");
  });

  it("gives the model an error result for a URL off the fetch allowlist", async () => {
    const host = fakeHost();
    const { model, requests } = scripted([
      {
        text: "",
        calls: [
          { name: "fetch_url", input: { url: "https://example.com/notes" } },
          { name: "fetch_url", input: { url: "http://github.com/oxc-project/oxc-factory" } },
        ],
      },
      { text: "", calls: [{ name: REPORT_TOOL, input: VALID_PLAN }] },
    ]);
    const outcome = await run({ host, model });

    expect(outcome.finished).toBe(true);
    expect(host.fetches).toEqual([]);
    const results = resultsOf(requests[1]!);
    expect(results[0]!.output).toContain("Host example.com is not allowed");
    expect(results[1]!.output).toContain("Only https URLs are allowed");
  });

  it("reads an allowed URL, with its status and the head of its text", async () => {
    const host = fakeHost();
    const { model, requests } = scripted([
      {
        text: "",
        calls: [{ name: "fetch_url", input: { url: "https://api.github.com/repos/o/r/issues/1" } }],
      },
      { text: "", calls: [{ name: REPORT_TOOL, input: VALID_PLAN }] },
    ]);
    await run({ host, model });
    expect(host.fetches).toEqual(["https://api.github.com/repos/o/r/issues/1"]);
    expect(resultsOf(requests[1]!)[0]!.output).toBe("HTTP 200\nrelease notes");
  });

  it("gives the model an error result for a path outside the clone", async () => {
    const host = fakeHost();
    const { model, requests } = scripted([
      {
        text: "",
        calls: [
          { name: "write_file", input: { path: "../outside.md", content: "x" } },
          { name: "write_file", input: { path: "/etc/passwd", content: "x" } },
        ],
      },
      { text: "", calls: [{ name: REPORT_TOOL, input: VALID_PLAN }] },
    ]);
    await run({ host, model });

    expect(host.writes).toEqual([]);
    const results = resultsOf(requests[1]!);
    expect(results[0]!.output).toContain(`outside ${CLONE}`);
    expect(results[1]!.output).toContain(`outside ${CLONE}`);
  });

  it("gives the model an error result for a tool it does not have, or a bad input", async () => {
    const host = fakeHost();
    const { model, requests } = scripted([
      {
        text: "",
        calls: [
          { name: "delete_everything", input: {} },
          { name: "run_command", input: { command: 3 } },
        ],
      },
      { text: "", calls: [{ name: REPORT_TOOL, input: VALID_PLAN }] },
    ]);
    await run({ host, model });

    expect(host.commands).toEqual([]);
    const results = resultsOf(requests[1]!);
    expect(results[0]!.output).toBe("Error: there is no tool named delete_everything.");
    expect(results[1]!.output).toContain("run_command's input is invalid");
  });

  it("refuses a step limit that is not a positive whole number", async () => {
    const { model } = scripted([]);
    await expect(run({ model, limit: 0 })).rejects.toThrow(
      "the turn's step limit must be a positive whole number, not 0",
    );
  });

  it("scores finished and plan-valid first time, and names the model, the case and the commit", async () => {
    const { model } = scripted([{ text: "", calls: [{ name: REPORT_TOOL, input: VALID_PLAN }] }]);
    const outcome = await run({ model });
    const score = scoreCase(plan(), outcome);

    expect(score.criteria.map((criterion) => criterion.criterion)).toEqual([
      "finished",
      "plan-valid",
    ]);
    expect(score.passed).toBe(true);

    const report = renderReport(buildReport([score], evalRunName(COMMIT)));
    expect(report).toContain(MODEL);
    expect(report).toContain("plan-121");
    expect(report).toContain(COMMIT);
  });

  it("fails plan-valid when validatePlan() refuses the board", async () => {
    const { model } = scripted([
      {
        text: "",
        calls: [
          {
            name: REPORT_TOOL,
            input: { ...VALID_PLAN, tasks: [{ ...VALID_PLAN.tasks[0]!, files: ["/absolute/"] }] },
          },
        ],
      },
    ]);
    const score = scoreCase(plan(), await run({ model }));
    const planValid = score.criteria.find((criterion) => criterion.criterion === "plan-valid");
    expect(planValid?.passed).toBe(false);
    expect(planValid?.reason).toContain("validatePlan() failed");
  });
});

describe("resolveClonePath", () => {
  it("resolves a path inside the clone", () => {
    expect(resolveClonePath(CLONE, "a/b.md")).toBe(`${CLONE}/a/b.md`);
    expect(resolveClonePath(CLONE, "./a/../b.md")).toBe(`${CLONE}/b.md`);
    expect(resolveClonePath(`${CLONE}/`, "/tmp/factory-eval/repo/a.md")).toBe(`${CLONE}/a.md`);
  });

  it("refuses a path that escapes the clone", () => {
    for (const path of ["../a.md", "a/../../b.md", "/etc/passwd", CLONE]) {
      expect(() => resolveClonePath(CLONE, path), path).toThrow(`outside ${CLONE}`);
    }
  });
});
