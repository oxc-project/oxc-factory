/**
 * The eval's harness: one planner turn, driven the way the plan agent's `plan` step drives it.
 * It builds the agent's prompts from a case (`SYSTEM_PROMPT` and `planPrompt()`), runs a tool
 * loop over the case's clone with the agent's three tools, ends on the report tool, and caps the
 * turn at a step limit. The model and the tools are injected, so a test runs the loop with a
 * scripted model and a temporary clone: no network and no real model.
 *
 * The harness reads no clock and writes no file of its own: a run's only effects are the tool
 * calls the model made in its clone.
 */
import type { Direction } from "../plan/direction.ts";
import { SYSTEM_PROMPT, planPrompt } from "../plan/prompt.ts";
import type { PlanCase } from "./case.ts";
import {
  FETCH_URL,
  REPORT_PLAN,
  RUN_COMMAND,
  WORKSPACE_TOOL_NAMES,
  WRITE_FILE,
  fetchUrlInput,
  readToolInput,
  reportPlanInput,
  runCommandInput,
  writeFileInput,
} from "./tools.ts";

/** Every tool a turn's model may call, in the order the answer to an unknown one names them. */
export const TURN_TOOLS = [...WORKSPACE_TOOL_NAMES, REPORT_PLAN] as const;

/** One tool call a model made, as its step reported it. */
export interface EvalToolCall {
  /** The provider's id for the call, which its result answers. */
  id: string;
  name: string;
  input: unknown;
}

/** A message of the turn's conversation, in the eval's own shape: the client converts it. */
export type EvalMessage =
  | { role: "user"; text: string }
  | { role: "assistant"; text: string; toolCalls: readonly EvalToolCall[] }
  | { role: "tool"; call: EvalToolCall; result: string };

/** One model call: the conversation so far, and the tools it may call. */
export interface EvalModelRequest {
  system: string;
  messages: readonly EvalMessage[];
  /** The tools this step may call, by name. */
  tools: readonly string[];
}

/** What one model call answered: its text, and the tool calls it made. */
export interface EvalModelStep {
  text: string;
  toolCalls: readonly EvalToolCall[];
}

/** The tools a turn's model calls, run against the case's clone: `scripts/local.ts` runs them on
 * the clone in Node, and a test runs them on a temporary one. */
export interface EvalTools {
  runCommand(command: string, timeoutSeconds?: number): Promise<string>;
  writeFile(path: string, content: string): Promise<string>;
  fetchUrl(url: string): Promise<string>;
}

/** The model a turn drives: one call per step. */
export interface EvalModel {
  call(request: EvalModelRequest): Promise<EvalModelStep>;
}

/**
 * The direction the case's run plans: the issue as it was recorded. A case holds only the title
 * and body, so the direction has no comments, no previous plan and no recorded author.
 */
export function caseDirection(entry: PlanCase): Direction {
  const { repo, issue, title, body } = entry.input;
  return {
    number: issue,
    url: `https://github.com/${repo}/issues/${issue}`,
    title,
    author: "case",
    body,
    comments: [],
    pin: { title, sha256: "", updated_at: "" },
  };
}

/** The plan step's prompt for a case: the repository, the skill, and the direction, wrapped. */
export function planTurnPrompt(entry: PlanCase, skill: string): string {
  return planPrompt({
    repo: entry.input.repo,
    headSha: entry.commit,
    skill,
    direction: caseDirection(entry),
    previousBoard: null,
  });
}

export interface PlanTurnOptions {
  /** The case the turn is of. */
  entry: PlanCase;
  /** The model the turn drives. */
  model: EvalModel;
  /** The tools the model's calls run. */
  tools: EvalTools;
  /** The repository's plan skill, as the clone has it (`SKILL_PATH`). */
  skill: string;
  /** The most model calls the turn may make; the case's cap when absent. */
  limit?: number;
}

/** What one planner turn ended with. */
export interface PlanTurn {
  /** The plan the model reported, or null when it never reported one the schema accepts. */
  plan: unknown;
  /** Whether the turn ended in its report, as the plan step's turn does. */
  finished: boolean;
  /** Why it did not finish, for the report; empty when it did. */
  reason: string;
  /** The model calls the turn made. */
  steps: number;
}

/**
 * Runs one planner turn: the plan step's prompt, then model calls until one calls the report
 * tool or the step limit is reached. Each model call is a step, as each model call is a step of
 * the agent's turn; a call that answers text alone costs a step, and the loop asks again. The
 * tools run in the clone; a tool that throws or refuses its input answers the model with the
 * error instead of ending the turn, as the sandbox's tools do. A report that does not match the
 * plan's schema fails the turn, as the step's structured output would; a step that calls the
 * report ends the turn there, and its other calls are not run.
 */
export async function runPlanTurn(options: PlanTurnOptions): Promise<PlanTurn> {
  const limit = options.limit ?? options.entry.caps.steps;
  const messages: EvalMessage[] = [
    { role: "user", text: planTurnPrompt(options.entry, options.skill) },
  ];
  let steps = 0;
  while (steps < limit) {
    steps += 1;
    const step = await options.model.call({ system: SYSTEM_PROMPT, messages, tools: TURN_TOOLS });
    messages.push({ role: "assistant", text: step.text, toolCalls: step.toolCalls });
    for (const call of step.toolCalls) {
      if (call.name === REPORT_PLAN) {
        const reported = readToolInput(reportPlanInput, call.input);
        if (!reported.ok) return { plan: null, finished: false, reason: reported.error, steps };
        return { plan: reported.input, finished: true, reason: "", steps };
      }
      messages.push({ role: "tool", call, result: await runTool(call, options.tools) });
    }
  }
  return {
    plan: null,
    finished: false,
    reason: `the turn used its whole ${limit}-step budget without returning the plan`,
    steps,
  };
}

/** Runs one tool call in the clone, answering the model with its result or its error. */
async function runTool(call: EvalToolCall, tools: EvalTools): Promise<string> {
  try {
    switch (call.name) {
      case RUN_COMMAND: {
        const input = readToolInput(runCommandInput, call.input);
        if (!input.ok) return `Error: ${input.error}`;
        return await tools.runCommand(input.input.command, input.input.timeoutSeconds);
      }
      case WRITE_FILE: {
        const input = readToolInput(writeFileInput, call.input);
        if (!input.ok) return `Error: ${input.error}`;
        return await tools.writeFile(input.input.path, input.input.content);
      }
      case FETCH_URL: {
        const input = readToolInput(fetchUrlInput, call.input);
        if (!input.ok) return `Error: ${input.error}`;
        return await tools.fetchUrl(input.input.url);
      }
      default:
        return `Error: there is no tool named ${JSON.stringify(call.name)}; the tools are ${TURN_TOOLS.join(", ")}.`;
    }
  } catch (error) {
    return `Error: ${error instanceof Error ? error.message : String(error)}`;
  }
}
