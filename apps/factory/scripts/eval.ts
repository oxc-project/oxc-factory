/**
 * Runs the eval: a named Workers AI model through the planner cases, scored and reported.
 *
 *   vpx apps/factory/scripts/eval.ts --model @cf/zai-org/glm-5.3
 *   vpx apps/factory/scripts/eval.ts --model @cf/zai-org/glm-5.3 --case plan-121 --limit 60
 *
 * The cases are the JSON files in `apps/factory/src/eval/cases`; `--case` runs one of them, and
 * without it every case this harness can run is run. Each case's commit is cloned into a
 * temporary directory and the planner's tools run there, so the run needs no container and no
 * deployed Worker. Model calls go through the AI Gateway with `createAI`: AI_GATEWAY_ACCOUNT_ID
 * and AI_GATEWAY_API_TOKEN are read from the environment only, so no file in the repository holds
 * a credential. The report lands in `--out` (default `eval-out`) as `report.md`, which a person
 * reads, and `report.json`, which two runs compare.
 */
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAI } from "agents/models/ai-sdk";
import { ToolChoiceViolationError, generateText, tool, type ModelMessage } from "ai";
import { loadCases, type CaseFile } from "../src/eval/case.ts";
import {
  runPlanCase,
  type EvalMessage,
  type EvalModel,
  type ToolHost,
} from "../src/eval/harness.ts";
import { buildReport } from "../src/eval/report.ts";
import { scoreCase, type CaseScore } from "../src/eval/score.ts";
import {
  CASES_DIR,
  USAGE,
  evalRunName,
  parseEvalOptions,
  pickCases,
  reportFiles,
} from "../src/eval/run.ts";
import { describeError } from "../src/log.ts";
import { SKILL_PATH } from "../src/plan/prompt.ts";
import { NO_POLICY, POLICY_PATH, parsePolicy, type RepoPolicy } from "../src/policy.ts";

const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
/** The most a command's output may hold before the tool truncates it, as the sandbox's buffer. */
const MAX_BUFFER = 16 * 1024 * 1024;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

async function main(): Promise<void> {
  const parsed = parseEvalOptions(process.argv.slice(2));
  if (!parsed.ok) fail(parsed.error);
  const options = parsed.options;

  const loaded = loadCases(caseFiles(join(APP_DIR, CASES_DIR)));
  if (loaded.errors.length > 0) {
    fail(`the cases are invalid:\n${loaded.errors.map((error) => `  ${error}`).join("\n")}`);
  }
  const picked = pickCases(loaded.cases, options.case);
  if (!picked.ok) fail(picked.error);
  for (const skipped of picked.picked.skipped) {
    console.warn(`skipping ${skipped.id}: this harness runs planner cases, not ${skipped.agent}`);
  }
  if (picked.picked.cases.length === 0) {
    fail(`no planner cases in ${CASES_DIR}; ${USAGE}`);
  }

  const commit = factoryCommit();
  const model = gatewayModel(options.model);
  console.log(`model ${options.model}, factory@${commit}, ${picked.picked.cases.length} case(s)`);

  const scores: CaseScore[] = [];
  let broken = false;
  for (const entry of picked.picked.cases) {
    const limit = options.limit ?? entry.caps.steps;
    console.log(`${entry.id}: cloning ${entry.input.repo} at ${entry.commit}`);
    let root: string | null = null;
    try {
      root = clone(entry.input.repo, entry.commit);
      const outcome = await runPlanCase({
        case: entry,
        modelId: options.model,
        model,
        tools: cloneHost(root),
        skill: readSkill(root),
        policy: readPolicy(root),
        root: readdirSync(root).sort(),
        limit,
      });
      const score = scoreCase(entry, outcome);
      scores.push(score);
      console.log(`${entry.id}: ${score.passed ? "pass" : "fail"}`);
      for (const criterion of score.criteria) {
        if (!criterion.passed) console.log(`  ${criterion.criterion}: ${criterion.reason}`);
      }
    } catch (error) {
      broken = true;
      console.error(`${entry.id}: could not run: ${describeError(error).message}`);
    } finally {
      if (root !== null) rmSync(dirname(root), { recursive: true, force: true });
    }
  }

  const report = buildReport(scores, evalRunName(commit));
  const files = reportFiles(report);
  mkdirSync(options.out, { recursive: true });
  for (const file of files) writeFileSync(join(options.out, file.name), file.text);
  console.log(`\n${files[0]!.text}`);
  console.log(`Wrote ${join(options.out, "report.md")} and ${join(options.out, "report.json")}`);
  if (broken) process.exitCode = 1;
}

/** The case files in `dir`, sorted by name; none when there is no directory yet. */
function caseFiles(dir: string): CaseFile[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => ({ name, text: readFileSync(join(dir, name), "utf8") }));
}

/** The factory's own commit, which a run's report names: the code it measured. */
function factoryCommit(): string {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: APP_DIR, encoding: "utf8" }).trim();
  } catch (error) {
    return fail(`cannot read the factory's own commit: ${describeError(error).message}`);
  }
}

/** Clones `repo` and checks out `commit`, returning the clone's root. */
function clone(repo: string, commit: string): string {
  const dir = mkdtempSync(join(tmpdir(), "factory-eval-"));
  const root = join(dir, "repo");
  git(["clone", "--quiet", `https://github.com/${repo}.git`, root]);
  git(["-C", root, "checkout", "--quiet", "--detach", commit]);
  return root;
}

function git(args: string[]): void {
  const result = spawnSync("git", args, { encoding: "utf8" });
  if (result.status !== 0) {
    const output = `${result.stderr ?? ""}${result.stdout ?? ""}`.trim();
    throw new Error(
      `git ${args.join(" ")} failed: ${output || result.error?.message || "no output"}`,
    );
  }
}

/** The repository's plan skill at the case's commit, as the plan workflow reads it. */
function readSkill(root: string): string {
  const path = join(root, SKILL_PATH);
  if (!existsSync(path)) throw new Error(`${SKILL_PATH} is missing at the case's commit`);
  return readFileSync(path, "utf8");
}

/** The repository's policy at the case's commit; the floor alone when it declares none. */
function readPolicy(root: string): RepoPolicy {
  const path = join(root, POLICY_PATH);
  if (!existsSync(path)) return NO_POLICY;
  const parsed = parsePolicy(readFileSync(path, "utf8"));
  if (!parsed.ok)
    throw new Error(`${POLICY_PATH} is invalid at the case's commit: ${parsed.error}`);
  return parsed.policy;
}

/** The tools' host: bash and files in the clone, and the allowed URLs over plain HTTPS. */
function cloneHost(root: string): ToolHost {
  return {
    root,
    async runCommand(command, timeoutSeconds) {
      const result = spawnSync("bash", ["-lc", command], {
        cwd: root,
        encoding: "utf8",
        timeout: timeoutSeconds * 1000,
        maxBuffer: MAX_BUFFER,
      });
      return {
        exitCode: result.status ?? 1,
        stdout: result.stdout ?? "",
        stderr: result.stderr ?? (result.error === undefined ? "" : result.error.message),
      };
    },
    async writeFile(path, content) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
    },
    async fetchUrl(url) {
      const response = await fetch(url, {
        headers: {
          "User-Agent": "oxc-factory",
          Accept: "text/markdown, text/plain, application/json, text/html",
        },
      });
      return { status: response.status, text: await response.text() };
    },
  };
}

/**
 * The model: the AI Gateway's client (`createAI`) for `modelId`, one `generateText` call a step.
 * The tools are described but not executed, so the harness runs them and owns the turn; every
 * step requires a tool call, as the factory's structured-output turns do.
 */
function gatewayModel(modelId: string): EvalModel {
  const accountId = process.env.AI_GATEWAY_ACCOUNT_ID;
  const apiToken = process.env.AI_GATEWAY_API_TOKEN;
  if (!accountId || !apiToken) {
    fail(
      "set AI_GATEWAY_ACCOUNT_ID and AI_GATEWAY_API_TOKEN in the environment; the eval reads no credential from a file",
    );
  }
  const model = createAI({ accountId, apiToken }).languageModel(modelId);
  return async (request) => {
    try {
      const result = await generateText({
        model,
        system: request.system,
        messages: modelMessages(request.messages),
        tools: Object.fromEntries(
          request.tools.map((spec) => [
            spec.name,
            tool({ description: spec.description, inputSchema: spec.inputSchema }),
          ]),
        ),
        toolChoice: request.requireToolCall ? "required" : "auto",
      });
      return {
        text: result.text,
        calls: result.toolCalls.map((call) => ({ name: call.toolName, input: call.input })),
      };
    } catch (error) {
      if (!ToolChoiceViolationError.isInstance(error)) throw error;
      // Workers AI's models can answer a call that requires a tool call with text alone, which
      // the factory asks again for inside the step (`requiredToolCallMiddleware()`). The eval
      // does not: the answer is the step's, and a turn that never reports does not finish, so a
      // model that cannot hold the rule scores lower than the factory's nudge would make it.
      const text = error.content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("");
      return { text, calls: [] };
    }
  };
}

/** The harness's conversation as the AI SDK's messages, with each call's result answering it. */
function modelMessages(messages: readonly EvalMessage[]): ModelMessage[] {
  return messages.map((message) => {
    if (message.role === "user") return { role: "user", content: message.text };
    if (message.role === "assistant") {
      return {
        role: "assistant",
        content: [
          ...(message.text.trim() === "" ? [] : [{ type: "text" as const, text: message.text }]),
          ...message.calls.map((call) => ({
            type: "tool-call" as const,
            toolCallId: call.id,
            toolName: call.name,
            input: call.input,
          })),
        ],
      };
    }
    return {
      role: "tool",
      content: message.results.map((result) => ({
        type: "tool-result" as const,
        toolCallId: result.id,
        toolName: result.name,
        output: { type: "text" as const, value: result.output },
      })),
    };
  });
}

await main();
