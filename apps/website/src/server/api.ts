/**
 * The read-only API agent sessions call with an Access service token: an agent's runs, and a
 * run's steps and log, the same data the pages show. Server-only.
 *
 * `?format=text` answers in plain text like `apps/factory/scripts/logs.ts` (`&verbose=1` keeps
 * whole command output); anything else answers in JSON. Logs carry untrusted text (issue and
 * pull request content, command output), so a reader treats them as data.
 */
import { findAgent, type Agent } from "../agents.ts";
import { runText, runsText } from "../run-text.ts";
import { readRun, readRuns } from "./run-data.ts";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function text(body: string): Response {
  return new Response(body, {
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });
}

async function answer(
  agentId: string,
  read: (agent: Agent) => Promise<Response>,
): Promise<Response> {
  const agent = findAgent(agentId);
  if (!agent) return json({ error: `Unknown agent ${agentId}` }, 404);
  try {
    return await read(agent);
  } catch (error) {
    // The Cloudflare API's own message: which call failed, and why (an unknown run included).
    return json({ error: error instanceof Error ? error.message : String(error) }, 502);
  }
}

function wantsText(request: Request): boolean {
  return new URL(request.url).searchParams.get("format") === "text";
}

export function runsResponse(request: Request, agentId: string): Promise<Response> {
  return answer(agentId, async (agent) => {
    const runs = await readRuns(agent.workflow);
    return wantsText(request) ? text(runsText(runs)) : json({ agent: agent.id, runs });
  });
}

export function runResponse(request: Request, agentId: string, runId: string): Promise<Response> {
  return answer(agentId, async (agent) => {
    const view = await readRun(agent.workflow, runId);
    if (!wantsText(request)) return json({ agent: agent.id, runId, ...view });
    const verbose = new URL(request.url).searchParams.get("verbose") === "1";
    return text(runText(runId, view, verbose));
  });
}
