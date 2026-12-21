import { describe, expect, it } from "vite-plus/test";
import { filedMarker, hasFiledMarker } from "./text.ts";
import { weekBody, weekKey, weeklyRunId, weekTitle } from "./weekly.ts";

const WEEK = "2026-12-08";
const NEXT_WEEK = "2026-12-15";
const WEBSITE = "https://factory.example.com";

describe("weekKey", () => {
  it("names one issue per week, and holds only what a key may", () => {
    expect(weekKey(WEEK)).toBe("bump:week:2026-12-08");
    expect(weekKey(WEEK)).not.toBe(weekKey(NEXT_WEEK));
    for (const week of [WEEK, NEXT_WEEK]) {
      expect(weekKey(week)).toMatch(/^[A-Za-z0-9._~:/@#-]+$/);
    }
  });
});

describe("weeklyRunId", () => {
  it("names one run per repository and delivery, so a re-delivered cron joins its own", () => {
    expect(weeklyRunId("oxc-project/oxc-factory", WEEK)).toBe(
      "weekly-oxc-project-oxc-factory-2026-12-08",
    );
    expect(weeklyRunId("oxc-project/oxc", WEEK)).not.toBe(
      weeklyRunId("oxc-project/oxc-factory", WEEK),
    );
    expect(weeklyRunId("oxc-project/oxc", "manual-1")).toBe("weekly-oxc-project-oxc-manual-1");
  });

  it("holds only what a Workflows instance id may, at most 100 characters", () => {
    const id = weeklyRunId(`owner/${"a.b".repeat(60)}`, WEEK);
    expect(id).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(id.length).toBeLessThanOrEqual(100);
  });
});

describe("weekTitle", () => {
  it("names the week the board's task names too", () => {
    expect(weekTitle(WEEK)).toBe("Upgrade dependencies: week of 2026-12-08");
  });
});

describe("weekBody", () => {
  it("holds the marker its key is filed and adopted by, and nothing another key matches", () => {
    const body = weekBody(WEEK);
    expect(body.startsWith(filedMarker(weekKey(WEEK)))).toBe(true);
    expect(hasFiledMarker(body, weekKey(WEEK))).toBe(true);
    expect(hasFiledMarker(body, weekKey(NEXT_WEEK))).toBe(false);
  });

  it("says what the issue is, what a person does with it, and how a repository turns it off", () => {
    const body = weekBody(WEEK);
    expect(body).toContain("**Weekly dependency upgrade** (week of `2026-12-08`).");
    expect(body).toContain(".agents/skills/bump-deps/SKILL.md");
    expect(body).toContain('`auto_merge["bump-deps"]`');
    expect(body).toContain('`agents["bump-deps"]: false`');
    expect(body).toContain("`.agents/environment.json`");
  });

  it("links the website only when it is a URL", () => {
    expect(weekBody(WEEK, { website: WEBSITE })).toContain(
      `[The plan agent on the website](${WEBSITE}/agents/plan)`,
    );
    for (const website of [undefined, "", "not a url", "http://example.com"]) {
      expect(weekBody(WEEK, { website })).not.toContain("on the website]");
    }
  });

  it("carries no closing keyword a person's merge would trigger", () => {
    const body = weekBody(WEEK, { website: WEBSITE });
    expect(body.toLowerCase()).not.toMatch(/\b(close[sd]?|fix(e[sd])?|resolve[sd]?)\b/);
  });
});
