import { defineHandler } from "void";
import { isWorkflowName, toInstanceSummary } from "../../../../src/runs.ts";
import { bindings, liveStatus } from "../_read.ts";

/** Runs the website lists per agent. */
const LIST_LIMIT = 50;

/**
 * GET /api/runs/<workflow>: the Workflow's latest runs, newest first, as the Cloudflare Workflows
 * API's instance summaries. Public, as the website that shows them is.
 */
export const GET = defineHandler(async (c) => {
  const workflow = c.req.param("workflow") ?? "";
  if (!isWorkflowName(workflow)) return c.json({ error: `unknown workflow ${workflow}` }, 404);
  const runs = await bindings().RUN_INDEX.getByName(workflow).list(LIST_LIMIT);
  const live = await Promise.all(runs.map((run) => liveStatus(workflow, run.id)));
  return c.json(runs.map((run, i) => toInstanceSummary(run, live[i] ?? null)));
});
