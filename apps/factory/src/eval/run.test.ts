import { describe, expect, it } from "vite-plus/test";
import type { EvalCase, PlanCase } from "./case.ts";
import { buildReport } from "./report.ts";
import { scoreCase } from "./score.ts";
import { NO_POLICY } from "../policy.ts";
import { DEFAULT_OUT, evalRunName, parseEvalOptions, pickCases, reportFiles } from "./run.ts";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";

function planCase(id: string): PlanCase {
  return {
    id,
    agent: "plan",
    commit: COMMIT,
    input: {
      repo: "oxc-project/oxc-factory",
      issue: 121,
      title: "Measure models",
      body: "An eval.",
    },
    expected: { kind: "plan" },
    caps: { steps: 60, fixRounds: 0 },
  };
}

function buildCase(id: string): EvalCase {
  return {
    id,
    agent: "build",
    commit: COMMIT,
    input: {
      repo: "oxc-project/oxc-factory",
      issue: 121,
      title: "Measure models",
      body: "An eval.",
      board: COMMIT,
      task: "t01",
    },
    expected: { kind: "change", verdict: "approve" },
    caps: { steps: 175, fixRounds: 2 },
  };
}

function errorOf(argv: string[]): string {
  const parsed = parseEvalOptions(argv);
  if (parsed.ok) throw new Error("expected an error");
  return parsed.error;
}

describe("parseEvalOptions", () => {
  it("reads every flag, and defaults the output directory", () => {
    expect(parseEvalOptions(["--model", "@cf/zai-org/glm-5.3"])).toEqual({
      ok: true,
      options: {
        model: "@cf/zai-org/glm-5.3",
        case: null,
        limit: null,
        out: DEFAULT_OUT,
      },
    });
    expect(
      parseEvalOptions([
        "--model",
        "@cf/zai-org/glm-5.3",
        "--case",
        "plan-121",
        "--limit",
        "60",
        "--out",
        "eval/out",
      ]),
    ).toEqual({
      ok: true,
      options: {
        model: "@cf/zai-org/glm-5.3",
        case: "plan-121",
        limit: 60,
        out: "eval/out",
      },
    });
  });

  it("requires a model", () => {
    expect(errorOf([])).toContain("--model is required");
    expect(errorOf(["--model", ""])).toContain("--model is required");
  });

  it("refuses a limit that is not a positive whole number", () => {
    for (const limit of ["0", "-3", "1.5", "many"]) {
      expect(errorOf(["--model", "m", "--limit", limit]), limit).toContain(
        "--limit takes a positive whole number",
      );
    }
  });

  it("refuses an unknown flag and a flag without its value", () => {
    expect(errorOf(["--model", "m", "--verbose"])).toContain("unknown flag");
    expect(errorOf(["--model"])).toContain("--model needs a value");
    expect(errorOf(["--model", "m", "--case"])).toContain("--case needs a value");
  });
});

describe("pickCases", () => {
  const cases = [planCase("plan-121"), buildCase("build-121-t01"), planCase("plan-43")];

  it("runs every planner case when none is named, and names the ones it cannot run", () => {
    const picked = pickCases(cases, null);
    expect(picked.ok).toBe(true);
    if (!picked.ok) return;
    expect(picked.picked.cases.map((entry) => entry.id)).toEqual(["plan-121", "plan-43"]);
    expect(picked.picked.skipped).toEqual([{ id: "build-121-t01", agent: "build" }]);
  });

  it("runs the case it is named", () => {
    const picked = pickCases(cases, "plan-43");
    expect(picked.ok).toBe(true);
    if (!picked.ok) return;
    expect(picked.picked.cases.map((entry) => entry.id)).toEqual(["plan-43"]);
    expect(picked.picked.skipped).toEqual([]);
  });

  it("refuses a case it does not have, and a case another runner runs", () => {
    const missing = pickCases(cases, "plan-1");
    expect(missing.ok).toBe(false);
    if (missing.ok) return;
    expect(missing.error).toContain('there is no case "plan-1"');
    expect(missing.error).toContain("build-121-t01, plan-121, plan-43");

    const other = pickCases(cases, "build-121-t01");
    expect(other.ok).toBe(false);
    if (other.ok) return;
    expect(other.error).toBe('the harness runs planner cases; "build-121-t01" is a build case');
  });
});

describe("evalRunName", () => {
  it("names the factory's own commit", () => {
    expect(evalRunName(COMMIT)).toBe(`factory@${COMMIT}`);
  });
});

describe("reportFiles", () => {
  it("writes the report a person reads and the JSON two runs compare", () => {
    const outcome = {
      case: "plan-121",
      model: "@cf/zai-org/glm-5.3",
      finished: true,
      reason: "",
      agent: "plan" as const,
      plan: { plan: { summary: "A plan." }, policy: NO_POLICY },
    };
    const report = buildReport([scoreCase(planCase("plan-121"), outcome)], evalRunName(COMMIT));
    const files = reportFiles(report);

    expect(files.map((file) => file.name)).toEqual(["report.md", "report.json"]);
    expect(files[0]!.text).toContain("@cf/zai-org/glm-5.3");
    expect(files[0]!.text).toContain("plan-121");
    expect(files[0]!.text).toContain(COMMIT);
    expect(JSON.parse(files[1]!.text)).toEqual(report);
    expect(files[1]!.text.endsWith("\n")).toBe(true);
  });
});
