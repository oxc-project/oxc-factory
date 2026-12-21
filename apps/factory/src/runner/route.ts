/**
 * `GET /sandbox`: the relay's WebSocket upgrade, verified before any Durable Object sees it.
 *
 * A run dispatched on the repository's own GitHub-hosted runner dials back here, carrying the
 * OIDC token GitHub gave its job in the `x-factory-oidc` header. The checks run in a fixed order,
 * and one that fails closes the socket at once:
 *
 * 1. the global limit, keyed by the connecting IP and never by the token, so a request with a
 *    junk token spends its share too;
 * 2. the token's size cap, then `statelessVerify()` (`runner/oidc.ts`): RS256, a `kid`, GitHub's
 *    signature, the issuer, the audience from the fixed `FACTORY_URL` binding, and `exp` and
 *    `nbf` against the clock. Nothing of the token is logged, and no Durable Object is called
 *    before this passes;
 * 3. the pending record, read from the coordinator the verified `repository_id` names, and then
 *    `checkClaims()` against it: a token for another run, repository, workflow or attempt, or one
 *    past the record's expiry, is refused;
 * 4. the upgrade, forwarded to that coordinator. Its one atomic `claim()` records the token's
 *    `jti`, claims the run id and checks the repository's connection budget, so the first valid
 *    connection wins: a reused `jti`, a run another connection claimed, or a spent budget answers
 *    403 and the socket never opens.
 *
 * The route sits outside Cloudflare Access, whose application names `/webhook`, `/run` and
 * `/triage` only: this check is the runner's sign-in.
 */
import { log } from "../log.ts";
import type { PendingAnswer } from "./coordinator.ts";
import type { PendingRun } from "./coordinator-state.ts";
import {
  checkClaims,
  statelessVerify,
  type Claims,
  type ExpectedClaims,
  type VerifyOptions,
} from "./oidc.ts";
import { RELAY_TOKEN_HEADER } from "./sandbox.ts";

/**
 * Where the relay dials back. `RELAY_PATH` in `coordinator.ts` is the same path: that module
 * imports `cloudflare:workers`, so it cannot be imported here, and the workers-test handshake
 * pins the two together.
 */
export const SANDBOX_PATH = "/sandbox";

/**
 * The headers the route names the verified run id and the token's `jti` with when it forwards the
 * upgrade. They are `RELAY_RUN_HEADER` and `RELAY_JTI_HEADER` in `coordinator.ts`, which the
 * workers-test handshake pins them to.
 */
export const SANDBOX_RUN_HEADER = "x-factory-run-id";
export const SANDBOX_JTI_HEADER = "x-factory-jti";

/**
 * The key the limit counts under when the request names no IP, as a test's does. Cloudflare sets
 * `cf-connecting-ip` on every request it forwards, so production never reads this.
 */
const UNKNOWN_IP_KEY = "unknown";

/** The one Workers rate-limit binding the route reads. */
export interface SandboxRateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

/**
 * What the route calls on the repository's coordinator (`RunnerCoordinator` in `coordinator.ts`):
 * the pending record, the App bot's id the claim check compares with, and the fetch entry the
 * verified upgrade is forwarded to.
 */
export interface SandboxCoordinator {
  pending(runId: string): Promise<PendingAnswer>;
  botActorId(repository: string): Promise<string>;
  fetch(request: Request): Promise<Response>;
}

/** What the route reads from the Worker's bindings. */
export interface SandboxEnv {
  FACTORY_URL?: string;
  SANDBOX_RATE_LIMIT?: SandboxRateLimiter;
  /**
   * The repository's coordinator, keyed by the repository's numeric id: `runnerCoordinator()` in
   * `agents.ts`, which the entrypoint passes in. The route calls it with the verified
   * `repository_id`, so a token can only reach its own repository's object.
   */
  coordinator(repositoryId: string): SandboxCoordinator;
}

/**
 * The clock, the fetch and the key cache `statelessVerify()` uses, for a test; the audience is
 * never one of them, since it comes from the `FACTORY_URL` binding.
 */
export type SandboxRouteOptions = Omit<VerifyOptions, "audience">;

/** The route's answer to one request: the upgrade, or why it closed. */
export async function sandboxRoute(
  request: Request,
  env: SandboxEnv,
  options: SandboxRouteOptions = {},
): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname !== SANDBOX_PATH) return new Response("Not found", { status: 404 });

  // The limit comes first, before anything reads the token: it is what bounds the work a flood of
  // junk tokens can make this Worker do.
  const throttled = await throttle(request, env);
  if (throttled !== null) return throttled;

  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
    return new Response("Expected a WebSocket upgrade", { status: 426 });
  }
  // The relay sends its token in a header, never in the URL: a query string is refused rather
  // than ignored, so a token in it can reach neither the checks below nor a log.
  if (url.search !== "") return refuse("the token belongs in a header, not the query string");

  const token = request.headers.get(RELAY_TOKEN_HEADER) ?? "";
  if (token === "") return refuse("no token");

  // The audience is a fixed binding, never the request's origin: a token minted for another URL
  // is refused, whatever host this request was sent to.
  const audience = env.FACTORY_URL ?? "";
  if (audience === "") return misconfigured("FACTORY_URL is not set");
  const verified = await statelessVerify(token, { ...options, audience });
  if (!verified.ok) return refuse(verified.reason);
  const claims = verified.claims;

  const coordinator = env.coordinator(claims.repository_id);

  const pending = await coordinator.pending(claims.run_id);
  if (!pending.ok) return refuse(pending.reason);

  const actorId = await coordinator.botActorId(pending.run.repository);
  const checked = checkClaims(claims, expectedClaims(pending.run, actorId));
  if (!checked.ok) return refuse(checked.reason);

  // The coordinator's fetch entry is where the atomic claim happens: it records the `jti`,
  // claims the run and holds the socket, or answers 403 and no socket opens.
  return await coordinator.fetch(forwarded(request, claims));
}

/**
 * The per-IP global limit. A request with no IP header counts under one shared key, so the limit
 * still applies to it. A binding that is absent is a misconfiguration, not a free pass.
 */
async function throttle(request: Request, env: SandboxEnv): Promise<Response | null> {
  const limiter = env.SANDBOX_RATE_LIMIT;
  if (limiter === undefined) return misconfigured("SANDBOX_RATE_LIMIT is not bound");
  const ip = request.headers.get("cf-connecting-ip") ?? "";
  const { success } = await limiter.limit({ key: ip === "" ? UNKNOWN_IP_KEY : ip });
  if (success) return null;
  log("sandbox-throttled", { reason: "the connecting IP's share of upgrades is spent" }, "warn");
  return new Response("Too many requests", { status: 429, headers: { "retry-after": "60" } });
}

/**
 * What the pending record and the App bot's id say the token must claim. Every value comes from
 * the record t05 wrote at dispatch, never from the token.
 */
function expectedClaims(run: PendingRun, actorId: string): ExpectedClaims {
  return {
    runId: run.run_id,
    repositoryId: run.repository_id,
    repositoryOwnerId: run.repository_owner_id,
    expiresAt: run.expires_at,
    headSha: run.workflow_sha,
    actorId,
    repository: run.repository,
  };
}

/**
 * The upgrade the coordinator receives: the run id and the `jti` in its own headers, and nothing
 * of the token itself, which no Durable Object ever sees.
 */
function forwarded(request: Request, claims: Claims): Request {
  return new Request(new URL(SANDBOX_PATH, request.url), {
    headers: {
      upgrade: "websocket",
      [SANDBOX_RUN_HEADER]: claims.run_id,
      [SANDBOX_JTI_HEADER]: claims.jti,
    },
  });
}

/** A failed check: the socket closes at once, and only the fixed reason is logged. */
function refuse(reason: string): Response {
  log("sandbox-refused", { reason }, "warn");
  return new Response("Unauthorized", { status: 401 });
}

/** A binding the route cannot work without: nothing is served, and the reason is logged. */
function misconfigured(reason: string): Response {
  log("sandbox-misconfigured", { reason }, "error");
  return new Response("Sandbox route not configured", { status: 500 });
}
