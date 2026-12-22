/**
 * The eval's tools: the four a turn's model may call (the three workspace tools and `activate_skill`),
 * and the report tool a turn must end in. Their names, descriptions and input schemas are the
 * agent's (`getTools()` in `src/sandbox-agent.ts` and each step's `output`), so a model meets the
 * same tools it meets in production; the harness and the AI Gateway client both build their tools
 * from here, and the local runner reads the input with the same schema.
 *
 * The report tool of a change's turn is the name the factory's `step.prompt` gives it
 * (`think_final_answer`), because the build prompt names it in its step budget; the schema behind
 * that name is the turn's own (`ReportTool`), so one client can offer a plan turn the plan's
 * report tool and a build turn the build's.
 */
import { z } from "zod";
import { buildSchema } from "../build/report.ts";
import { planOutputSchema } from "../plan/board.ts";
import { reviewSchema } from "../review/report.ts";
import { ACTIVATE_SKILL } from "../skills.ts";

/** `run_command`: a bash command in the clone. */
export const RUN_COMMAND = "run_command";
/** `write_file`: replaces a whole file in the clone. */
export const WRITE_FILE = "write_file";
/** `fetch_url`: reads a page from an allowed host. */
export const FETCH_URL = "fetch_url";
/**
 * `activate_skill`: loads one of the skills the system prompt lists. Its name is the
 * production tool's (`ACTIVATE_SKILL`), so a model meets the same tool in the eval as in a run.
 */
export const LOAD_SKILL = ACTIVATE_SKILL;
/** The report tool: the plan a turn ends in, as the plan step's structured output. */
export const REPORT_PLAN = "report_plan";
/**
 * The report tool the factory gives every `step.prompt` turn (`REPORT_TOOL` in
 * `src/build/prompt.ts`): the build report and the review end in it.
 */
export const REPORT_TURN = "think_final_answer";

/** The workspace tools, in the order the prompt names them. */
export const WORKSPACE_TOOL_NAMES = [RUN_COMMAND, WRITE_FILE, FETCH_URL] as const;

/** The hosts `fetch_url` may read, as `assertFetchAllowed()` allows them. */
export const FETCH_ALLOWED_HOSTS = [
  "github.com",
  "raw.githubusercontent.com",
  "api.github.com",
  "registry.npmjs.org",
] as const;

/** The longest a `run_command` may run, as the sandbox's tool allows. */
export const COMMAND_TIMEOUT_S = 600;

export const RUN_COMMAND_DESCRIPTION =
  "Run a bash command in /workspace inside the Linux sandbox. Returns the exit code and the tail of stdout and stderr.";

export const WRITE_FILE_DESCRIPTION =
  "Create or replace a file inside /workspace with the given content.";

export const FETCH_URL_DESCRIPTION = `Fetch release notes, a changelog, an issue, or package metadata. Allowed hosts: ${FETCH_ALLOWED_HOSTS.join(", ")}.`;

/** What `activate_skill` tells the model, word for word from Think's `createSkillTools()`. */
export const LOAD_SKILL_DESCRIPTION =
  "Activate a skill by name. Use this when the user's task matches one of the available skills.";

export const REPORT_PLAN_DESCRIPTION =
  "Return the plan for the direction: the summary, the tasks with their file areas and done conditions, the questions that block it, and what it leaves out. Calling it ends the turn, so call it once you have read what you need.";

export const REPORT_BUILD_DESCRIPTION =
  "Return the build report: whether the workspace now holds the task's change and passes verification, and a summary: why, how behavior differs before and after, and the risks, with no file or test lists. Calling it ends the turn, so call it once `vp run ready` passes.";

export const REPORT_REVIEW_DESCRIPTION =
  "Return the review: your verdict, your assessment in the summary (not a description of the change), your findings and the checks you ran.";

export const runCommandInput = z.object({
  command: z.string().describe("The command, run with bash -lc"),
  timeoutSeconds: z
    .number()
    .int()
    .min(1)
    .max(1800)
    .optional()
    .describe(`Time limit, default ${COMMAND_TIMEOUT_S}`),
});

export const writeFileInput = z.object({
  path: z.string().describe("Path relative to /workspace, or absolute under /workspace"),
  content: z.string().describe("The complete new file content"),
});

export const fetchUrlInput = z.object({
  url: z.string().describe("An https URL on an allowed host"),
});

/** `activate_skill`'s input, as `SandboxAgent.getTools()` states it: the skill's name, and nothing else. */
export const loadSkillInput = z.object({
  name: z.string(),
});

/** The plan a turn reports, with the agent's own schema, so a report the factory would refuse fails. */
export const reportPlanInput = planOutputSchema;

/** The build report an implement turn returns, with the agent's own schema. */
export const reportBuildInput = buildSchema;

/** The review a review call returns, with the agent's own schema. */
export const reportReviewInput = reviewSchema;

/**
 * The structured-output tool a turn ends in, as the client offers it: its name, the description
 * the model reads, and the schema its input must match — the agent's own, so a report the
 * factory would refuse fails here too.
 */
export interface ReportTool {
  name: string;
  description: string;
  schema: z.ZodType;
}

/** The plan step's report tool. */
export const reportPlanTool: ReportTool = {
  name: REPORT_PLAN,
  description: REPORT_PLAN_DESCRIPTION,
  schema: reportPlanInput,
};

/** The implement step's report tool: the build report. */
export const reportBuildTool: ReportTool = {
  name: REPORT_TURN,
  description: REPORT_BUILD_DESCRIPTION,
  schema: reportBuildInput,
};

/** The review step's report tool: the review. */
export const reportReviewTool: ReportTool = {
  name: REPORT_TURN,
  description: REPORT_REVIEW_DESCRIPTION,
  schema: reportReviewInput,
};

/** One tool's input, as the model gave it, read with the tool's schema. */
export type ToolInput<S extends z.ZodType> =
  | { ok: true; input: z.infer<S> }
  | { ok: false; error: string };

/**
 * Reads a tool call's input with the tool's schema, as the AI SDK does for a real model call and
 * the harness does for a scripted one: an input that does not match comes back as the text the
 * model is told, never as a tool run on it.
 */
export function readToolInput<S extends z.ZodType>(schema: S, input: unknown): ToolInput<S> {
  const parsed = schema.safeParse(input);
  if (parsed.success) return { ok: true, input: parsed.data };
  const issues = parsed.error.issues
    .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
    .join("; ");
  return { ok: false, error: `the input does not match the tool's schema: ${issues}` };
}
