import { defineHandler } from "void";
import {
  isWorkflowName,
  MAX_RUN_EVENTS,
  toInstance,
  toTelemetryEvent,
} from "../../../../src/runs.ts";
import { bindings, liveStatus } from "../_read.ts";

/**
 * GET /api/runs/<workflow>/<id>: one run as the Cloudflare Workflows API's instance, and its
 * events as Workers Logs events, oldest first. Public, as the website that shows them is.
 */
export const GET = defineHandler(async (c) => {
  const workflow = c.req.param("workflow") ?? "";
  const id = c.req.param("id") ?? "";
  if (!isWorkflowName(workflow)) return c.json({ error: `unknown workflow ${workflow}` }, 404);
  const run = await bindings().RUN_INDEX.getByName(workflow).get(id);
  if (run === null) return c.json({ error: `no run ${id}` }, 404);
  const log = bindings().RUN_LOG.getByName(id);
  const [live, events, total] = await Promise.all([
    liveStatus(workflow, id),
    log.read(MAX_RUN_EVENTS),
    log.count(),
  ]);
  return c.json({
    instance: toInstance(run, live),
    events: events.map((event) => toTelemetryEvent(id, event)),
    truncated: total > events.length,
  });
});
