import { describe, expect, it } from "vite-plus/test";
import { findOwn, formerAppLogins, isOwnLogin, ownLogins } from "./app-logins.ts";

const CURRENT = "oxc-factory[bot]";
const FORMER = "oxc-captain[bot]";

describe("formerAppLogins", () => {
  it("names none when the binding is absent or empty", () => {
    expect(formerAppLogins(undefined)).toEqual([]);
    expect(formerAppLogins("")).toEqual([]);
    expect(formerAppLogins(" , ")).toEqual([]);
  });

  it("reads App logins, comma separated, trimmed", () => {
    expect(formerAppLogins(" oxc-captain[bot] ,old-app[bot]")).toEqual([FORMER, "old-app[bot]"]);
  });

  it("leaves out an entry that is not an App's login, so a typo never trusts a person", () => {
    expect(formerAppLogins("alice,oxc-captain,[bot],oxc captain[bot],oxc-captain[bot]")).toEqual([
      FORMER,
    ]);
  });

  it("leaves out an entry in another case, which no exact comparison would match", () => {
    expect(formerAppLogins("Oxc-Captain[bot],oxc-captain[bot]")).toEqual([FORMER]);
  });
});

describe("ownLogins", () => {
  it("puts the current App first, then each former App once", () => {
    expect(ownLogins(CURRENT, [FORMER, CURRENT, FORMER])).toEqual([CURRENT, FORMER]);
    expect(ownLogins(CURRENT)).toEqual([CURRENT]);
  });
});

describe("isOwnLogin", () => {
  const own = ownLogins(CURRENT, [FORMER]);

  it("accepts the current App and a former App", () => {
    expect(isOwnLogin(own, CURRENT)).toBe(true);
    expect(isOwnLogin(own, FORMER)).toBe(true);
  });

  it("refuses any other bot, a person, no login, and another spelling", () => {
    expect(isOwnLogin(own, "renovate[bot]")).toBe(false);
    expect(isOwnLogin(own, "alice")).toBe(false);
    expect(isOwnLogin(own, undefined)).toBe(false);
    expect(isOwnLogin(own, null)).toBe(false);
    expect(isOwnLogin(own, "OXC-captain[bot]")).toBe(false);
  });

  it("refuses a former App's login when the deployment names no former App", () => {
    expect(isOwnLogin(ownLogins(CURRENT), FORMER)).toBe(false);
  });
});

describe("findOwn", () => {
  const login = (item: { login: string }) => item.login;
  const marked = (item: { body: string }) => item.body === "status";

  it("prefers the current App's object, even when a former App's comes first", () => {
    const items = [
      { id: 1, login: FORMER, body: "status" },
      { id: 2, login: CURRENT, body: "status" },
    ];
    expect(findOwn(items, ownLogins(CURRENT, [FORMER]), login, marked)?.id).toBe(2);
  });

  it("falls back to a former App's object while the current App has none", () => {
    const items = [
      { id: 1, login: "renovate[bot]", body: "status" },
      { id: 2, login: FORMER, body: "status" },
      { id: 3, login: CURRENT, body: "other" },
    ];
    expect(findOwn(items, ownLogins(CURRENT, [FORMER]), login, marked)?.id).toBe(2);
  });

  it("finds nothing of another bot's, or of a former App the deployment does not name", () => {
    const items = [
      { id: 1, login: "renovate[bot]", body: "status" },
      { id: 2, login: FORMER, body: "status" },
    ];
    expect(findOwn(items, ownLogins(CURRENT), login, marked)).toBeNull();
  });
});
