/**
 * The eval's harness: one agent turn, driven the way the agent's own step drives it. It builds the
 * agent's prompts from a case (`SYSTEM_PROMPT` and `planPrompt()` for the planner, and
 * `change.ts`'s prompts for the implement turn of a build or triage case), runs a tool loop over
 * the case's clone with the agent's tools, ends on the report tool, and caps the turn at a step
 * limit. A change is then reviewed the way the review agent reviews a pull request: the review
 * agent's prompt, its report tool, and `run_command` over the clone, in as many calls as it needs
 * to read the change. The model and the tools are injected, so a test runs the loops with a
 * scripted model and a temporary clone: no network and no real model.
 *
 * The harness reads no clock and writes no file of its own: a run's only effects are the tool
 * calls the model made in its clone.
 */
import type { TurnSteps } from "../build/budget.ts";
import type { SkillCatalog } from "agents/skills";
import type { Direction } from "../plan/direction.ts";
import { SYSTEM_PROMPT, planPrompt } from "../plan/prompt.ts";
import { alreadyActive, type SkillFile } from "../skills.ts";
import type { ChangeCase, PlanCase } from "./case.ts";
import { turnSkills, withCatalog } from "./skills.ts";
import {
  FETCH_URL,
  LOAD_SKILL,
  REPORT_PLAN,
  REPORT_TURN,
  type ReportTool,
  RUN_COMMAND,
  WORKSPACE_TOOL_NAMES,
  WRITE_FILE,
  fetchUrlInput,
  loadSkillInput,
  readToolInput,
  reportBuildTool,
  reportPlanInput,
  reportPlanTool,
  reportReviewTool,
  runCommandInput,
  writeFileInput,
} from "./tools.ts";

/**
 * The skills a change case's turn may load: the case's own, and the extras at its clone, which
 * stand in the build agent's folder as the turn's prompt lists them and `activate_skill` answers
 * from them. The implement turn is the build agent's, for a triage case too.
 */
export function changeTurnSkills(
  entry: ChangeCase,
  cloneSkills: readonly SkillFile[] = [],
): Promise<SkillCatalog> {
  return turnSkills({ agent: "build", caseSkills: entry.skills ?? [], cloneSkills });
}

/**
 * Every tool a plan turn's model may call, in the order the answer to an unknown one names them:
 * the workspace tools, `activate_skill` (which every production turn has), and the plan's report.
 */
export const TURN_TOOLS = [...WORKSPACE_TOOL_NAMES, LOAD_SKILL, REPORT_PLAN] as const;

/**
 * Every tool a change turn's model may call: the workspace tools, `activate_skill`, and the report
 * tool the factory's `step.prompt` gives the turn: the build report's, for a triage case too,
 * whose bug the build agent builds (`CHANGE_REPORT_TOOLS`).
 */
export const CHANGE_TOOLS = [...WORKSPACE_TOOL_NAMES, LOAD_SKILL, REPORT_TURN] as const;

/** The report tool each change turn ends in, with the schema its report must match. */
export const CHANGE_REPORT_TOOLS: Readonly<Record<ChangeCase["agent"], ReportTool>> = {
  build: reportBuildTool,
  triage: reportBuildTool,
};

/**
 * The tools a review call may use: `run_command`, which reads the change in the clone as the
 * review agent does in production (`git diff origin/<base>...HEAD`), and the review's report
 * tool. The call gets no `write_file` and no `fetch_url`: it reads the change and the code
 * around it, and the runner makes its command read-only by putting the clone back after each one
 * (`reviewTools()` in `scripts/local.ts`).
 */
export const REVIEW_TOOLS = [RUN_COMMAND, REPORT_TURN] as const;

/**
 * The most model calls one review may make. The review step's turn sets no `maxSteps` of its own,
 * so the eval caps it here: a review that spends the whole cap reading records no verdict, and the
 * score fails closed rather than guess one.
 */
export const REVIEW_STEPS = 12;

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

/** One model call: the conversation so far, the tools it may call, and the report it must end in. */
export interface EvalModelRequest {
  system: string;
  messages: readonly EvalMessage[];
  /** The tools this step may call, by name, the report tool included. */
  tools: readonly string[];
  /** The structured-output tool the turn ends in, with the schema its input must match. */
  output: ReportTool;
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

/**
 * The plan step's prompt for a case: the repository, the skill, the index of the extras the turn
 * may load (`turnSkills()`), and the direction, wrapped.
 */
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
  /**
   * The extras at the case's clone (`readExtraSkills()` in `scripts/local.ts`), which join the
   * case's skills in the turn's catalog. None when absent, as a clone without extras has.
   */
  cloneSkills?: readonly SkillFile[];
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
  /** The skills the turn loaded before its report, oldest first: `skills-loaded` reads them. */
  loads: readonly string[];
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
  const catalog = await turnSkills({
    agent: "plan",
    caseSkills: options.entry.skills ?? [],
    cloneSkills: options.cloneSkills ?? [],
  });
  const state: TurnSkills = { catalog, loaded: [] };
  const messages: EvalMessage[] = [
    { role: "user", text: planTurnPrompt(options.entry, options.skill) },
  ];
  let steps = 0;
  while (steps < limit) {
    steps += 1;
    const step = await options.model.call({
      system: withCatalog(SYSTEM_PROMPT, catalog),
      messages,
      tools: TURN_TOOLS,
      output: reportPlanTool,
    });
    messages.push({ role: "assistant", text: step.text, toolCalls: step.toolCalls });
    for (const call of step.toolCalls) {
      if (call.name === REPORT_PLAN) {
        const reported = readToolInput(reportPlanInput, call.input);
        const loads = [...state.loaded];
        if (!reported.ok) {
          return { plan: null, finished: false, reason: reported.error, steps, loads };
        }
        return { plan: reported.input, finished: true, reason: "", steps, loads };
      }
      messages.push({
        role: "tool",
        call,
        result: await runTool(call, options.tools, TURN_TOOLS, state),
      });
    }
  }
  return {
    plan: null,
    finished: false,
    reason: `the turn used its whole ${limit}-step budget without returning the plan`,
    steps,
    loads: [...state.loaded],
  };
}

export interface ChangeTurnOptions {
  /** The case the turn is of: its agent names the report tool, and its cap the limit. */
  entry: ChangeCase;
  /** The model the turn drives. */
  model: EvalModel;
  /** The tools the model's calls run. */
  tools: EvalTools;
  /** The turn's system prompt: the agent's own (`changeSystemPrompt()`). */
  system: string;
  /** The turn's prompt (`changePrompt()`): the implement step's. */
  prompt: string;
  /**
   * The skills the turn's `activate_skill` answers from: the case's skills and the clone's, as
   * `turnSkills()` built them for the prompt. None when absent, so a turn can load nothing.
   */
  skills?: SkillCatalog;
  /** The most model calls the turn may make; the case's cap when absent. */
  limit?: number;
}

/** What one build or triage turn ended with. */
export interface ChangeTurn {
  /** The report the model returned, or null when the turn ended without one. */
  report: unknown;
  /** Whether the turn ended in its report tool, as the step's turn does. */
  finished: boolean;
  /** Why it did not finish, for the report; empty when it did. */
  reason: string;
  /** The model calls the turn made and its budget, as the build agent records them. */
  steps: TurnSteps;
  /**
   * The skills the turn loaded before its first `write_file`, oldest first: a load after the
   * change started is not one the work read, and `skills-loaded` counts only these.
   */
  loads: readonly string[];
}

/**
 * Runs one build or triage turn: the step's prompt, then model calls until one calls the report
 * tool or the budget is spent, as `runPlanTurn()` does for the planner. It differs where the
 * implementer's turn differs from the planner's: a step that answers text alone ends the turn
 * without a report, as the build prompt says it does, and the budget's last step is offered the
 * report tool alone, which is the one step Think lets a turn that is out of steps make. So a turn
 * that reports on its last step has run out of steps (`ranOutOfSteps()`), whatever it reported.
 */
export async function runChangeTurn(options: ChangeTurnOptions): Promise<ChangeTurn> {
  const budget = options.limit ?? options.entry.caps.steps;
  const output = CHANGE_REPORT_TOOLS[options.entry.agent];
  const system = options.skills ? withCatalog(options.system, options.skills) : options.system;
  const state: TurnSkills = { catalog: options.skills ?? null, loaded: [] };
  const messages: EvalMessage[] = [{ role: "user", text: options.prompt }];
  // The loads the turn had before its first write: the work read them, and the change started
  // after them. Null until that write, so a turn that writes nothing counts every load.
  let beforeWrite: readonly string[] | null = null;
  const loads = (): readonly string[] => [...(beforeWrite ?? state.loaded)];
  let steps = 0;
  while (steps < budget) {
    steps += 1;
    const last = steps === budget;
    const step = await options.model.call({
      system,
      messages,
      tools: last ? [output.name] : CHANGE_TOOLS,
      output,
    });
    messages.push({ role: "assistant", text: step.text, toolCalls: step.toolCalls });
    if (step.toolCalls.length === 0) {
      return {
        report: null,
        finished: false,
        reason: `the turn answered with text alone, without calling ${output.name}`,
        steps: { steps, budget },
        loads: loads(),
      };
    }
    for (const call of step.toolCalls) {
      if (call.name === output.name) {
        return {
          report: call.input,
          finished: true,
          reason: "",
          steps: { steps, budget },
          loads: loads(),
        };
      }
      if (call.name === WRITE_FILE && beforeWrite === null) beforeWrite = [...state.loaded];
      messages.push({
        role: "tool",
        call,
        result: await runTool(call, options.tools, CHANGE_TOOLS, state),
      });
    }
  }
  return {
    report: null,
    finished: false,
    reason: `the turn used its whole ${budget}-step budget without returning its report`,
    steps: { steps, budget },
    loads: loads(),
  };
}

/** What one review call answered. */
export interface ReviewCall {
  /** The review the model returned, or null when its call did not return one. */
  report: unknown;
  /** Whether the call ended in the review's report tool. */
  finished: boolean;
  /** Why it did not, for the report; empty when it did. */
  reason: string;
}

export interface ReviewCallOptions {
  /** The model the call asks. */
  model: EvalModel;
  /** The review agent's system prompt and prompt (`reviewCallInput()`). */
  system: string;
  prompt: string;
  /** The tools the review's calls run, in the clone the change was made in. */
  tools: EvalTools;
  /** The most model calls the review may make; `REVIEW_STEPS` when absent. */
  limit?: number;
}

/**
 * Asks the review agent's verdict on a change: the review agent's prompt, then model calls that
 * read the clone with `run_command` until one returns the review in the report tool, as the
 * review step's turn does. A call that answers with text alone leaves no verdict, and the call says
 * so instead of guessing one; a call that spends its whole budget reading does too.
 */
export async function runReviewCall(options: ReviewCallOptions): Promise<ReviewCall> {
  const limit = options.limit ?? REVIEW_STEPS;
  const messages: EvalMessage[] = [{ role: "user", text: options.prompt }];
  let steps = 0;
  while (steps < limit) {
    steps += 1;
    const step = await options.model.call({
      system: options.system,
      messages,
      tools: REVIEW_TOOLS,
      output: reportReviewTool,
    });
    messages.push({ role: "assistant", text: step.text, toolCalls: step.toolCalls });
    if (step.toolCalls.length === 0) {
      return {
        report: null,
        finished: false,
        reason: `the review's call did not return ${REPORT_TURN}`,
      };
    }
    for (const call of step.toolCalls) {
      if (call.name === REPORT_TURN) return { report: call.input, finished: true, reason: "" };
      messages.push({
        role: "tool",
        call,
        result: await runTool(call, options.tools, REVIEW_TOOLS, noSkills()),
      });
    }
  }
  return {
    report: null,
    finished: false,
    reason: `the review used its whole ${limit}-call budget without returning ${REPORT_TURN}`,
  };
}

/** The skills a turn may load, and the loads it has made so far, oldest first. */
interface TurnSkills {
  catalog: SkillCatalog | null;
  loaded: string[];
}

/** A call with no skills to load: a review call, which is offered no `activate_skill`. */
function noSkills(): TurnSkills {
  return { catalog: null, loaded: [] };
}

/**
 * Runs one tool call in the clone, answering the model with its result or its error. A tool the
 * step was not offered is refused, whatever it is: a review call has no `write_file`, and a turn
 * that calls one anyway must not reach the clone through the harness. `activate_skill` never touches
 * the clone: it answers from the turn's skills as Think's catalog does,
 * so an unknown name is an error the model reads.
 */
async function runTool(
  call: EvalToolCall,
  tools: EvalTools,
  names: readonly string[],
  state: TurnSkills,
): Promise<string> {
  if (!names.includes(call.name)) return unknownTool(call.name, names);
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
      case LOAD_SKILL: {
        const input = readToolInput(loadSkillInput, call.input);
        if (!input.ok) return `Error: ${input.error}`;
        const { name } = input.input;
        if (state.loaded.includes(name)) return alreadyActive(name);
        const answer = state.catalog?.activate(name);
        if (!answer?.ok) return `Error: ${answer?.error.message ?? `Skill not found: ${name}`}`;
        state.loaded.push(name);
        return answer.value;
      }
      default:
        return unknownTool(call.name, names);
    }
  } catch (error) {
    return `Error: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** What a step is told when it calls a tool it was not offered. */
function unknownTool(name: string, names: readonly string[]): string {
  return `Error: there is no tool named ${JSON.stringify(name)}; the tools are ${names.join(", ")}.`;
}
