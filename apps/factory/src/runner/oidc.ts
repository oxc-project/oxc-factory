/**
 * GitHub Actions' OIDC token, as a sandbox run on the repository's own runner presents it, checked
 * in two halves so that no Durable Object ever sees an unverified token: `statelessVerify()`
 * checks the token's size, its algorithm, GitHub's signature and the claims that need nothing but
 * fixed values, and `checkClaims()` then compares the claims it accepted with what the caller
 * holds (the pending record t05 stores at dispatch, the head SHA t03's check recorded, and the App
 * bot's id). t06 calls them in that order: stateless pass, then the pending record the verified
 * `repository_id` names, then `checkClaims()`.
 *
 * Pure, with the clock and `fetch` passed in, and records nothing: it reports the accepted `jti`
 * back through the claims, and t05's one atomic call, made after verification, records it.
 */

/** GitHub's issuer. An enterprise passes its own; this module ships only this one. */
export const GITHUB_OIDC_ISSUER = "https://token.actions.githubusercontent.com";

/** Where GitHub publishes the keys that sign its tokens. */
export const GITHUB_OIDC_JWKS = "https://token.actions.githubusercontent.com/.well-known/jwks";

/** The largest token accepted, checked before the token is parsed. GitHub's are around 2 KB. */
export const MAX_TOKEN_BYTES = 8 * 1024;

/** How long the keys fetched from GitHub are reused. */
export const JWKS_TTL_MS = 10 * 60_000;

/** The least time between two fetches of the keys, so an unknown `kid` waits before asking again. */
export const JWKS_REFETCH_MS = 5 * 60_000;

/** The branch the sandbox workflow runs from, the file there, and the environment it runs in. */
export const SANDBOX_REF = "refs/heads/factory/sandbox";
export const SANDBOX_WORKFLOW = ".github/workflows/factory-sandbox.yml";
export const SANDBOX_ENVIRONMENT = "factory-sandbox";

/** The only runner the sandbox accepts: the repository's own GitHub-hosted one. */
export const SANDBOX_RUNNER = "github-hosted";

/** The event the sandbox workflow runs on. */
export const SANDBOX_EVENT = "workflow_dispatch";

/** A fetch, as the Worker has one; a test passes its own. */
export type FetchLike = (input: string) => Promise<Response>;

/** The clock, in ms since the epoch; a test passes its own. */
export type Clock = () => number;

/**
 * A token's claims, as the stateless pass read them. A claim GitHub sends as a string is a string
 * here, and one the token lacks is `""` (or `NaN` for a time), so `checkClaims()` refuses it
 * against the value the caller holds.
 */
export interface Claims {
  iss: string;
  aud: string;
  sub: string;
  /** Seconds since the epoch. */
  exp: number;
  /** Seconds since the epoch. */
  iat: number;
  /** Seconds since the epoch, or null when the token has no `nbf`. */
  nbf: number | null;
  /** The token's id: what t05's atomic call records, and refuses a second time. */
  jti: string;
  repository: string;
  repository_id: string;
  repository_owner: string;
  repository_owner_id: string;
  event_name: string;
  ref: string;
  ref_type: string;
  ref_protected: boolean;
  environment: string;
  workflow_ref: string;
  workflow_sha: string;
  job_workflow_ref: string;
  job_workflow_sha: string;
  run_id: string;
  run_attempt: string;
  actor: string;
  actor_id: string;
  runner_environment: string;
  sha: string;
}

/** The keys GitHub published, by `kid`, and when they were fetched. */
export interface JwksCache {
  keys: Map<string, RsaJwk>;
  /** ms since the epoch, or null before the first fetch. */
  fetchedAt: number | null;
}

/** A key from GitHub's key set: the parts WebCrypto needs to import it. */
export interface RsaJwk {
  kty: "RSA";
  n: string;
  e: string;
}

/** A fresh, empty key cache. The Worker isolate keeps one; a test passes its own. */
export function jwksCache(): JwksCache {
  return { keys: new Map(), fetchedAt: null };
}

/** The isolate's cache, so a run does not fetch the keys for every token. */
const sharedJwks = jwksCache();

export interface VerifyOptions {
  /** The token's `aud`: the URL the relay dials back, exactly. */
  audience: string;
  /** The token's `iss`. Defaults to `GITHUB_OIDC_ISSUER`. */
  issuer?: string;
  /** The clock. Defaults to `Date.now`. */
  clock?: Clock;
  /** The fetch. Defaults to the Worker's `fetch`. */
  fetch?: FetchLike;
  /** The key cache. Defaults to the isolate's; a test passes a fresh one. */
  keys?: JwksCache;
}

/**
 * What the stateless pass decided: the verified claims, `repository_id` and `jti` included, or why
 * it refused the token. A refusal is about the token; a fetch of the keys that fails throws, so
 * the step retries instead of recording a refusal.
 */
export type VerifyResult = { ok: true; claims: Claims } | { ok: false; reason: string };

/**
 * Checks a token with nothing but fixed values and GitHub's published keys, so it needs no
 * Durable Object: its size, its algorithm, its signature, its issuer, its audience, and its
 * `exp` and `nbf` against the clock. Records nothing.
 */
export async function statelessVerify(
  token: string,
  options: VerifyOptions,
): Promise<VerifyResult> {
  if (byteLength(token) > MAX_TOKEN_BYTES) return refuse("oversized token");
  const parts = parseToken(token);
  if (!parts) return refuse("malformed token");
  if (parts.header.alg !== "RS256") return refuse("algorithm is not RS256");
  const kid = parts.header.kid;
  if (typeof kid !== "string" || kid === "") return refuse("token has no kid");

  const now = (options.clock ?? Date.now)();
  const fetchImpl = options.fetch ?? ((input: string) => fetch(input));
  const key = await keyFor(kid, options.keys ?? sharedJwks, now, fetchImpl);
  if (!key) return refuse("unknown kid");
  if (!(await signatureHolds(parts, key))) return refuse("wrong signature");

  const claims = readClaims(parts.payload);
  const issuer = options.issuer ?? GITHUB_OIDC_ISSUER;
  if (claims.iss !== issuer) return refuse("wrong issuer");
  if (claims.aud !== options.audience) return refuse("wrong audience");
  if (!Number.isFinite(claims.exp) || claims.exp * 1000 <= now) return refuse("expired");
  if (claims.nbf !== null && !(claims.nbf * 1000 <= now)) return refuse("not yet valid");
  if (claims.jti === "" || claims.repository_id === "")
    return refuse("token has no jti or repository id");
  return { ok: true, claims };
}

/**
 * What the caller holds and the token must match: the pending record t05 stores at dispatch, the
 * head SHA t03's check recorded, and the App bot's numeric id. Never the token's own claims.
 */
export interface ExpectedClaims {
  /** The pending record's id: the token's `run_id`. */
  runId: string;
  /** The pending record's repository id, as a string. */
  repositoryId: string;
  /** The pending record's repository owner id, as a string. */
  repositoryOwnerId: string;
  /** The pending record's `expires_at`: ms since the epoch, or an ISO 8601 time. */
  expiresAt: string | number;
  /** The head SHA t03's check recorded for the workflow file. */
  headSha: string;
  /** The App bot's numeric id: the token's `actor_id`. */
  actorId: string;
  /** The repository the sandbox workflow is in, `owner/repo`. */
  repository: string;
}

/** What the claim check decided. */
export type ClaimsResult = { ok: true } | { ok: false; reason: string };

/**
 * Checks the claims the stateless pass accepted against the values the caller holds, so a token
 * for another repository, another run, another workflow or a replay after the pending record
 * expired is refused. Call it only after `statelessVerify()`. Records nothing.
 */
export function checkClaims(claims: Claims, expected: ExpectedClaims): ClaimsResult {
  if (claims.repository_id !== expected.repositoryId) return refuse("wrong repository id");
  if (claims.repository_owner_id !== expected.repositoryOwnerId) {
    return refuse("wrong repository owner id");
  }
  if (claims.event_name !== SANDBOX_EVENT) return refuse("wrong event");
  if (claims.ref !== SANDBOX_REF) return refuse("wrong ref");
  if (!claims.ref_protected) return refuse("ref is not protected");
  if (claims.environment !== SANDBOX_ENVIRONMENT) return refuse("wrong environment");

  const workflowRef = `${expected.repository}/${SANDBOX_WORKFLOW}@${SANDBOX_REF}`;
  if (claims.workflow_ref !== workflowRef) return refuse("wrong workflow ref");
  if (claims.job_workflow_ref !== workflowRef) return refuse("wrong job workflow ref");
  if (claims.workflow_sha !== expected.headSha) return refuse("wrong workflow sha");
  if (claims.job_workflow_sha !== expected.headSha) return refuse("wrong job workflow sha");

  if (claims.run_id !== expected.runId) return refuse("wrong run id");
  if (claims.run_attempt !== "1") return refuse("wrong run attempt");
  if (claims.actor_id !== expected.actorId) return refuse("wrong actor id");
  if (claims.runner_environment !== SANDBOX_RUNNER) return refuse("wrong runner environment");

  const expiresAt =
    typeof expected.expiresAt === "number" ? expected.expiresAt : Date.parse(expected.expiresAt);
  if (!Number.isFinite(expiresAt)) return refuse("pending record has no expiry");
  if (claims.exp * 1000 > expiresAt) return refuse("past the pending record's expiry");
  return { ok: true };
}

function refuse(reason: string): { ok: false; reason: string } {
  return { ok: false, reason };
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

interface TokenParts {
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
  /** The bytes the signature covers: `<header>.<payload>`, as the token wrote them. */
  signingInput: Uint8Array<ArrayBuffer>;
  signature: Uint8Array<ArrayBuffer>;
}

function parseToken(token: string): TokenParts | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [encodedHeader = "", encodedPayload = "", encodedSignature = ""] = parts;
  const header = jsonObject(encodedHeader);
  const payload = jsonObject(encodedPayload);
  const signature = decodeBase64Url(encodedSignature);
  if (!header || !payload || !signature) return null;
  return {
    header,
    payload,
    signingInput: new TextEncoder().encode(`${encodedHeader}.${encodedPayload}`),
    signature,
  };
}

function jsonObject(encoded: string): Record<string, unknown> | null {
  const bytes = decodeBase64Url(encoded);
  if (!bytes) return null;
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function decodeBase64Url(encoded: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
  try {
    const binary = atob(encoded.replaceAll("-", "+").replaceAll("_", "/"));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

function readClaims(raw: Record<string, unknown>): Claims {
  return {
    iss: text(raw.iss),
    aud: text(raw.aud),
    sub: text(raw.sub),
    exp: seconds(raw.exp),
    iat: seconds(raw.iat),
    nbf: raw.nbf === undefined || raw.nbf === null ? null : seconds(raw.nbf),
    jti: text(raw.jti),
    repository: text(raw.repository),
    repository_id: text(raw.repository_id),
    repository_owner: text(raw.repository_owner),
    repository_owner_id: text(raw.repository_owner_id),
    event_name: text(raw.event_name),
    ref: text(raw.ref),
    ref_type: text(raw.ref_type),
    // GitHub writes this claim as the string "true" in some tokens and as a boolean in others.
    ref_protected: raw.ref_protected === true || raw.ref_protected === "true",
    environment: text(raw.environment),
    workflow_ref: text(raw.workflow_ref),
    workflow_sha: text(raw.workflow_sha),
    job_workflow_ref: text(raw.job_workflow_ref),
    job_workflow_sha: text(raw.job_workflow_sha),
    run_id: text(raw.run_id),
    run_attempt: text(raw.run_attempt),
    actor: text(raw.actor),
    actor_id: text(raw.actor_id),
    runner_environment: text(raw.runner_environment),
    sha: text(raw.sha),
  };
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function seconds(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : Number.NaN;
}

/**
 * The key for `kid`, from the cache while it is fresh. A key the cache lacks is looked for once
 * more, at most once per `JWKS_REFETCH_MS`, so a rotation is picked up and an unknown `kid` cannot
 * make every request fetch.
 */
async function keyFor(
  kid: string,
  cache: JwksCache,
  now: number,
  fetchImpl: FetchLike,
): Promise<RsaJwk | null> {
  const age = cache.fetchedAt === null ? Number.POSITIVE_INFINITY : now - cache.fetchedAt;
  const cached = cache.keys.get(kid);
  if (cached && age < JWKS_TTL_MS) return cached;
  if (age < JWKS_REFETCH_MS) return null;

  const response = await fetchImpl(GITHUB_OIDC_JWKS);
  if (!response.ok) throw new Error(`Fetching GitHub's token keys answered ${response.status}`);
  const body: unknown = await response.json();
  const published = readKeySet(body);
  cache.keys = published;
  cache.fetchedAt = now;
  return published.get(kid) ?? null;
}

function readKeySet(body: unknown): Map<string, RsaJwk> {
  const keys = new Map<string, RsaJwk>();
  if (typeof body !== "object" || body === null) return keys;
  const entries = (body as { keys?: unknown }).keys;
  if (!Array.isArray(entries)) return keys;
  for (const entry of entries) {
    if (typeof entry !== "object" || entry === null) continue;
    const { kid, kty, n, e } = entry as Record<string, unknown>;
    if (typeof kid !== "string" || kid === "") continue;
    if (kty !== "RSA" || typeof n !== "string" || typeof e !== "string") continue;
    keys.set(kid, { kty: "RSA", n, e });
  }
  return keys;
}

async function signatureHolds(parts: TokenParts, key: RsaJwk): Promise<boolean> {
  try {
    const imported = await crypto.subtle.importKey(
      "jwk",
      { kty: key.kty, n: key.n, e: key.e, alg: "RS256", ext: true },
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    return await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      imported,
      parts.signature,
      parts.signingInput,
    );
  } catch {
    return false;
  }
}
