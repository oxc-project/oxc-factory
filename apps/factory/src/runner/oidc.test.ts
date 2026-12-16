/**
 * The two halves of the sandbox token's check, as t06 calls them: the stateless pass, which needs
 * nothing but GitHub's published keys, and the claim check against the values the caller holds.
 * Every token here is signed with a key this file generates, and the keys GitHub publishes and the
 * clock are fakes, so the test never reaches GitHub.
 */
import { describe, expect, it } from "vite-plus/test";
import {
  GITHUB_OIDC_ISSUER,
  GITHUB_OIDC_JWKS,
  JWKS_REFETCH_MS,
  MAX_TOKEN_BYTES,
  SANDBOX_ENVIRONMENT,
  SANDBOX_REF,
  SANDBOX_WORKFLOW,
  checkClaims,
  jwksCache,
  statelessVerify,
  type Claims,
  type ExpectedClaims,
  type FetchLike,
  type JwksCache,
  type VerifyOptions,
  type VerifyResult,
} from "./oidc.ts";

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
const KEY_JWK = await publicJwk(KEY.publicKey);

const KID = "github-key-1";
const AUDIENCE = "https://factory.example.workers.dev/sandbox";
const REPOSITORY = "oxc-project/oxc-factory";
const HEAD = "a".repeat(40);
/** The clock every test starts at: 2027-01-15T08:00:00Z. */
const NOW = 1_800_000_000_000;
const ISSUED = Math.floor(NOW / 1000);

/** The claims a sandbox run's token carries, as GitHub writes them. */
function sampleClaims(): Record<string, unknown> {
  return {
    iss: GITHUB_OIDC_ISSUER,
    aud: AUDIENCE,
    sub: `repo:${REPOSITORY}:environment:${SANDBOX_ENVIRONMENT}`,
    exp: ISSUED + 300,
    iat: ISSUED,
    nbf: ISSUED - 30,
    jti: "jti-1",
    repository: REPOSITORY,
    repository_id: "111",
    repository_owner: "oxc-project",
    repository_owner_id: "222",
    event_name: "workflow_dispatch",
    ref: SANDBOX_REF,
    ref_type: "branch",
    ref_protected: "true",
    environment: SANDBOX_ENVIRONMENT,
    workflow_ref: `${REPOSITORY}/${SANDBOX_WORKFLOW}@${SANDBOX_REF}`,
    workflow_sha: HEAD,
    job_workflow_ref: `${REPOSITORY}/${SANDBOX_WORKFLOW}@${SANDBOX_REF}`,
    job_workflow_sha: HEAD,
    run_id: "999",
    run_attempt: "1",
    actor: "oxc-factory[bot]",
    actor_id: "444",
    runner_environment: "github-hosted",
    sha: "b".repeat(40),
  };
}

/** What t05's pending record, t03's head SHA and the App bot's id give the claim check. */
const EXPECTED: ExpectedClaims = {
  runId: "999",
  repositoryId: "111",
  repositoryOwnerId: "222",
  expiresAt: new Date(NOW + 10 * 60_000).toISOString(),
  headSha: HEAD,
  actorId: "444",
  repository: REPOSITORY,
};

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

/** A public key as GitHub publishes it: the parts WebCrypto imports, under a kid. */
async function publicJwk(key: CryptoKey): Promise<JsonWebKey> {
  return (await crypto.subtle.exportKey("jwk", key)) as JsonWebKey;
}

function publishedKey(kid: string, jwk: JsonWebKey): Record<string, unknown> {
  return { kid, kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", use: "sig" };
}

interface Runner {
  /** The stateless pass, over this runner's key cache and clock. */
  verify(token: string, options?: Partial<VerifyOptions>): Promise<VerifyResult>;
  /** A signed sample token's claims, once the stateless pass accepted it. */
  accept(overrides?: Record<string, unknown>): Promise<Claims>;
  /** How many times the keys were fetched. */
  readonly fetches: number;
  /** Moves the clock. */
  at(ms: number): void;
  /** Changes the keys GitHub publishes. */
  publish(keys: Record<string, unknown>[]): void;
}

/** One test's view of GitHub: its own key cache, clock and fetch, all counted. */
function runner(): Runner {
  const cache: JwksCache = jwksCache();
  let published = [publishedKey(KID, KEY_JWK)];
  let now = NOW;
  let fetches = 0;
  const fetchImpl: FetchLike = async (url) => {
    fetches += 1;
    if (url !== GITHUB_OIDC_JWKS) return new Response("not found", { status: 404 });
    return new Response(JSON.stringify({ keys: published }), { status: 200 });
  };
  const verify = (token: string, options: Partial<VerifyOptions> = {}) =>
    statelessVerify(token, {
      audience: AUDIENCE,
      clock: () => now,
      fetch: fetchImpl,
      keys: cache,
      ...options,
    });
  return {
    verify,
    get fetches() {
      return fetches;
    },
    at(ms) {
      now = ms;
    },
    publish(keys) {
      published = keys;
    },
    async accept(overrides = {}) {
      const result = await verify(await signToken({ ...sampleClaims(), ...overrides }));
      if (!result.ok) throw new Error(`expected an accepted token, got "${result.reason}"`);
      return result.claims;
    },
  };
}

/** Why a result refused, and a failure when it did not. */
function refusal(result: { ok: true } | { ok: false; reason: string }): string {
  if (result.ok) throw new Error("expected a refusal");
  return result.reason;
}

describe("statelessVerify", () => {
  it("accepts a signed token and returns its claims, repository_id and jti included", async () => {
    const github = runner();
    const claims = await github.accept();
    expect(claims.repository_id).toBe("111");
    expect(claims.jti).toBe("jti-1");
    expect(claims.iss).toBe(GITHUB_OIDC_ISSUER);
    expect(claims.ref).toBe(SANDBOX_REF);
    expect(github.fetches).toBe(1);
  });

  it("refuses a token signed with another key", async () => {
    const github = runner();
    const token = await signToken(sampleClaims(), { key: OTHER_KEY.privateKey });
    expect(refusal(await github.verify(token))).toBe("wrong signature");
  });

  it("refuses a token whose kid GitHub does not publish", async () => {
    const github = runner();
    const token = await signToken(sampleClaims(), { kid: "github-key-2" });
    expect(refusal(await github.verify(token))).toBe("unknown kid");
    expect(github.fetches).toBe(1);
  });

  it("refetches the keys at most once per few minutes for an unknown kid", async () => {
    const github = runner();
    const token = await signToken(sampleClaims(), { kid: "github-key-2" });
    expect(refusal(await github.verify(token))).toBe("unknown kid");
    expect(github.fetches).toBe(1);

    github.at(NOW + 60_000);
    expect(refusal(await github.verify(token))).toBe("unknown kid");
    expect(github.fetches).toBe(1);

    github.at(NOW + JWKS_REFETCH_MS);
    expect(refusal(await github.verify(token))).toBe("unknown kid");
    expect(github.fetches).toBe(2);
  });

  it("picks up a rotated key once the refetch is due", async () => {
    const github = runner();
    github.publish([]);
    expect(refusal(await github.verify(await signToken(sampleClaims())))).toBe("unknown kid");

    const rotated = (await crypto.subtle.generateKey(ALGORITHM, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    github.publish([publishedKey(KID, await publicJwk(rotated.publicKey))]);
    github.at(NOW + JWKS_REFETCH_MS);
    const token = await signToken(
      { ...sampleClaims(), exp: ISSUED + 3600 },
      { key: rotated.privateKey },
    );
    expect((await github.verify(token)).ok).toBe(true);
  });

  it("fetches no keys a second time within the TTL", async () => {
    const github = runner();
    await github.accept();
    await github.accept();
    expect(github.fetches).toBe(1);
  });

  it("refuses a wrong issuer", async () => {
    const github = runner();
    expect(
      refusal(
        await github.verify(await signToken(sampleClaims()), { issuer: "https://evil.example" }),
      ),
    ).toBe("wrong issuer");
    const token = await signToken({ ...sampleClaims(), iss: "https://evil.example" });
    expect(refusal(await github.verify(token))).toBe("wrong issuer");
  });

  it("accepts a configured enterprise issuer, and only it", async () => {
    const github = runner();
    const enterprise = "https://token.actions.example.com";
    const token = await signToken({ ...sampleClaims(), iss: enterprise });
    expect(refusal(await github.verify(token))).toBe("wrong issuer");
    const result = await github.verify(token, { issuer: enterprise });
    expect(result.ok).toBe(true);
  });

  it("refuses a wrong audience", async () => {
    const github = runner();
    expect(
      refusal(
        await github.verify(await signToken(sampleClaims()), {
          audience: "https://evil.example/sandbox",
        }),
      ),
    ).toBe("wrong audience");
    const token = await signToken({ ...sampleClaims(), aud: `${AUDIENCE}/extra` });
    expect(refusal(await github.verify(token))).toBe("wrong audience");
  });

  it("refuses an expired token", async () => {
    const github = runner();
    expect(
      refusal(await github.verify(await signToken({ ...sampleClaims(), exp: ISSUED - 1 }))),
    ).toBe("expired");
    expect(refusal(await github.verify(await signToken({ ...sampleClaims(), exp: ISSUED })))).toBe(
      "expired",
    );
    expect(
      refusal(await github.verify(await signToken({ ...sampleClaims(), exp: undefined }))),
    ).toBe("expired");
  });

  it("refuses a token that is not yet valid", async () => {
    const github = runner();
    expect(
      refusal(await github.verify(await signToken({ ...sampleClaims(), nbf: ISSUED + 60 }))),
    ).toBe("not yet valid");
  });

  it("refuses an oversized token before parsing it", async () => {
    const github = runner();
    const oversized = "x".repeat(MAX_TOKEN_BYTES + 1);
    expect(refusal(await github.verify(oversized))).toBe("oversized token");
    expect(github.fetches).toBe(0);
  });

  it("refuses a token that is not RS256, or not a token at all", async () => {
    const github = runner();
    const unsigned = await signToken(sampleClaims(), { alg: "none" });
    expect(refusal(await github.verify(unsigned))).toBe("algorithm is not RS256");
    expect(refusal(await github.verify("not-a-token"))).toBe("malformed token");
    expect(refusal(await github.verify("a.b.c"))).toBe("malformed token");
    expect(github.fetches).toBe(0);
  });

  it("refuses a token with no jti, so nothing could record it", async () => {
    const github = runner();
    expect(
      refusal(await github.verify(await signToken({ ...sampleClaims(), jti: undefined }))),
    ).toBe("token has no jti or repository id");
    expect(
      refusal(
        await github.verify(await signToken({ ...sampleClaims(), repository_id: undefined })),
      ),
    ).toBe("token has no jti or repository id");
  });

  it("throws when the keys cannot be fetched, so the step retries", async () => {
    const token = await signToken(sampleClaims());
    const failing = async () => new Response("nope", { status: 500 });
    await expect(
      statelessVerify(token, {
        audience: AUDIENCE,
        clock: () => NOW,
        fetch: failing,
        keys: jwksCache(),
      }),
    ).rejects.toThrow(/500/);
  });
});

describe("checkClaims", () => {
  it("accepts a token for the pending record, the head SHA and the bot", async () => {
    const github = runner();
    expect(checkClaims(await github.accept(), EXPECTED)).toEqual({ ok: true });
    expect(
      checkClaims(await github.accept(), { ...EXPECTED, expiresAt: NOW + 10 * 60_000 }),
    ).toEqual({ ok: true });
  });

  it("refuses another repository id or owner id, ids and not names", async () => {
    const github = runner();
    expect(checkClaims(await github.accept({ repository_id: "999" }), EXPECTED)).toEqual({
      ok: false,
      reason: "wrong repository id",
    });
    expect(checkClaims(await github.accept({ repository_owner_id: "888" }), EXPECTED)).toEqual({
      ok: false,
      reason: "wrong repository owner id",
    });
  });

  it("refuses a wrong event_name", async () => {
    const github = runner();
    expect(checkClaims(await github.accept({ event_name: "push" }), EXPECTED)).toEqual({
      ok: false,
      reason: "wrong event",
    });
  });

  it("refuses a ref that is not the sandbox branch, or one that is not protected", async () => {
    const github = runner();
    expect(checkClaims(await github.accept({ ref: "refs/heads/main" }), EXPECTED)).toEqual({
      ok: false,
      reason: "wrong ref",
    });
    expect(checkClaims(await github.accept({ ref_protected: false }), EXPECTED)).toEqual({
      ok: false,
      reason: "ref is not protected",
    });
    expect(checkClaims(await github.accept({ ref_protected: "false" }), EXPECTED)).toEqual({
      ok: false,
      reason: "ref is not protected",
    });
  });

  it("refuses a wrong environment", async () => {
    const github = runner();
    expect(checkClaims(await github.accept({ environment: "production" }), EXPECTED)).toEqual({
      ok: false,
      reason: "wrong environment",
    });
  });

  it("refuses a workflow ref that is not the fixed file at that ref", async () => {
    const github = runner();
    const other = `${REPOSITORY}/.github/workflows/other.yml@${SANDBOX_REF}`;
    const onMain = `${REPOSITORY}/${SANDBOX_WORKFLOW}@refs/heads/main`;
    expect(checkClaims(await github.accept({ workflow_ref: other }), EXPECTED)).toEqual({
      ok: false,
      reason: "wrong workflow ref",
    });
    expect(checkClaims(await github.accept({ workflow_ref: onMain }), EXPECTED)).toEqual({
      ok: false,
      reason: "wrong workflow ref",
    });
    expect(checkClaims(await github.accept({ job_workflow_ref: other }), EXPECTED)).toEqual({
      ok: false,
      reason: "wrong job workflow ref",
    });
  });

  it("refuses a workflow_sha that is not the head the check recorded", async () => {
    const github = runner();
    const other = "c".repeat(40);
    expect(checkClaims(await github.accept({ workflow_sha: other }), EXPECTED)).toEqual({
      ok: false,
      reason: "wrong workflow sha",
    });
    expect(checkClaims(await github.accept({ job_workflow_sha: other }), EXPECTED)).toEqual({
      ok: false,
      reason: "wrong job workflow sha",
    });
  });

  it("refuses a wrong run id or run_attempt", async () => {
    const github = runner();
    expect(checkClaims(await github.accept({ run_id: "1000" }), EXPECTED)).toEqual({
      ok: false,
      reason: "wrong run id",
    });
    expect(checkClaims(await github.accept({ run_attempt: "2" }), EXPECTED)).toEqual({
      ok: false,
      reason: "wrong run attempt",
    });
  });

  it("refuses a wrong actor_id or runner_environment", async () => {
    const github = runner();
    expect(checkClaims(await github.accept({ actor_id: "123" }), EXPECTED)).toEqual({
      ok: false,
      reason: "wrong actor id",
    });
    expect(
      checkClaims(await github.accept({ runner_environment: "self-hosted" }), EXPECTED),
    ).toEqual({ ok: false, reason: "wrong runner environment" });
  });

  it("refuses repository B's token carrying a run id pending for repository A", async () => {
    const github = runner();
    const claims = await github.accept({
      repository: "someone/else",
      repository_id: "999",
      repository_owner_id: "888",
      workflow_ref: `someone/else/${SANDBOX_WORKFLOW}@${SANDBOX_REF}`,
      job_workflow_ref: `someone/else/${SANDBOX_WORKFLOW}@${SANDBOX_REF}`,
      run_id: EXPECTED.runId,
    });
    expect(checkClaims(claims, EXPECTED)).toEqual({ ok: false, reason: "wrong repository id" });
  });

  it("refuses a token good past the pending record's expires_at", async () => {
    const github = runner();
    const claims = await github.accept({ exp: ISSUED + 3600 });
    expect(checkClaims(claims, EXPECTED)).toEqual({
      ok: false,
      reason: "past the pending record's expiry",
    });
    expect(checkClaims(claims, { ...EXPECTED, expiresAt: "soon" })).toEqual({
      ok: false,
      reason: "pending record has no expiry",
    });
  });
});

describe("the two halves in order", () => {
  it("verifies a token before any claim is checked, reports its jti, and records nothing", async () => {
    const github = runner();
    const token = await signToken({ ...sampleClaims(), repository_id: "999" });
    const verified = await github.verify(token);
    expect(verified.ok).toBe(true);
    if (!verified.ok) throw new Error("expected an accepted token");
    expect(verified.claims.jti).toBe("jti-1");
    // The stateless pass alone accepted it: nothing was asked about the pending record yet.
    expect(checkClaims(verified.claims, EXPECTED)).toEqual({
      ok: false,
      reason: "wrong repository id",
    });
    // Nothing recorded the jti, so verifying the same token again still works.
    expect((await github.verify(token)).ok).toBe(true);
  });
});
