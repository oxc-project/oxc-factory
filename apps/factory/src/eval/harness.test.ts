import { Bash } from "just-bash";
import { describe, expect, it } from "vite-plus/test";
import { assertFetchAllowed, truncateHead } from "../tools.ts";
import type { BuildCase, PlanCase, TriageCase } from "./case.ts";
import {
  CHANGE_TOOLS,
  type EvalModel,
  type EvalModelRequest,
  type EvalModelStep,
  type EvalToolCall,
  type EvalTools,
  REVIEW_TOOLS,
  runChangeTurn,
  runPlanTurn,
  runReviewCall,
} from "./harness.ts";
import { clonePath, commandResult } from "./workspace.ts";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";

/** A plan the plan step's schema and `validatePlan()` both take. */
const PLAN = {
  summary: "Add the eval's runner.",
  tasks: [
    {
      id: "t01",
      title: "The runner",
      depends_on: [],
      files: ["src/eval/"],
      brief: "Add the runner.",
      done: ["`vp run ready` passes."],
      size: "S",
    },
  ],
  questions: [],
  out_of_scope: [],
};

function planCase(): PlanCase {
  return {
    id: "plan-121",
    agent: "plan",
    commit: COMMIT,
    input: {
      repo: "oxc-project/oxc-factory",
      issue: 121,
      title: "The eval runner",
      body: "Measure a model, prompt or limit change before it ships.",
    },
    known: { kind: "board", board: COMMIT },
    expected: { kind: "plan" },
    caps: { steps: 40, fixRounds: 0 },
  };
}

/**
 * A temporary clone: an in-memory workspace with a real bash (`just-bash`), so the tools run
 * commands and write files as they do in a clone, without a disk and without the network. The
 * tools reuse the clone's path rule and the command result's shape (`workspace.ts`) and the
 * factory's fetch allowlist, so a model meets what it meets in the sandbox.
 */
function temporaryClone(files: Record<string, string> = {}, fetchImpl?: typeof fetch) {
  const bash = new Bash({ files, cwd: "/workspace" });
  const fetched: string[] = [];
  const refusingFetch: typeof fetch = async (input) => {
    throw new Error(
      `the test must not reach the network: ${typeof input === "string" ? input : "a request"}`,
    );
  };
  const tools: EvalTools = {
    async runCommand(command) {
      const result = await bash.exec(command);
      return commandResult(result.exitCode, result.stdout, result.stderr);
    },
    async writeFile(path, content) {
      const target = clonePath("/workspace", path);
      await bash.writeFile(target, content);
      return `Wrote ${target}`;
    },
    async fetchUrl(url) {
      const parsed = assertFetchAllowed(url);
      fetched.push(parsed.href);
      const response = await (fetchImpl ?? refusingFetch)(parsed);
      return `HTTP ${response.status}\n${truncateHead(await response.text())}`;
    },
  };
  return { bash, tools, fetched };
}

function call(id: string, name: string, input: unknown): EvalModelStep {
  return { text: "", toolCalls: [{ id, name, input } satisfies EvalToolCall] };
}

function answer(text: string): EvalModelStep {
  return { text, toolCalls: [] };
}

/** A scripted model: each call answers the next step and records what it was asked. */
function scripted(steps: readonly EvalModelStep[]): {
  model: EvalModel;
  requests: EvalModelRequest[];
} {
  const requests: EvalModelRequest[] = [];
  let next = 0;
  return {
    requests,
    model: {
      async call(request) {
        requests.push({ ...request, messages: [...request.messages] });
        const step = steps[next];
        next += 1;
        if (step === undefined) throw new Error("the scripted model ran out of steps");
        return step;
      },
    },
  };
}

const SKILL = "# Plan\n\nSplit the direction into tasks.";

/** A skill a case carries, as `CaseSkill` states it. */
const CASE_SKILL = {
  name: "workers-test",
  description: "Write a Workers-runtime test in workerd.",
  body: "# Workers-runtime tests\n\nDrive the real Worker with the fakes.",
};

function files(): Record<string, string> {
  return {
    "/workspace/src/flag.ts": "export const flag = true;\n",
    "/workspace/.agents/skills/plan/SKILL.md": SKILL,
  };
}

describe("runPlanTurn", () => {
  it("builds the plan step's prompt from the case", async () => {
    const { model, requests } = scripted([call("c1", "report_plan", PLAN)]);
    await runPlanTurn({
      entry: planCase(),
      model,
      tools: temporaryClone(files()).tools,
      skill: SKILL,
    });
    const [request] = requests;
    expect(request!.system).toContain("oxc-factory **plan** agent");
    const prompt = request!.messages[0];
    expect(prompt?.role).toBe("user");
    if (prompt?.role === "user") {
      expect(prompt.text).toContain("Repository: oxc-project/oxc-factory");
      expect(prompt.text).toContain(COMMIT);
      expect(prompt.text).toContain("Title: The eval runner");
      expect(prompt.text).toContain(SKILL);
    }
    expect([...request!.tools]).toEqual([
      "run_command",
      "write_file",
      "fetch_url",
      "load_skill",
      "report_plan",
    ]);
  });

  it("offers load_skill, answers it from the case's skills, and records the load", async () => {
    const entry = { ...planCase(), skills: [CASE_SKILL] };
    const { model, requests } = scripted([
      call("c1", "load_skill", { name: "workers-test" }),
      call("c2", "load_skill", { name: "workers-test" }),
      call("c3", "load_skill", { name: "no-such-skill" }),
      call("c4", "report_plan", PLAN),
    ]);
    const turn = await runPlanTurn({
      entry,
      model,
      tools: temporaryClone(files()).tools,
      skill: SKILL,
    });
    expect(turn.finished).toBe(true);
    expect(turn.loads).toEqual(["workers-test"]);
    const results = requests[3]!.messages.flatMap((message) =>
      message.role === "tool" ? [message.result] : [],
    );
    expect(results[0]).toContain('<skill name="workers-test">');
    expect(results[0]).toContain(CASE_SKILL.body);
    expect(results[1]).toContain("is already loaded in this turn: read the copy above");
    expect(results[2]).toContain("No skill is named `no-such-skill`.");
    expect(results[2]).toContain("The skills you can load: workers-test.");
  });

  it("lists the case's skills and the clone's extras in the turn's prompt", async () => {
    const { model, requests } = scripted([call("c1", "report_plan", PLAN)]);
    await runPlanTurn({
      entry: { ...planCase(), skills: [CASE_SKILL] },
      model,
      tools: temporaryClone(files()).tools,
      skill: SKILL,
      cloneSkills: [
        {
          path: ".agents/skills/plan/lint/SKILL.md",
          text: "---\nname: lint\ndescription: Run the linter first.\n---\n\nBody.\n",
          source: "repo",
        },
      ],
    });
    const prompt = requests[0]!.messages[0];
    const text = prompt?.role === "user" ? prompt.text : "";
    expect(text).toContain("<skills>");
    expect(text).toContain(`- lint: Run the linter first.`);
    expect(text).toContain(`- workers-test: ${CASE_SKILL.description}`);
  });

  it("records no load for a turn that loads nothing, so an empty expectation can pass", async () => {
    const { model } = scripted([call("c1", "report_plan", PLAN)]);
    const turn = await runPlanTurn({
      entry: planCase(),
      model,
      tools: temporaryClone(files()).tools,
      skill: SKILL,
    });
    expect(turn.loads).toEqual([]);
  });

  it("runs the model's tools in the clone and ends on the report", async () => {
    const clone = temporaryClone(files());
    const { model, requests } = scripted([
      call("c1", "run_command", { command: "cat src/flag.ts" }),
      call("c2", "write_file", { path: "notes.md", content: "seen\n" }),
      call("c3", "report_plan", PLAN),
    ]);
    const turn = await runPlanTurn({ entry: planCase(), model, tools: clone.tools, skill: SKILL });

    expect(turn.finished).toBe(true);
    expect(turn.steps).toBe(3);
    expect(turn.plan).toEqual(PLAN);
    // The second call's conversation carries the first tool's result, as the sandbox answers it.
    const second = requests[1]!.messages;
    const result = second.at(-1);
    expect(result?.role).toBe("tool");
    if (result?.role === "tool") {
      expect(result.result).toBe("Exit code: 0\nstdout:\nexport const flag = true;\n");
    }
    expect(await clone.bash.readFile("/workspace/notes.md")).toBe("seen\n");
  });

  it("asks again after a step that answered text alone", async () => {
    const { model, requests } = scripted([
      answer("I will read the code."),
      call("c1", "report_plan", PLAN),
    ]);
    const turn = await runPlanTurn({
      entry: planCase(),
      model,
      tools: temporaryClone(files()).tools,
      skill: SKILL,
    });
    expect(turn.finished).toBe(true);
    expect(turn.steps).toBe(2);
    expect(requests[1]!.messages).toContainEqual({
      role: "assistant",
      text: "I will read the code.",
      toolCalls: [],
    });
  });

  it("caps the turn at its step limit", async () => {
    const { model, requests } = scripted([
      call("c1", "run_command", { command: "ls" }),
      call("c2", "run_command", { command: "ls" }),
      call("c3", "run_command", { command: "ls" }),
    ]);
    const turn = await runPlanTurn({
      entry: planCase(),
      model,
      tools: temporaryClone(files()).tools,
      skill: SKILL,
      limit: 3,
    });
    expect(turn.finished).toBe(false);
    expect(turn.plan).toBeNull();
    expect(turn.steps).toBe(3);
    expect(turn.reason).toContain("whole 3-step budget");
    expect(requests).toHaveLength(3);
  });

  it("answers a failing command, an unknown tool and a bad input instead of ending the turn", async () => {
    const clone = temporaryClone(files());
    const { model, requests } = scripted([
      call("c1", "run_command", { command: "exit 3" }),
      call("c2", "no_such_tool", {}),
      call("c3", "write_file", { path: "a.ts" }),
      call("c4", "report_plan", PLAN),
    ]);
    const turn = await runPlanTurn({ entry: planCase(), model, tools: clone.tools, skill: SKILL });
    expect(turn.finished).toBe(true);
    const results = requests[3]!.messages.filter((message) => message.role === "tool");
    expect(results.map((message) => (message.role === "tool" ? message.result : ""))).toEqual([
      "Exit code: 3",
      'Error: there is no tool named "no_such_tool"; the tools are run_command, write_file, fetch_url, load_skill, report_plan.',
      expect.stringContaining("the input does not match"),
    ]);
  });

  it("reuses the fetch allowlist, and never reaches the network", async () => {
    const clone = temporaryClone(files());
    const { model, requests } = scripted([
      call("c1", "fetch_url", { url: "https://example.com/releases" }),
      call("c2", "report_plan", PLAN),
    ]);
    await runPlanTurn({ entry: planCase(), model, tools: clone.tools, skill: SKILL });
    const refused = requests[1]!.messages.at(-1);
    expect(refused?.role === "tool" ? refused.result : "").toContain(
      "Host example.com is not allowed",
    );
    expect(clone.fetched).toEqual([]);
  });

  it("fetches an allowed host with the injected fetch", async () => {
    const clone = temporaryClone(files(), async () => new Response("1.0.0\n", { status: 200 }));
    const { model, requests } = scripted([
      call("c1", "fetch_url", { url: "https://registry.npmjs.org/zod" }),
      call("c2", "report_plan", PLAN),
    ]);
    await runPlanTurn({ entry: planCase(), model, tools: clone.tools, skill: SKILL });
    const result = requests[1]!.messages.at(-1);
    expect(result?.role === "tool" ? result.result : "").toBe("HTTP 200\n1.0.0\n");
    expect(clone.fetched).toEqual(["https://registry.npmjs.org/zod"]);
  });

  it("fails the turn on a report the plan's schema refuses", async () => {
    const { model } = scripted([call("c1", "report_plan", { summary: "Add it." })]);
    const turn = await runPlanTurn({
      entry: planCase(),
      model,
      tools: temporaryClone(files()).tools,
      skill: SKILL,
    });
    expect(turn.finished).toBe(false);
    expect(turn.plan).toBeNull();
    expect(turn.reason).toContain("the input does not match");
  });
});

function buildCase(): BuildCase {
  return {
    id: "build-121-t06",
    agent: "build",
    commit: COMMIT,
    input: {
      repo: "oxc-project/oxc-factory",
      issue: 121,
      title: "The eval runner",
      body: "Measure a model, prompt or limit change before it ships.",
      board: COMMIT,
      task: "t06",
    },
    known: { kind: "merge", pullRequest: 112, mergeCommit: COMMIT },
    expected: { kind: "change", verdict: "approve" },
    caps: { steps: 5, fixRounds: 2 },
  };
}

function triageCase(): TriageCase {
  return {
    id: "triage-107",
    agent: "triage",
    commit: COMMIT,
    input: {
      repo: "oxc-project/oxc-factory",
      issue: 107,
      title: "The gate fails on a missing lockfile entry",
      body: "`vp run ready` fails on a fresh clone since #101.",
    },
    known: { kind: "merge", pullRequest: 74, mergeCommit: COMMIT },
    expected: { kind: "change", verdict: "approve" },
    caps: { steps: 4, fixRounds: 0 },
  };
}

const BUILD_REPORT = {
  implemented: true,
  reason: "",
  summary: "Adds the implement turn to the eval.",
  tests: ["src/eval/change.test.ts"],
};

const REVIEW = {
  verdict: "approve",
  summary: "The change does what the task asks.",
  findings: [],
  checks: ["vp run ready"],
};

const CHANGE_PROMPT = "Build the task, then return the build report.";

describe("runChangeTurn", () => {
  it("offers a build turn the workspace tools and the build report, and ends on it", async () => {
    const clone = temporaryClone(files());
    const { model, requests } = scripted([
      call("c1", "run_command", { command: "cat src/flag.ts" }),
      call("c2", "think_final_answer", BUILD_REPORT),
    ]);
    const turn = await runChangeTurn({
      entry: buildCase(),
      model,
      tools: clone.tools,
      system: "the build agent's system prompt",
      prompt: CHANGE_PROMPT,
    });

    expect(turn.finished).toBe(true);
    expect(turn.report).toEqual(BUILD_REPORT);
    expect(turn.steps).toEqual({ steps: 2, budget: 5 });
    const [first] = requests;
    expect(first!.system).toBe("the build agent's system prompt");
    expect(first!.messages).toEqual([{ role: "user", text: CHANGE_PROMPT }]);
    expect([...first!.tools]).toEqual([
      "run_command",
      "write_file",
      "fetch_url",
      "load_skill",
      "think_final_answer",
    ]);
    // The tool's result reaches the second call, as the sandbox answers it.
    const result = requests[1]!.messages.at(-1);
    expect(result?.role === "tool" ? result.result : "").toContain("export const flag = true;");
  });

  it("counts only the loads before the turn's first write_file", async () => {
    const entry = {
      ...buildCase(),
      skills: [CASE_SKILL, { ...CASE_SKILL, name: "lint", description: "Run the linter." }],
    };
    const { model } = scripted([
      call("c1", "load_skill", { name: "workers-test" }),
      call("c2", "write_file", { path: "a.ts", content: "export const a = 1;\n" }),
      call("c3", "load_skill", { name: "lint" }),
      call("c4", "think_final_answer", BUILD_REPORT),
    ]);
    const turn = await runChangeTurn({
      entry,
      model,
      tools: temporaryClone(files()).tools,
      system: "",
      prompt: CHANGE_PROMPT,
      skills: { "workers-test": { body: CASE_SKILL.body, source: "factory", hash: "0" } },
    });
    expect(turn.finished).toBe(true);
    expect(turn.loads).toEqual(["workers-test"]);
  });

  it("counts every load of a turn that writes nothing", async () => {
    const entry = { ...buildCase(), skills: [CASE_SKILL] };
    const { model } = scripted([
      call("c1", "load_skill", { name: "workers-test" }),
      call("c2", "think_final_answer", BUILD_REPORT),
    ]);
    const turn = await runChangeTurn({
      entry,
      model,
      tools: temporaryClone(files()).tools,
      system: "",
      prompt: CHANGE_PROMPT,
      skills: { "workers-test": { body: CASE_SKILL.body, source: "factory", hash: "0" } },
    });
    expect(turn.loads).toEqual(["workers-test"]);
  });

  it("offers a triage case's turn the build report, since the build agent fixes its bug", async () => {
    const { model, requests } = scripted([call("c1", "think_final_answer", BUILD_REPORT)]);
    const turn = await runChangeTurn({
      entry: triageCase(),
      model,
      tools: temporaryClone(files()).tools,
      system: "the build agent's system prompt",
      prompt: CHANGE_PROMPT,
    });
    expect(turn.finished).toBe(true);
    expect(turn.report).toEqual(BUILD_REPORT);
    expect(turn.steps).toEqual({ steps: 1, budget: 4 });
    expect([...requests[0]!.tools]).toEqual(CHANGE_TOOLS);
  });

  it("offers the report tool alone on the budget's last step", async () => {
    const { model, requests } = scripted([
      call("c1", "run_command", { command: "ls" }),
      call("c2", "think_final_answer", BUILD_REPORT),
    ]);
    const turn = await runChangeTurn({
      entry: buildCase(),
      model,
      tools: temporaryClone(files()).tools,
      system: "",
      prompt: CHANGE_PROMPT,
      limit: 2,
    });
    expect(turn.finished).toBe(true);
    // A report on the last step is a turn that ran out of steps, whatever it reported.
    expect(turn.steps).toEqual({ steps: 2, budget: 2 });
    expect([...requests[1]!.tools]).toEqual(["think_final_answer"]);
  });

  it("ends the turn without a report when a step answers with text alone", async () => {
    const { model } = scripted([answer("I will start by reading the code.")]);
    const turn = await runChangeTurn({
      entry: buildCase(),
      model,
      tools: temporaryClone(files()).tools,
      system: "",
      prompt: CHANGE_PROMPT,
    });
    expect(turn.finished).toBe(false);
    expect(turn.report).toBeNull();
    expect(turn.reason).toContain("text alone");
    expect(turn.steps).toEqual({ steps: 1, budget: 5 });
  });

  it("ends without a report when the budget is spent", async () => {
    const { model, requests } = scripted([
      call("c1", "run_command", { command: "ls" }),
      call("c2", "run_command", { command: "ls" }),
    ]);
    const turn = await runChangeTurn({
      entry: buildCase(),
      model,
      tools: temporaryClone(files()).tools,
      system: "",
      prompt: CHANGE_PROMPT,
      limit: 2,
    });
    expect(turn.finished).toBe(false);
    expect(turn.reason).toContain("whole 2-step budget");
    expect(turn.steps).toEqual({ steps: 2, budget: 2 });
    expect(requests).toHaveLength(2);
  });
});

describe("runReviewCall", () => {
  it("offers the review a run_command to read the diff, and its report tool", async () => {
    const { model, requests } = scripted([call("c1", "think_final_answer", REVIEW)]);
    const review = await runReviewCall({
      model,
      system: "the review agent's system prompt",
      prompt: "Review pull request #121.",
      tools: temporaryClone(files()).tools,
    });
    expect(review.finished).toBe(true);
    expect(review.report).toEqual(REVIEW);
    expect(requests[0]!.system).toBe("the review agent's system prompt");
    expect(requests[0]!.messages).toEqual([{ role: "user", text: "Review pull request #121." }]);
    expect([...REVIEW_TOOLS]).toEqual(["run_command", "think_final_answer"]);
    expect([...requests[0]!.tools]).toEqual(REVIEW_TOOLS);
  });

  it("runs the review's command in the clone and answers it, then ends on the report", async () => {
    const clone = temporaryClone(files());
    const { model, requests } = scripted([
      call("c1", "run_command", { command: "cat src/flag.ts" }),
      call("c2", "think_final_answer", REVIEW),
    ]);
    const review = await runReviewCall({
      model,
      system: "",
      prompt: "Review it.",
      tools: clone.tools,
    });
    expect(review.finished).toBe(true);
    const result = requests[1]!.messages.at(-1);
    expect(result?.role === "tool" ? result.result : "").toBe(
      "Exit code: 0\nstdout:\nexport const flag = true;\n",
    );
  });

  it("offers the review no tool but its report and run_command", async () => {
    const clone = temporaryClone(files());
    const { model, requests } = scripted([
      call("c1", "write_file", { path: "src/flag.ts", content: "false\n" }),
      call("c2", "think_final_answer", REVIEW),
    ]);
    await runReviewCall({ model, system: "", prompt: "Review it.", tools: clone.tools });
    const result = requests[1]!.messages.at(-1);
    expect(result?.role === "tool" ? result.result : "").toContain(
      'there is no tool named "write_file"; the tools are run_command, think_final_answer.',
    );
    expect(await clone.bash.readFile("/workspace/src/flag.ts")).toBe("export const flag = true;\n");
  });

  it("records no verdict when the call does not return the review", async () => {
    const { model } = scripted([answer("Looks fine to me.")]);
    const review = await runReviewCall({
      model,
      system: "",
      prompt: "Review it.",
      tools: temporaryClone(files()).tools,
    });
    expect(review.finished).toBe(false);
    expect(review.report).toBeNull();
    expect(review.reason).toContain("did not return think_final_answer");
  });

  it("records no verdict when the review spends its whole call budget reading", async () => {
    const { model, requests } = scripted([
      call("c1", "run_command", { command: "ls" }),
      call("c2", "run_command", { command: "ls" }),
    ]);
    const review = await runReviewCall({
      model,
      system: "",
      prompt: "Review it.",
      tools: temporaryClone(files()).tools,
      limit: 2,
    });
    expect(review.finished).toBe(false);
    expect(review.reason).toContain("whole 2-call budget");
    expect(requests).toHaveLength(2);
  });
});
