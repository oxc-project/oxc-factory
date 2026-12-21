import { describe, expect, it } from "vite-plus/test";
import { LOAD_SKILL_TOOL } from "../skills.ts";
import {
  LOAD_SKILL,
  LOAD_SKILL_DESCRIPTION,
  REPORT_PLAN,
  WORKSPACE_TOOL_NAMES,
  fetchUrlInput,
  loadSkillInput,
  readToolInput,
  reportPlanInput,
  runCommandInput,
  writeFileInput,
} from "./tools.ts";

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

describe("the tools the plan agent's turn gives its model", () => {
  it("names the workspace tools and the report tool", () => {
    expect([...WORKSPACE_TOOL_NAMES, REPORT_PLAN]).toEqual([
      "run_command",
      "write_file",
      "fetch_url",
      "report_plan",
    ]);
  });
});

describe("the load_skill tool", () => {
  it("is the production tool, name and description, with its input schema", () => {
    expect(LOAD_SKILL).toBe("load_skill");
    expect(LOAD_SKILL).toBe(LOAD_SKILL_TOOL.name);
    expect(LOAD_SKILL_DESCRIPTION).toBe(LOAD_SKILL_TOOL.description);
    expect(readToolInput(loadSkillInput, { name: "workers-test" })).toEqual({
      ok: true,
      input: { name: "workers-test" },
    });
    expect(readToolInput(loadSkillInput, {}).ok).toBe(false);
    expect(readToolInput(loadSkillInput, { name: 1 }).ok).toBe(false);
  });
});

describe("readToolInput", () => {
  it("reads a command and its optional timeout", () => {
    expect(readToolInput(runCommandInput, { command: "ls" })).toEqual({
      ok: true,
      input: { command: "ls" },
    });
    expect(readToolInput(runCommandInput, { command: "ls", timeoutSeconds: 5 })).toEqual({
      ok: true,
      input: { command: "ls", timeoutSeconds: 5 },
    });
  });

  it("refuses a command with no command, or a timeout past the tool's limit", () => {
    const missing = readToolInput(runCommandInput, {});
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error).toContain("command");
    expect(readToolInput(runCommandInput, { command: "ls", timeoutSeconds: 0 }).ok).toBe(false);
    expect(readToolInput(runCommandInput, { command: "ls", timeoutSeconds: 1801 }).ok).toBe(false);
  });

  it("reads a file write, and refuses one with no content", () => {
    expect(readToolInput(writeFileInput, { path: "a.ts", content: "" }).ok).toBe(true);
    expect(readToolInput(writeFileInput, { path: "a.ts" }).ok).toBe(false);
  });

  it("reads a fetch, and refuses one with no url", () => {
    expect(readToolInput(fetchUrlInput, { url: "https://github.com/x" }).ok).toBe(true);
    expect(readToolInput(fetchUrlInput, { url: 1 }).ok).toBe(false);
  });

  it("accepts a plan the plan step's schema takes, and refuses one it does not", () => {
    expect(readToolInput(reportPlanInput, PLAN).ok).toBe(true);
    const refused = readToolInput(reportPlanInput, { summary: "Add it." });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error).toContain("the input does not match");
  });
});
