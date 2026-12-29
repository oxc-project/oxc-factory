import { generateKeyPair, SignJWT } from "jose";
import { expect, it } from "vite-plus/test";
import { isAdmin, sameOrigin, viewer } from "./auth.ts";

const env = {
  ACCESS_TEAM_DOMAIN: "team.example",
  ACCESS_AUD: "aud",
  FACTORY_ADMINS: "Ann@x.dev, bo@x.dev",
};
const { publicKey, privateKey } = await generateKeyPair("RS256");
const other = await generateKeyPair("RS256");
const key = async () => publicKey;
const ask = (token?: string) =>
  viewer(
    new Request("https://f.dev/", { headers: token ? { "Cf-Access-Jwt-Assertion": token } : {} }),
    env,
    key,
  );
const token = (claims: { iss?: string; aud?: string; exp?: string }, signer = privateKey) =>
  new SignJWT({ email: "Ann@x.dev" })
    .setProtectedHeader({ alg: "RS256" })
    .setIssuer(claims.iss ?? "https://team.example")
    .setAudience(claims.aud ?? "aud")
    .setExpirationTime(claims.exp ?? "1h")
    .sign(signer);

it("accepts only a current token that Access signed for this application", async () => {
  expect(await ask(await token({}))).toBe("ann@x.dev");
  expect(await ask()).toBeNull();
  expect(await ask("junk")).toBeNull();
  expect(await ask(await token({ aud: "another" }))).toBeNull();
  expect(await ask(await token({ iss: "https://evil.example" }))).toBeNull();
  expect(await ask(await token({ exp: "-1h" }))).toBeNull();
  expect(await ask(await token({}, other.privateKey))).toBeNull();
});
it("knows its admins and its own forms", () => {
  expect(isAdmin("ann@x.dev", env)).toBe(true);
  expect(isAdmin("nn@x.dev", env)).toBe(false);
  expect(isAdmin("", { ...env, FACTORY_ADMINS: "" })).toBe(false);
  const from = (origin: string) =>
    new Request("https://f.dev/x", { method: "POST", headers: { Origin: origin } });
  expect(sameOrigin(from("https://f.dev"))).toBe(true);
  expect(sameOrigin(from("https://evil.dev"))).toBe(false);
  expect(sameOrigin(new Request("https://f.dev/x", { method: "POST" }))).toBe(false);
});
