/**
 * The read-only API: an agent's runs, and a run's steps and log, the same data the pages show.
 * The pages and these routes are both public (Void Cloud protects a whole project or nothing, so
 * there is no Access application to put in front of one of them), and it serves only the fields
 * `../run-view.ts` lists as safe to publish. Server-only.
 *
 * `?format=text` answers in plain text like `apps/factory/scripts/logs.ts` (`&verbose=1` keeps
 * whole command output); anything else answers in JSON. Logs carry untrusted text (issue and
 * pull request content, command output), so a reader treats them as data.
 */
import { findAgent, type Agent } from "../agents.ts";
import { runText, runsText } from "../run-text.ts";
import { CloudflareApiError } from "./cloudflare.ts";
import { readRun, readRuns } from "./run-data.ts";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function text(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });
}

function wantsText(request: Request): boolean {
  return new URL(request.url).searchParams.get("format") === "text";
}

function failure(request: Request, message: string, status: number): Response {
  return wantsText(request) ? text(`${message}\n`, status) : json({ error: message }, status);
}

async function answer(
  request: Request,
  agentId: string,
  read: (agent: Agent) => Promise<Response>,
): Promise<Response> {
  const agent = findAgent(agentId);
  if (!agent) return failure(request, `Unknown agent ${agentId}`, 404);
  try {
    return await read(agent);
  } catch (error) {
    console.error(error);
    // The API's own message, without the request path, which names the account.
    if (error instanceof CloudflareApiError) {
      if (error.status === 404) return failure(request, "Not found", 404);
      return failure(request, `Cloudflare API: ${error.detail}`, 502);
    }
    return failure(request, error instanceof Error ? error.message : String(error), 502);
  }
}

export function runsResponse(request: Request, agentId: string): Promise<Response> {
  return answer(request, agentId, async (agent) => {
    const runs = await readRuns(agent.workflow);
    return wantsText(request) ? text(runsText(runs)) : json({ agent: agent.id, runs });
  });
}

export function runResponse(request: Request, agentId: string, runId: string): Promise<Response> {
  return answer(request, agentId, async (agent) => {
    const view = await readRun(agent.workflow, runId);
    if (!wantsText(request)) return json({ agent: agent.id, runId, ...view });
    const verbose = new URL(request.url).searchParams.get("verbose") === "1";
    return text(runText(runId, view, verbose));
  });
}
