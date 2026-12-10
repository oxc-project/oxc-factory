/**
 * The eval's tools: the three the plan agent's turn gives its model, and the report tool a turn
 * must end in. Their names, descriptions and input schemas are the agent's (`getTools()` in
 * `src/sandbox-agent.ts`), so a model meets the same tools it meets in production; the harness
 * and the AI Gateway client both build their tools from here, and the local runner reads the
 * input with the same schema.
 */
import { z } from "zod";
import { planOutputSchema } from "../plan/board.ts";

/** `run_command`: a bash command in the clone. */
export const RUN_COMMAND = "run_command";
/** `write_file`: replaces a whole file in the clone. */
export const WRITE_FILE = "write_file";
/** `fetch_url`: reads a page from an allowed host. */
export const FETCH_URL = "fetch_url";
/** The report tool: the plan a turn ends in, as the plan step's structured output. */
export const REPORT_PLAN = "report_plan";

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

export const REPORT_PLAN_DESCRIPTION =
  "Return the plan for the direction: the summary, the tasks with their file areas and done conditions, the questions that block it, and what it leaves out. Calling it ends the turn, so call it once you have read what you need.";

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

/** The plan a turn reports, with the agent's own schema, so a report the factory would refuse fails. */
export const reportPlanInput = planOutputSchema;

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
