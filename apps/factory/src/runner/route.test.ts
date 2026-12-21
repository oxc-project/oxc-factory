/**
 * The `/sandbox` route (`src/runner/route.ts`) in Node, with a fake env and fake coordinator: the
 * fixed order of its checks, every check that refuses, and what a valid token does. The route's
 * live half — a real coordinator, a real socket and the real exec protocol — is the workers-test
 * handshake (`src/workers-test/runner/handshake.test.ts`).
 *
 * Every token here is signed with a key this file generates, and the keys GitHub publishes and
 * the clock are fakes, so the test never reaches GitHub. The fake coordinator counts what the
 * route calls on it, which is how "no Durable Object before the stateless pass" is shown.
 */
import { describe, expect, it, vi } from "vite-plus/test";
import type { PendingAnswer } from "./coordinator.ts";
import type { PendingRun } from "./coordinator-state.ts";
import {
  GITHUB_OIDC_ISSUER,
  GITHUB_OIDC_JWKS,
  MAX_TOKEN_BYTES,
  SANDBOX_ENVIRONMENT,
  SANDBOX_REF,
  SANDBOX_WORKFLOW,
  jwksCache,
  type FetchLike,
  type JwksCache,
} from "./oidc.ts";
import {
  SANDBOX_JTI_HEADER,
  SANDBOX_PATH,
  SANDBOX_RUN_HEADER,
  sandboxRoute,
  type SandboxEnv,
  type SandboxRouteOptions,
} from "./route.ts";
import { RELAY_TOKEN_HEADER } from "./sandbox.ts";

const ALGORITHM: SubtleCryptoGenerateKeyAlgorithm = {
  name: "RSASSA-PKCS1-v1_5",
  modulusLength: 2048,
  publicExponent: new Uint8Array([1, 0, 1]),
  hash: "SHA-256",
};

/** GitHub's key, and another one that GitHub never publishes. */
const KEY = (await crypto.subtle.generateKey(ALGORITHM, true, ["sign", "verify"])) as CryptoKeyPair;
const OTHER_KEY = (await crypto.subtle.generateKey(ALGORITHM, true, [
  "sign",
  "verify",
])) as CryptoKeyPair;
const KEY_JWK = (await crypto.subtle.exportKey("jwk", KEY.publicKey)) as JsonWebKey;

const KID = "github-key-1";
/** The `FACTORY_URL` binding: the audience the route checks, whatever host the request names. */
const FACTORY_URL = "https://factory.test";
/** Another host, as a token minted for it would name it. */
const OTHER_ORIGIN = "https://other.example";
const REPOSITORY = "oxc-project/oxc-factory";
const REPOSITORY_ID = "111";
const OWNER_ID = "222";
const RUN_ID = "999";
const JTI = "jti-1";
/** The App bot's numeric id, which the fake coordinator answers with. */
const ACTOR_ID = "444";
const HEAD = "a".repeat(40);
/** The clock every test starts at: 2027-01-15T08:00:00Z. */
const NOW = 1_800_000_000_000;
const ISSUED = Math.floor(NOW / 1000);
/** The connecting IP Cloudflare forwards the relay's request from. */
const IP = "192.0.2.10";

/** The claims a sandbox run's token carries, as GitHub writes them. */
function sampleClaims(): Record<string, unknown> {
  return {
    iss: GITHUB_OIDC_ISSUER,
    aud: FACTORY_URL,
    sub: `repo:${REPOSITORY}:environment:${SANDBOX_ENVIRONMENT}`,
    exp: ISSUED + 300,
    iat: ISSUED,
    nbf: ISSUED - 30,
    jti: JTI,
    repository: REPOSITORY,
    repository_id: REPOSITORY_ID,
    repository_owner: "oxc-project",
    repository_owner_id: OWNER_ID,
    event_name: "workflow_dispatch",
    ref: SANDBOX_REF,
    ref_type: "branch",
    ref_protected: "true",
    environment: SANDBOX_ENVIRONMENT,
    workflow_ref: `${REPOSITORY}/${SANDBOX_WORKFLOW}@${SANDBOX_REF}`,
    workflow_sha: HEAD,
    job_workflow_ref: `${REPOSITORY}/${SANDBOX_WORKFLOW}@${SANDBOX_REF}`,
    job_workflow_sha: HEAD,
    run_id: RUN_ID,
    run_attempt: "1",
    actor: "oxc-factory[bot]",
    actor_id: ACTOR_ID,
    runner_environment: "github-hosted",
    sha: "b".repeat(40),
  };
}

/** A pending record, as t05 records one at dispatch, matching `sampleClaims()`. */
function pendingRun(overrides: Partial<PendingRun> = {}): PendingRun {
  return {
    run_id: RUN_ID,
    repository_id: REPOSITORY_ID,
    repository: REPOSITORY,
    repository_owner_id: OWNER_ID,
    agent: { binding: "PLAN_AGENT", name: `${REPOSITORY}#236/t06` },
    workflow_sha: HEAD,
    attempt: 2,
    expires_at: NOW + 10 * 60_000,
    claimed_at: null,
    ...overrides,
  };
}

function json(value: unknown): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(JSON.stringify(value));
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** A token GitHub would sign, with `claims` and the key this test chose. */
async function signToken(
  claims: Record<string, unknown>,
  options: { key?: CryptoKey; kid?: string; alg?: string } = {},
): Promise<string> {
  const header = { alg: options.alg ?? "RS256", kid: options.kid ?? KID, typ: "JWT" };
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

/** What a test may bend about the fakes: the limit, the pending record, the coordinator's fetch. */
interface FakeOptions {
  /** What the limit answers: `true` allows the request. */
  limit?: boolean;
  /** What the coordinator's `pending()` answers. */
  pending?: PendingAnswer;
  /** What the coordinator's `botActorId()` answers. */
  actorId?: string;
  /** What the coordinator's fetch entry answers to the forwarded upgrade. */
  fetch?: (request: Request) => Response;
}

/** One test's fake env: every call the route makes on it, counted and kept. */
interface Fake {
  env: SandboxEnv;
  options: SandboxRouteOptions;
  /** Every call the route made, in order: `limit`, `pending`, `botActorId`, `fetch`. */
  calls: string[];
  /** The keys the limit counted under, in order. */
  limited: string[];
  /** The run ids the coordinator was asked for, and the repositories its bot's id was. */
  asked: string[];
  bots: string[];
  /** The upgrades the coordinator's fetch entry received. */
  forwarded: Request[];
  /** How many times the route fetched GitHub's keys. */
  fetches: number;
  /** Sends a request through the route. */
  send(
    token: string | null,
    overrides?: { path?: string; query?: string; headers?: Record<string, string> },
  ): Promise<Response>;
}

function fake(options: FakeOptions = {}): Fake {
  const calls: string[] = [];
  const limited: string[] = [];
  const asked: string[] = [];
  const bots: string[] = [];
  const forwarded: Request[] = [];
  const cache: JwksCache = jwksCache();
  const state = { fetches: 0 };
  const fetchImpl: FetchLike = async (url) => {
    state.fetches += 1;
    if (url !== GITHUB_OIDC_JWKS) return new Response("not found", { status: 404 });
    const published = [{ kid: KID, kty: "RSA", n: KEY_JWK.n, e: KEY_JWK.e, alg: "RS256" }];
    return new Response(JSON.stringify({ keys: published }), { status: 200 });
  };
  const env: SandboxEnv = {
    FACTORY_URL,
    SANDBOX_RATE_LIMIT: {
      async limit({ key }) {
        calls.push("limit");
        limited.push(key);
        return { success: options.limit ?? true };
      },
    },
    coordinator(repositoryId) {
      expect(repositoryId).toBe(REPOSITORY_ID);
      return {
        async pending(runId) {
          calls.push("pending");
          asked.push(runId);
          return options.pending ?? { ok: true, run: pendingRun() };
        },
        async botActorId(repository) {
          calls.push("botActorId");
          bots.push(repository);
          return options.actorId ?? ACTOR_ID;
        },
        async fetch(request) {
          calls.push("fetch");
          forwarded.push(request);
          return (
            options.fetch?.(request) ??
            new Response("upgraded", { status: 200, headers: { "x-test": "forwarded" } })
          );
        },
      };
    },
  };
  const fakeObject = {
    env,
    options: { clock: () => NOW, fetch: fetchImpl, keys: cache },
    calls,
    limited,
    asked,
    bots,
    forwarded,
    get fetches() {
      return state.fetches;
    },
    async send(
      given: string | null,
      overrides: {
        path?: string;
        query?: string;
        headers?: Record<string, string>;
      } = {},
    ) {
      const headers: Record<string, string> = {
        upgrade: "websocket",
        "cf-connecting-ip": IP,
        ...overrides.headers,
      };
      if (given !== null) headers[RELAY_TOKEN_HEADER] = given;
      return await sandboxRoute(
        new Request(`${FACTORY_URL}${overrides.path ?? SANDBOX_PATH}${overrides.query ?? ""}`, {
          headers,
        }),
        env,
        fakeObject.options,
      );
    },
  };
  return fakeObject;
}

describe("the sandbox route", () => {
  it("answers 404 for a path that is not the relay's", async () => {
    const route = fake();
    const response = await route.send(await token(), { path: "/other" });
    expect(response.status).toBe(404);
    expect(route.calls).toEqual([]);
  });

  it("refuses a request that is not a WebSocket upgrade, before it reads the token", async () => {
    const route = fake();
    const response = await route.send(await token(), { headers: { upgrade: "h2c" } });
    expect(response.status).toBe(426);
    expect(route.calls).toEqual(["limit"]);
  });

  describe("the global limit", () => {
    it("refuses first, so a junk token never reaches the checks or a Durable Object", async () => {
      const route = fake({ limit: false });
      const response = await route.send("not-a-token");
      expect(response.status).toBe(429);
      expect(response.headers.get("retry-after")).toBe("60");
      // The limit is the only call: no key fetch, no coordinator, no forwarded upgrade.
      expect(route.calls).toEqual(["limit"]);
      expect(route.fetches).toBe(0);
      expect(route.forwarded).toEqual([]);
    });

    it("counts by the connecting IP, and never by the token", async () => {
      const route = fake();
      await route.send(await token(), { headers: { "cf-connecting-ip": "192.0.2.1" } });
      await route.send(await token({ jti: "jti-2" }), {
        headers: { "cf-connecting-ip": "192.0.2.2" },
      });
      // Two tokens from two addresses: two keys, one per address.
      expect(route.limited).toEqual(["192.0.2.1", "192.0.2.2"]);
      // One address with two tokens: one key.
      await route.send(await token({ jti: "jti-3" }), {
        headers: { "cf-connecting-ip": "192.0.2.1" },
      });
      expect(route.limited.slice(2)).toEqual(["192.0.2.1"]);
    });

    it("counts a request with no address under one shared key, so the limit still applies", async () => {
      const route = fake();
      await route.send(await token(), { headers: { "cf-connecting-ip": "" } });
      expect(route.limited).toEqual(["unknown"]);
    });
  });

  describe("the token", () => {
    it("refuses a token over the size cap before it fetches GitHub's keys", async () => {
      const route = fake();
      const oversized = "a".repeat(MAX_TOKEN_BYTES + 1);
      const response = await route.send(oversized);
      expect(response.status).toBe(401);
      expect(route.fetches).toBe(0);
      expect(route.calls).toEqual(["limit"]);
    });

    it("refuses a token that is not RS256, has no kid, or is signed with another key", async () => {
      const route = fake();
      const claims = sampleClaims();
      expect((await route.send(await signToken(claims, { alg: "HS256" }))).status).toBe(401);
      expect((await route.send(await signToken(claims, { kid: "" }))).status).toBe(401);
      expect(
        (await route.send(await signToken(claims, { key: OTHER_KEY.privateKey }))).status,
      ).toBe(401);
      expect(route.calls).toEqual(["limit", "limit", "limit"]);
    });

    it("refuses a token for another audience, and never takes the audience from the origin", async () => {
      const route = fake();
      // Minted for another host: refused, even though the request comes from that host.
      const elsewhere = await token({ aud: OTHER_ORIGIN });
      expect((await route.send(elsewhere, { path: SANDBOX_PATH })).status).toBe(401);
      expect(route.calls).toEqual(["limit"]);

      // Minted for the binding's audience: accepted, whatever host the request names.
      const right = await token({ jti: "jti-2" });
      const response = await sandboxRoute(
        new Request(`${OTHER_ORIGIN}${SANDBOX_PATH}`, {
          headers: { upgrade: "websocket", [RELAY_TOKEN_HEADER]: right },
        }),
        route.env,
        route.options,
      );
      expect(response.status).toBe(200);
      expect(route.calls).toEqual(["limit", "limit", "pending", "botActorId", "fetch"]);
    });

    it("refuses an expired token, and one that is not valid yet", async () => {
      const route = fake();
      expect((await route.send(await token({ exp: ISSUED - 1 }))).status).toBe(401);
      expect((await route.send(await token({ nbf: ISSUED + 60 }))).status).toBe(401);
      expect(route.calls).toEqual(["limit", "limit"]);
    });

    it("refuses a request with no token", async () => {
      const route = fake();
      const response = await route.send(null);
      expect(response.status).toBe(401);
      expect(route.calls).toEqual(["limit"]);
    });

    it("refuses a token in the query string, even beside a valid one in the header", async () => {
      const route = fake();
      const valid = await token();
      expect((await route.send(valid, { query: `?${RELAY_TOKEN_HEADER}=${valid}` })).status).toBe(
        401,
      );
      expect((await route.send(valid, { query: `?token=${valid}` })).status).toBe(401);
      expect(route.calls).toEqual(["limit", "limit"]);
      expect(route.forwarded).toEqual([]);
    });

    it("refuses when the FACTORY_URL binding is not set", async () => {
      const route = fake();
      const response = await sandboxRoute(
        new Request(`${FACTORY_URL}${SANDBOX_PATH}`, {
          headers: { upgrade: "websocket", [RELAY_TOKEN_HEADER]: await token() },
        }),
        { ...route.env, FACTORY_URL: "" },
        route.options,
      );
      expect(response.status).toBe(500);
      expect(route.calls).toEqual(["limit"]);
    });
  });

  describe("the pending record and the claim check", () => {
    it("reads the record from the coordinator the verified repository_id names", async () => {
      const route = fake();
      expect((await route.send(await token())).status).toBe(200);
      // `getByName` asserts the name inside the fake: the token's repository id, not the host's.
      expect(route.asked).toEqual([RUN_ID]);
      expect(route.bots).toEqual([REPOSITORY]);
    });

    it("refuses a run id that is not pending, before it asks for the bot's id", async () => {
      const route = fake({ pending: { ok: false, reason: "no pending run with that id" } });
      const response = await route.send(await token());
      expect(response.status).toBe(401);
      expect(route.calls).toEqual(["limit", "pending"]);
      expect(route.forwarded).toEqual([]);
    });

    it("refuses a token for another run than the record names", async () => {
      const route = fake({ pending: { ok: true, run: pendingRun({ run_id: "1000" }) } });
      expect((await route.send(await token())).status).toBe(401);
      expect(route.forwarded).toEqual([]);
    });

    it("refuses a token for another repository than the record names", async () => {
      const route = fake({ pending: { ok: true, run: pendingRun({ repository_id: "1234" }) } });
      expect((await route.send(await token())).status).toBe(401);
      expect(route.forwarded).toEqual([]);
    });

    it("refuses a token whose actor is not the App bot", async () => {
      const route = fake({ actorId: "9999" });
      expect((await route.send(await token())).status).toBe(401);
      expect(route.forwarded).toEqual([]);
    });

    it("refuses a token past the pending record's expiry", async () => {
      const route = fake({ pending: { ok: true, run: pendingRun({ expires_at: NOW - 1 }) } });
      expect((await route.send(await token())).status).toBe(401);
      expect(route.forwarded).toEqual([]);
    });

    it("refuses a token for another workflow sha than the record's", async () => {
      const route = fake({
        pending: { ok: true, run: pendingRun({ workflow_sha: "c".repeat(40) }) },
      });
      expect((await route.send(await token())).status).toBe(401);
      expect(route.forwarded).toEqual([]);
    });
  });

  describe("the coordinator's claim", () => {
    it("forwards the upgrade once, with the run id and the jti and nothing of the token", async () => {
      const route = fake();
      const valid = await token();
      const response = await route.send(valid);
      expect(response.status).toBe(200);
      expect(response.headers.get("x-test")).toBe("forwarded");
      expect(route.calls).toEqual(["limit", "pending", "botActorId", "fetch"]);
      expect(route.forwarded).toHaveLength(1);

      const forwarded = route.forwarded[0]!;
      const url = new URL(forwarded.url);
      expect(url.pathname).toBe(SANDBOX_PATH);
      expect(url.search).toBe("");
      expect(forwarded.headers.get("upgrade")).toBe("websocket");
      expect(forwarded.headers.get(SANDBOX_RUN_HEADER)).toBe(RUN_ID);
      expect(forwarded.headers.get(SANDBOX_JTI_HEADER)).toBe(JTI);
      // The token stays on this side: no Durable Object ever sees it.
      expect(forwarded.headers.get(RELAY_TOKEN_HEADER)).toBeNull();
    });

    it("passes the coordinator's refusal back, so a reused jti or a spent budget opens nothing", async () => {
      const route = fake({
        fetch: () => new Response("the token was already used", { status: 403 }),
      });
      const response = await route.send(await token());
      expect(response.status).toBe(403);
      expect(await response.text()).toBe("the token was already used");
      expect(route.forwarded).toHaveLength(1);
    });
  });

  it("logs nothing of the token", async () => {
    const logged: unknown[][] = [];
    const spies = (["log", "warn", "error"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        logged.push(args);
      }),
    );
    try {
      const route = fake();
      const valid = await token();
      await route.send(valid);
      // A refusal, a throttle and a claim check that fails all log their fixed reason only.
      await route.send(await signToken(sampleClaims(), { key: OTHER_KEY.privateKey }));
      await fake({ limit: false }).send(valid);
      await fake({ actorId: "9999" }).send(valid);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    const text = JSON.stringify(logged);
    const valid = await token();
    for (const part of valid.split(".")) expect(text).not.toContain(part);
    expect(text).not.toContain(RELAY_TOKEN_HEADER);
  });
});
