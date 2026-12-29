/**
 * Who is asking. Cloudflare Access stands in front of the Worker, and this checks its signed token
 * again, so a mistake in the Access setup does not open the site. Reading needs a valid token;
 * saving also needs an email from `FACTORY_ADMINS` and a request from this very site.
 */
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";

interface AccessEnv {
  ACCESS_TEAM_DOMAIN: string;
  ACCESS_AUD: string;
  FACTORY_ADMINS: string;
}

let keys: { domain: string; get: JWTVerifyGetKey } | null = null;
function accessKeys(domain: string): JWTVerifyGetKey {
  if (keys?.domain !== domain) {
    keys = { domain, get: createRemoteJWKSet(new URL(`https://${domain}/cdn-cgi/access/certs`)) };
  }
  return keys.get;
}

/** The verified email of whoever sent `request`, or null. */
export async function viewer(
  request: Request,
  env: AccessEnv,
  key: JWTVerifyGetKey = accessKeys(env.ACCESS_TEAM_DOMAIN),
): Promise<string | null> {
  const token = request.headers.get("Cf-Access-Jwt-Assertion");
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, key, {
      issuer: `https://${env.ACCESS_TEAM_DOMAIN}`,
      audience: env.ACCESS_AUD,
    });
    return typeof payload.email === "string" && payload.email ? payload.email.toLowerCase() : null;
  } catch {
    return null;
  }
}

export function isAdmin(email: string, env: AccessEnv): boolean {
  const admins = env.FACTORY_ADMINS.split(/[\s,]+/).filter(Boolean);
  return admins.some((admin) => admin.toLowerCase() === email);
}

/** Refuses a form that another site made the browser send. */
export function sameOrigin(request: Request): boolean {
  return request.headers.get("Origin") === new URL(request.url).origin;
}
