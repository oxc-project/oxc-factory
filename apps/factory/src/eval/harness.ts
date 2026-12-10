/**
 * The eval's harness: one model, one planner case, run the way the plan agent's `plan` step runs
 * it, without the deployed Workers. The eval runs in Node (an Actions runner), so there is no
 * container: the tools run against a local clone of the case's commit, through a `ToolHost` the
 * CLI implements and a test stands in for. The model is injected the same way: the CLI builds it
 * from `createAI` (the AI Gateway), a test scripts its answers.
 *
 * What it keeps from the factory, so a score says something about the factory and not about a
 * copy of it: the agent's `SYSTEM_PROMPT` and the prompt the plan step builds (`planPrompt()`),
 * the three sandbox tools with their schemas, `assertFetchAllowed()` and the output truncation
 * from `src/tools.ts`, the structured-output turn's rule that every step ends in a tool call and
 * that the last step has only the report, and the report's own schema (`planOutputSchema`).
 *
 * The one change to the agent's text: the prompts name the sandbox's `/workspace`, and the harness
 * rewrites that to the clone's path, since the eval has no sandbox to put a clone in.
 */
import { z } from "zod";
import { describeError } from "../log.ts";
import { planOutputSchema } from "../plan/board.ts";
import { directionHash, type Direction } from "../plan/direction.ts";
import { SYSTEM_PROMPT, planPrompt } from "../plan/prompt.ts";
import type { RepoPolicy } from "../policy.ts";
import { assertFetchAllowed, truncateHead, truncateTail } from "../tools.ts";
import type { PlanCase } from "./case.ts";
import type { EvalOutcome } from "./score.ts";

/** The tool a turn must end in: the planner's report, as Think's structured-output turn has one. */
export const REPORT_TOOL = "report";

/** The command timeout the sandbox tool's schema defaults to (`SandboxAgent.getTools()`). */
export const COMMAND_TIMEOUT_S = 600;

/** A tool the model may call, and the schema its input is checked against. */
export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: z.ZodType;
}

/** A tool call the model asked for. */
export interface ToolCallRequest {
  name: string;
  input: unknown;
}

/** A tool call, with the id its result answers. */
export interface ToolCall extends ToolCallRequest {
  id: string;
}

/** One tool call's result, as the model reads it. */
export interface ToolResult {
  id: string;
  name: string;
  /** The tool's output, or why it did not run. */
  output: string;
}

/**
 * One step's conversation, in the harness's own shape: the model adapter turns it into the AI
 * SDK's messages, so the loop needs no SDK and a test reads it as it is.
 */
export type EvalMessage =
  | { role: "user"; text: string }
  | { role: "assistant"; text: string; calls: readonly ToolCall[] }
  | { role: "tool"; results: readonly ToolResult[] };

/** One step's question to the model. */
export interface ModelRequest {
  /** The agent's system prompt. */
  system: string;
  messages: readonly EvalMessage[];
  /** The tools this step offers: every tool, or only the report on the turn's last step. */
  tools: readonly ToolSpec[];
  /** Whether the step must end in a tool call, as the factory's structured-output turns do. */
  requireToolCall: boolean;
}

/** One step's answer. */
export interface ModelAnswer {
  /** The text the model answered with; a step that ended in a tool call usually has none. */
  text: string;
  /** The tool calls it asked for, in the order it asked. */
  calls: readonly ToolCallRequest[];
}

/**
 * A model, as the harness calls it: one step at a time, with the whole conversation. It keeps no
 * state of its own, so the harness owns the turn and its cap.
 */
export type EvalModel = (request: ModelRequest) => Promise<ModelAnswer>;

/** What a command in the clone returned. */
export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** What an allowed URL returned. */
export interface FetchResult {
  status: number;
  text: string;
}

/**
 * Where the planner's tools run: a local clone of the case's commit, or a test's stand-in for it.
 * `root` is the clone's root, which the harness resolves `write_file` paths inside and which the
 * prompts are reworded to.
 */
export interface ToolHost {
  readonly root: string;
  /** Runs a bash command in the clone, as the sandbox tool does. */
  runCommand(command: string, timeoutSeconds: number): Promise<CommandResult>;
  /** Writes a whole file at `path`, which the harness has resolved inside the clone. */
  writeFile(path: string, content: string): Promise<void>;
  /** Reads an allowed URL, as the sandbox tool does. */
  fetchUrl(url: string): Promise<FetchResult>;
}

const runCommandInput = z.object({
  command: z.string().describe("The command, run with bash -lc"),
  timeoutSeconds: z
    .number()
    .int()
    .min(1)
    .max(1800)
    .optional()
    .describe(`Time limit, default ${COMMAND_TIMEOUT_S}`),
});

const writeFileInput = z.object({
  path: z.string().describe("Path relative to /workspace, or absolute under /workspace"),
  content: z.string().describe("The complete new file content"),
});

const fetchUrlInput = z.object({ url: z.string().describe("An https URL on an allowed host") });

/**
 * The tools the planner gets, as `SandboxAgent.getTools()` gives them. The paths say
 * `/workspace`, as the agent's do; `runPlanCase()` rewords them to the clone's path.
 */
export const PLAN_TOOLS: readonly ToolSpec[] = [
  {
    name: "run_command",
    description:
      "Run a bash command in /workspace inside the Linux sandbox. Returns the exit code and the tail of stdout and stderr.",
    inputSchema: runCommandInput,
  },
  {
    name: "write_file",
    description: "Create or replace a file inside /workspace with the given content.",
    inputSchema: writeFileInput,
  },
  {
    name: "fetch_url",
    description:
      "Fetch release notes, a changelog, an issue, or package metadata. Allowed hosts: github.com, raw.githubusercontent.com, api.github.com, registry.npmjs.org.",
    inputSchema: fetchUrlInput,
  },
];

/** The report tool, which ends the turn: the plan, in `planOutputSchema`'s shape. */
export const REPORT_SPEC: ToolSpec = {
  name: REPORT_TOOL,
  description:
    "Return the plan. This ends the turn; nothing else you call afterwards is read. Read the code you need first.",
  inputSchema: planOutputSchema,
};

/** What a plan case's run recorded, which `scoreCase()` reads. */
export type PlanRunOutcome = Extract<EvalOutcome, { agent: "plan" }>;

/** What `runPlanCase()` needs. */
export interface PlanRunOptions {
  /** The case: its issue, the commit to run against, and its step cap. */
  case: PlanCase;
  /** The Workers AI model id, which the outcome and the report name. */
  modelId: string;
  /** The model to drive: the CLI's AI Gateway client, or a test's scripted answers. */
  model: EvalModel;
  /** Where the tools run: the case's clone, or a test's stand-in. */
  tools: ToolHost;
  /** The repository's plan skill at the case's commit (`.agents/skills/plan/SKILL.md`). */
  skill: string;
  /** The repository's policy at the case's commit, which `validatePlan()` reads. */
  policy: RepoPolicy;
  /** The names at the repository's root at the case's commit (`validatePlan()`'s `root`). */
  root?: readonly string[];
  /** The model calls the turn may make; the case's cap when omitted (`--limit` overrides it). */
  limit?: number;
}

/**
 * Resolves a path the model gave us to an absolute path inside the clone at `root`, as
 * `resolveWorkspacePath()` resolves one inside the sandbox's `/workspace`. Throws if it escapes.
 */
export function resolveClonePath(root: string, input: string): string {
  const base = root.replace(/\/+$/, "");
  const absolute = input.startsWith("/") ? input : `${base}/${input}`;
  const parts: string[] = [];
  for (const part of absolute.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  const resolved = `/${parts.join("/")}`;
  if (!resolved.startsWith(`${base}/`)) {
    throw new Error(`Path "${input}" is outside ${base}`);
  }
  return resolved;
}

/**
 * The direction a case recorded: its issue's title and body, with no comments, and a pin of what
 * was recorded. The case keeps no author or timestamps, which the prompt shows but does not plan
 * from.
 */
async function directionOf(entry: PlanCase): Promise<Direction> {
  const { repo, issue, title, body } = entry.input;
  return {
    number: issue,
    url: `https://github.com/${repo}/issues/${issue}`,
    title,
    author: "unknown",
    body,
    comments: [],
    pin: { title, sha256: await directionHash(title, body), updated_at: "" },
  };
}

/** The agent's text with the sandbox's `/workspace` made the clone's path. */
function reword(text: string, root: string): string {
  return text.replaceAll("/workspace", root);
}

/** One line of a model's text answer, for a run's reason. */
function oneLine(text: string): string {
  const flat = text.replaceAll(/\s+/g, " ").trim();
  return flat.length > 200 ? `${flat.slice(0, 200)}…` : flat;
}

/** What a run that did not finish records. */
function ended(entry: PlanCase, modelId: string, reason: string): PlanRunOutcome {
  return {
    case: entry.id,
    model: modelId,
    finished: false,
    reason,
    agent: "plan",
    plan: null,
  };
}

/**
 * Runs one planner case: the plan step's prompt, a tool loop against the clone, and the turn's
 * required report. The turn gets `limit` model calls; every call but the last offers the three
 * tools and the report, and the last offers only the report, as Think pins the report on a turn's
 * last step. The run finishes only on a report that matches `planOutputSchema`; anything else
 * (a text answer, a call that threw, a report that does not parse, a used-up budget) is a run
 * that did not finish, with the reason `scoreCase()` reports.
 */
export async function runPlanCase(options: PlanRunOptions): Promise<PlanRunOutcome> {
  const { case: entry, modelId, model, tools, skill, policy, root } = options;
  const limit = options.limit ?? entry.caps.steps;
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error(`the turn's step limit must be a positive whole number, not ${limit}`);
  }
  const base = tools.root.replace(/\/+$/, "");
  const direction = await directionOf(entry);
  const system = reword(SYSTEM_PROMPT, base);
  const reworded = (spec: ToolSpec): ToolSpec => ({
    ...spec,
    description: reword(spec.description, base),
  });
  const reportSpec = reworded(REPORT_SPEC);
  const specs = [...PLAN_TOOLS.map(reworded), reportSpec];
  const prompt = reword(
    planPrompt({
      repo: entry.input.repo,
      headSha: entry.commit,
      skill,
      direction,
      previousBoard: null,
    }),
    base,
  );
  const messages: EvalMessage[] = [{ role: "user", text: prompt }];

  for (let step = 0; step < limit; step++) {
    const last = step === limit - 1;
    let answer: ModelAnswer;
    try {
      answer = await model({
        system,
        messages,
        tools: last ? [reportSpec] : specs,
        requireToolCall: true,
      });
    } catch (error) {
      return ended(entry, modelId, `the model call failed: ${describeError(error).message}`);
    }
    if (answer.calls.length === 0) {
      const said = oneLine(answer.text);
      return ended(
        entry,
        modelId,
        `the model answered without a tool call${said ? `: ${said}` : ""}`,
      );
    }
    const report = answer.calls.find((call) => call.name === REPORT_TOOL);
    if (report !== undefined) {
      const parsed = planOutputSchema.safeParse(report.input);
      if (!parsed.success) {
        const issues = parsed.error.issues
          .slice(0, 3)
          .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`);
        return ended(
          entry,
          modelId,
          `the report did not match the plan's schema: ${issues.join("; ")}`,
        );
      }
      return {
        case: entry.id,
        model: modelId,
        finished: true,
        reason: "",
        agent: "plan",
        plan: { plan: parsed.data, policy, ...(root === undefined ? {} : { root: [...root] }) },
      };
    }
    const calls: ToolCall[] = answer.calls.map((call, index) => ({
      id: `call-${step + 1}-${index + 1}`,
      name: call.name,
      input: call.input,
    }));
    const results: ToolResult[] = [];
    for (const call of calls) {
      results.push({ id: call.id, name: call.name, output: await execute(call, tools, base) });
    }
    messages.push({ role: "assistant", text: answer.text, calls }, { role: "tool", results });
  }
  return ended(entry, modelId, `the turn used its ${limit}-step budget without a report`);
}

/**
 * Runs one tool call, the way the sandbox's tools do: a bad input, a path outside the clone, a
 * host that fails, or a URL off the allowlist is an error the model reads back, not a failed run.
 */
async function execute(call: ToolCall, tools: ToolHost, base: string): Promise<string> {
  try {
    if (call.name === "run_command") {
      const parsed = runCommandInput.safeParse(call.input);
      if (!parsed.success) return badInput(call.name, parsed.error);
      const { command, timeoutSeconds } = parsed.data;
      const result = await tools.runCommand(command, timeoutSeconds ?? COMMAND_TIMEOUT_S);
      return JSON.stringify({
        exitCode: result.exitCode,
        stdout: truncateTail(result.stdout),
        stderr: truncateTail(result.stderr),
      });
    }
    if (call.name === "write_file") {
      const parsed = writeFileInput.safeParse(call.input);
      if (!parsed.success) return badInput(call.name, parsed.error);
      const target = resolveClonePath(base, parsed.data.path);
      await tools.writeFile(target, parsed.data.content);
      return `Wrote ${target}`;
    }
    if (call.name === "fetch_url") {
      const parsed = fetchUrlInput.safeParse(call.input);
      if (!parsed.success) return badInput(call.name, parsed.error);
      const url = assertFetchAllowed(parsed.data.url);
      const response = await tools.fetchUrl(url.href);
      return `HTTP ${response.status}\n${truncateHead(response.text)}`;
    }
    return `Error: there is no tool named ${call.name}.`;
  } catch (error) {
    return `Error: ${describeError(error).message}`;
  }
}

function badInput(name: string, error: z.ZodError): string {
  const issues = error.issues
    .slice(0, 3)
    .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`);
  return `Error: ${name}'s input is invalid: ${issues.join("; ")}`;
}
