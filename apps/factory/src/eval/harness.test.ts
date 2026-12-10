import { Bash } from "just-bash";
import { describe, expect, it } from "vite-plus/test";
import { assertFetchAllowed, truncateHead } from "../tools.ts";
import type { PlanCase } from "./case.ts";
import {
  type EvalModel,
  type EvalModelRequest,
  type EvalModelStep,
  type EvalToolCall,
  type EvalTools,
  runPlanTurn,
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
    expect([...request!.tools]).toEqual(["run_command", "write_file", "fetch_url", "report_plan"]);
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
      'Error: there is no tool named "no_such_tool"; the tools are run_command, write_file, fetch_url, report_plan.',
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
