import { getAgentByName } from "agents";
import type { BumpAgent } from "./agent.ts";

export { BumpAgent } from "./agent.ts";
export { BumpDepsWorkflow } from "./workflow.ts";

/** One agent (and sandbox) per target repository. */
function agentFor(env: Env) {
  // The binding refers to this Worker by name, so its generated type is untyped.
  const namespace = env.BUMP_AGENT as DurableObjectNamespace<BumpAgent>;
  return getAgentByName<Env, BumpAgent>(namespace, env.TARGET_REPO);
}

/** Compares in constant time; hashing first makes the lengths equal. */
async function tokenMatches(given: string, expected: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all(
    [given, expected].map((s) => crypto.subtle.digest("SHA-256", encoder.encode(s))),
  );
  return crypto.subtle.timingSafeEqual(a, b);
}

export default {
  /** `POST /run` with `Authorization: Bearer <RUN_TOKEN>` starts a run now. Nothing else is served. */
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname !== "/run") return new Response("Not found", { status: 404 });
    if (request.method !== "POST") {
      return new Response("Method not allowed", { status: 405, headers: { allow: "POST" } });
    }
    const auth = request.headers.get("authorization") ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice("Bearer ".length) : "";
    if (!env.RUN_TOKEN || !token || !(await tokenMatches(token, env.RUN_TOKEN))) {
      return new Response("Unauthorized", { status: 401 });
    }

    const now = new Date();
    const date = now.toISOString().slice(0, 10);
    // Distinct from the cron's `bump-<date>`, so a manual run never collides with it.
    const id = `bump-manual-${now.getTime()}`;
    const agent = await agentFor(env);
    await agent.startRun(date, id);
    console.log(`bump-deps manual run ${id} started for ${env.TARGET_REPO}`);
    return Response.json({ id }, { status: 202 });
  },

  async scheduled(controller, env) {
    const date = new Date(controller.scheduledTime).toISOString().slice(0, 10);
    const agent = await agentFor(env);
    const id = await agent.startRun(date);
    console.log(`bump-deps run ${id} started for ${env.TARGET_REPO}`);
  },
} satisfies ExportedHandler<Env>;
