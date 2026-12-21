/**
 * The sandbox handshake in workerd: `GET /sandbox` through the real Worker entry (`src/index.ts`
 * → `src/runner/route.ts`), a token GitHub would sign, the real `RunnerCoordinator` and the real
 * exec protocol on a local socket, with GitHub answered by the fake's network.
 *
 * The route's checks are unit-tested in Node (`src/runner/route.test.ts`); what these tests add is
 * the live half: the token verifies against a key this file publishes to the fake network, the
 * coordinator claims the run and holds the socket, a command round-trips over it, and a frame the
 * protocol does not allow closes it.
 */
import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { http, HttpResponse } from "msw";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { runnerCoordinator } from "../../agents.ts";
import type { PlanAgent } from "../../plan/agent.ts";
import {
  RELAY_JTI_HEADER,
  RELAY_PATH,
  RELAY_RUN_HEADER,
  type RunnerCoordinator,
} from "../../runner/coordinator.ts";
import type { CoordinatorState, PendingRunInput } from "../../runner/coordinator-state.ts";
import {
  GITHUB_OIDC_ISSUER,
  GITHUB_OIDC_JWKS,
  SANDBOX_ENVIRONMENT,
  SANDBOX_REF,
  SANDBOX_WORKFLOW,
} from "../../runner/oidc.ts";
import { SANDBOX_JTI_HEADER, SANDBOX_PATH, SANDBOX_RUN_HEADER } from "../../runner/route.ts";
import { RELAY_TOKEN_HEADER } from "../../runner/sandbox.ts";
import { network } from "../fakes/network.ts";
import { reset, setupFakes, teardownFakes } from "../fakes/runs.ts";
import { REPO, seedRepository } from "../queues/support.ts";

const API = "https://api.github.com";
/** The repository the coordinator serves: its numeric id, which is the object's name. */
const REPOSITORY_ID = "1234";
const OWNER_ID = "99";
const RUN_ID = "101";
const WORKFLOW_SHA = "a".repeat(40);
/** The App bot's numeric id the fake GitHub answers with. */
const ACTOR_ID = 4242;
/** The agent the run belongs to: the test Worker's `PlanAgent`, whose container is the fake. */
const AGENT_NAME = `${REPO}#236/t06`;
const AGENT: PendingRunInput["agent"] = { binding: "PLAN_AGENT", name: AGENT_NAME };

/** `src/runner/coordinator.ts`'s one storage key, which no answer alone shows. */
const STATE_KEY = "coordinator";
/** `src/sandbox-agent.ts`'s storage keys for the runner, and the generation it keeps. */
const BACKEND_KEY = "sandboxBackend";
const REPO_KEY = "sandboxRepo";
const RUNNER_KEY = "runnerRun";
const GENERATION_KEY = "sandboxGeneration";

const ALGORITHM: SubtleCryptoGenerateKeyAlgorithm = {
  name: "RSASSA-PKCS1-v1_5",
  modulusLength: 2048,
  publicExponent: new Uint8Array([1, 0, 1]),
  hash: "SHA-256",
};

/** GitHub's key, as the fake network publishes it, and another one GitHub never publishes. */
const KEY = (await crypto.subtle.generateKey(ALGORITHM, true, ["sign", "verify"])) as CryptoKeyPair;
const OTHER_KEY = (await crypto.subtle.generateKey(ALGORITHM, true, [
  "sign",
  "verify",
])) as CryptoKeyPair;
const KEY_JWK = (await crypto.subtle.exportKey("jwk", KEY.publicKey)) as JsonWebKey;
const KID = "github-key-1";

/** What the runner keeps in the agent's storage. */
interface StoredRunnerRun {
  runId: string | null;
  connected: boolean;
  attempt: number | null;
}

/** The plan agent's Durable Object: a real one, whose `env` is the Worker's. */
function planAgent(): DurableObjectStub<PlanAgent> {
  const namespace = env.PLAN_AGENT as DurableObjectNamespace<PlanAgent>;
  return namespace.getByName(AGENT_NAME);
}

/** The repository's coordinator, as the route reaches it. */
function coordinator(): DurableObjectStub<RunnerCoordinator> {
  return runnerCoordinator(env, REPOSITORY_ID);
}

/** A pending record, as the dispatcher records one for `runId`. */
function pendingRun(runId: string, overrides: Partial<PendingRunInput> = {}): PendingRunInput {
  return {
    run_id: runId,
    repository_id: REPOSITORY_ID,
    repository: REPO,
    repository_owner_id: OWNER_ID,
    agent: AGENT,
    workflow_sha: WORKFLOW_SHA,
    attempt: 2,
    expires_at: Date.now() + 10 * 60_000,
    ...overrides,
  };
}

/** Takes a slot and records `runId` on it, as a dispatch does. */
async function dispatch(runId: string, overrides: Partial<PendingRunInput> = {}): Promise<void> {
  const object = coordinator();
  const reserved = await object.reserve(4);
  if (!reserved.ok) throw new Error(`The test could not take a slot: ${reserved.reason}`);
  const recorded = await object.record(reserved.slot, pendingRun(runId, overrides));
  if (!recorded.ok) throw new Error(`The test could not record the run: ${recorded.reason}`);
}

/** Writes the runner's state into the agent's storage, as a dispatch left it. */
async function seedRunner(run: StoredRunnerRun, generation = run.attempt ?? 1): Promise<void> {
  await runInDurableObject(planAgent(), async (_instance, state) => {
    await state.storage.put(BACKEND_KEY, "runner");
    await state.storage.put(REPO_KEY, REPO);
    await state.storage.put(GENERATION_KEY, generation);
    await state.storage.put(RUNNER_KEY, run);
  });
}

/** What the agent's storage holds about the runner. */
async function storedRunner(): Promise<StoredRunnerRun | undefined> {
  return await runInDurableObject(planAgent(), async (_instance, state) => {
    return await state.storage.get<StoredRunnerRun>(RUNNER_KEY);
  });
}

/** The coordinator's own state, as it stores it. */
async function coordinatorState(): Promise<CoordinatorState> {
  return await runInDurableObject(coordinator(), async (_instance, state) => {
    return (
      (await state.storage.get<CoordinatorState>(STATE_KEY)) ?? {
        slots: [],
        pending: [],
        used: [],
        connections: [],
        actor_id: null,
      }
    );
  });
}

function json(value: unknown): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(JSON.stringify(value));
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** The claims the relay's token carries, as GitHub writes them for this run. */
function sampleClaims(): Record<string, unknown> {
  const issued = Math.floor(Date.now() / 1000);
  return {
    iss: GITHUB_OIDC_ISSUER,
    aud: env.FACTORY_URL,
    sub: `repo:${REPO}:environment:${SANDBOX_ENVIRONMENT}`,
    exp: issued + 300,
    iat: issued,
    nbf: issued - 30,
    jti: "jti-handshake-1",
    repository: REPO,
    repository_id: REPOSITORY_ID,
    repository_owner: "oxc-project",
    repository_owner_id: OWNER_ID,
    event_name: "workflow_dispatch",
    ref: SANDBOX_REF,
    ref_type: "branch",
    ref_protected: "true",
    environment: SANDBOX_ENVIRONMENT,
    workflow_ref: `${REPO}/${SANDBOX_WORKFLOW}@${SANDBOX_REF}`,
    workflow_sha: WORKFLOW_SHA,
    job_workflow_ref: `${REPO}/${SANDBOX_WORKFLOW}@${SANDBOX_REF}`,
    job_workflow_sha: WORKFLOW_SHA,
    run_id: RUN_ID,
    run_attempt: "1",
    actor: "oxc-factory[bot]",
    actor_id: String(ACTOR_ID),
    runner_environment: "github-hosted",
    sha: "b".repeat(40),
  };
}

/** A token GitHub would sign, with `claims` and the key this test chose. */
async function signToken(
  claims: Record<string, unknown>,
  options: { key?: CryptoKey } = {},
): Promise<string> {
  const header = { alg: "RS256", kid: KID, typ: "JWT" };
  const signingInput = `${base64Url(json(header))}.${base64Url(json(claims))}`;
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    options.key ?? KEY.privateKey,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${base64Url(new Uint8Array(signature))}`;
}

/** A token for the sample claims, with `overrides` bent. */
async function token(overrides: Record<string, unknown> = {}): Promise<string> {
  return await signToken({ ...sampleClaims(), ...overrides });
}

/** The relay's upgrade, as it reaches the Worker: the token in its own header. */
async function upgrade(
  given: string,
  url = `${env.FACTORY_URL}${SANDBOX_PATH}`,
): Promise<Response> {
  return await exports.default.fetch(url, {
    headers: { upgrade: "websocket", [RELAY_TOKEN_HEADER]: given },
  });
}

/** The next frame the relay receives on its socket. */
function nextFrame(socket: WebSocket): Promise<string> {
  return new Promise((resolve) => {
    socket.addEventListener("message", (event) => resolve(String(event.data)), { once: true });
  });
}

/** The code a socket closes with. */
function closedWith(socket: WebSocket): Promise<number> {
  return new Promise((resolve) => {
    socket.addEventListener("close", (event) => resolve(event.code));
  });
}

/** Waits for `check` to hold, for at most `timeoutMs`. */
async function waitFor(check: () => Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("The condition did not hold in time.");
}

describe("the sandbox handshake in workerd", () => {
  beforeAll(async () => {
    await setupFakes();
    // The three GitHub reads this handshake makes, answered before the fake's own handlers: the
    // keys the token is checked with, the installation its repository is, and the App bot's id.
    network.use(
      http.get(GITHUB_OIDC_JWKS, () =>
        HttpResponse.json({
          keys: [{ kid: KID, kty: "RSA", n: KEY_JWK.n, e: KEY_JWK.e, alg: "RS256" }],
        }),
      ),
      http.get(`${API}/repos/:owner/:repo`, () =>
        HttpResponse.json({ id: Number(REPOSITORY_ID), owner: { id: Number(OWNER_ID) } }),
      ),
      http.get(`${API}/users/:username`, () => HttpResponse.json({ id: ACTOR_ID })),
    );
  });
  afterAll(teardownFakes);
  beforeEach(async () => {
    reset();
    await seedRepository();
    // One object per repository and per agent serves every test: each starts empty.
    await runInDurableObject(coordinator(), async (_instance, state) => {
      await state.storage.deleteAll();
    });
    await runInDurableObject(planAgent(), async (_instance, state) => {
      await state.storage.deleteAll();
    });
  });

  it("pins the route's path and headers to the coordinator's", () => {
    expect(SANDBOX_PATH).toBe(RELAY_PATH);
    expect(SANDBOX_RUN_HEADER).toBe(RELAY_RUN_HEADER);
    expect(SANDBOX_JTI_HEADER).toBe(RELAY_JTI_HEADER);
  });

  it("connects a valid token and round-trips an exec over the socket", async () => {
    await seedRunner({ runId: RUN_ID, connected: false, attempt: 2 });
    await dispatch(RUN_ID);

    const response = await upgrade(await token());
    expect(response.status).toBe(101);
    const socket = response.webSocket;
    expect(socket).not.toBeNull();
    if (!socket) return;
    socket.accept();

    // The coordinator claimed the run, told the agent its relay connected, and the agent stored it.
    await waitFor(async () => (await storedRunner())?.connected === true);
    const state = await coordinatorState();
    expect(state.pending).toMatchObject([{ run_id: RUN_ID, claimed_at: expect.any(Number) }]);
    expect(state.used).toMatchObject([{ jti: "jti-handshake-1" }]);
    expect(state.connections).toEqual([RUN_ID]);

    // A command goes over the socket the coordinator holds: the agent asks it, over RPC, and the
    // frame on the socket carries the request id and the mask strings.
    const frame = nextFrame(socket);
    const answer = coordinator().exec(RUN_ID, {
      argv: ["echo", "hi"],
      cwd: "/workspace",
      env: { CI: "1" },
      stdin: "",
      timeout_ms: 1_000,
      mask: ["ghs_token"],
    });
    const request = JSON.parse(await frame) as { type: string; request_id: string };
    expect(request.type).toBe("exec");
    socket.send(
      JSON.stringify({
        type: "exec_result",
        request_id: request.request_id,
        exit_code: 0,
        stdout: "hi\n",
        stderr: "",
      }),
    );
    expect(await answer).toMatchObject({ ok: true, response: { stdout: "hi\n", exit_code: 0 } });

    socket.close(1000, "done");
    await waitFor(async () => (await storedRunner())?.connected === false);
  });

  it("closes the socket on a frame that is not JSON", async () => {
    await seedRunner({ runId: RUN_ID, connected: false, attempt: 2 });
    await dispatch(RUN_ID);
    const response = await upgrade(await token());
    expect(response.status).toBe(101);
    const socket = response.webSocket;
    if (!socket) throw new Error("the route opened no socket");
    socket.accept();
    await waitFor(async () => (await storedRunner())?.connected === true);

    const closed = closedWith(socket);
    socket.send("not a frame");
    // 1002: the protocol was violated, so the coordinator stops trusting the socket.
    expect(await closed).toBe(1002);
    await waitFor(async () => (await storedRunner())?.connected === false);
  });

  it("closes the socket on a frame that answers no request", async () => {
    await seedRunner({ runId: RUN_ID, connected: false, attempt: 2 });
    await dispatch(RUN_ID);
    const response = await upgrade(await token());
    expect(response.status).toBe(101);
    const socket = response.webSocket;
    if (!socket) throw new Error("the route opened no socket");
    socket.accept();
    await waitFor(async () => (await storedRunner())?.connected === true);

    const closed = closedWith(socket);
    socket.send(
      JSON.stringify({
        type: "exec_result",
        request_id: "req-99",
        exit_code: 0,
        stdout: "",
        stderr: "",
      }),
    );
    expect(await closed).toBe(1002);
  });

  it("refuses a reused jti on a later run, so the second connection claims nothing", async () => {
    await seedRunner({ runId: RUN_ID, connected: false, attempt: 2 });
    await dispatch(RUN_ID);
    const first = await upgrade(await token());
    expect(first.status).toBe(101);
    first.webSocket?.accept();
    await waitFor(async () => (await storedRunner())?.connected === true);
    first.webSocket?.close(1000, "done");

    // A later run, and the same token's jti: the coordinator spent it on the first connection.
    const second = "102";
    await dispatch(second);
    const refused = await upgrade(await token({ run_id: second }));
    expect(refused.status).toBe(403);
    expect(await refused.text()).toBe("the token was already used");
    const state = await coordinatorState();
    expect(state.pending.map((run) => run.run_id)).toEqual([RUN_ID, second]);
    expect(state.pending[1]).toMatchObject({ claimed_at: null });
  });

  it("refuses a token for another audience, and claims nothing", async () => {
    await seedRunner({ runId: RUN_ID, connected: false, attempt: 2 });
    await dispatch(RUN_ID);

    const response = await upgrade(await token({ aud: "https://elsewhere.example" }));
    expect(response.status).toBe(401);
    expect(response.webSocket).toBeNull();
    const state = await coordinatorState();
    expect(state.pending).toMatchObject([{ run_id: RUN_ID, claimed_at: null }]);
    expect(state.used).toEqual([]);
  });

  it("refuses a token signed with another key, and claims nothing", async () => {
    await seedRunner({ runId: RUN_ID, connected: false, attempt: 2 });
    await dispatch(RUN_ID);

    const response = await upgrade(await signToken(sampleClaims(), { key: OTHER_KEY.privateKey }));
    expect(response.status).toBe(401);
    expect((await coordinatorState()).connections).toEqual([]);
  });
});
