import { describe, expect, it } from "vite-plus/test";
import { ownLogins } from "../app-logins.ts";
import { MAX_MINIMIZED } from "../plan/asks.ts";
import {
  MINIMIZE_MARKERS,
  minimizableComments,
  type MinimizeRequest,
  type StatusComment,
} from "./minimize.ts";

const BOT = "oxc-factory[bot]";
const FORMER = "oxc-factory-old[bot]";
const OTHER_BOT = "dependabot[bot]";
const OWN = ownLogins(BOT, [FORMER]);

/** A marker of a status comment the owner stopped writing, as a later task adds one. */
const DEAD = "<!-- oxc-factory:builds issue=42 -->";

/** An ask: its body starts with the run marker and the factory's first words (`askKind()`). */
const ASK = "<!-- oxc-factory:plan run=plan-42-x -->\nPlan ready: approve the board.";

/** A comment as the write just read it. */
function comment(id: number, body: string, login: string | null = BOT): StatusComment {
  return { id, node_id: `node-${id}`, body, user: login === null ? null : { login } };
}

/** A dead comment of the factory's, the one a write minimizes. */
function dead(id: number, login: string | null = BOT): StatusComment {
  return comment(id, `${DEAD}\n### Builds`, login);
}

function request(overrides: Partial<MinimizeRequest> = {}): MinimizeRequest {
  return { comments: [dead(1)], own: OWN, markers: [DEAD], keep: null, open: true, ...overrides };
}

describe("minimizableComments", () => {
  it("minimizes a dead comment of the factory's", () => {
    expect(minimizableComments(request())).toEqual(["node-1"]);
  });

  it("ships an empty list, so nothing is minimized until a task stops writing one", () => {
    expect(MINIMIZE_MARKERS).toEqual([]);
    expect(minimizableComments(request({ markers: undefined }))).toEqual([]);
  });

  it("never minimizes an ask, even when a dead marker matches it", () => {
    const ask = comment(1, `${ASK}\n${DEAD}`);
    expect(minimizableComments(request({ comments: [ask] }))).toEqual([]);
  });

  it("touches only the factory's own comments", () => {
    const comments = [dead(1, "alice"), dead(2, OTHER_BOT), dead(3, FORMER), dead(4, null)];
    expect(minimizableComments(request({ comments }))).toEqual(["node-3"]);
  });

  it("keeps the comment this write just made", () => {
    expect(minimizableComments(request({ comments: [dead(1), dead(2)], keep: 2 }))).toEqual([
      "node-1",
    ]);
  });

  it("leaves a closed issue untouched", () => {
    expect(minimizableComments(request({ open: false }))).toEqual([]);
  });

  it("minimizes at most the newest 20", () => {
    const comments = Array.from({ length: MAX_MINIMIZED + 5 }, (_, index) => dead(index + 1));
    const ids = minimizableComments(request({ comments }));
    expect(ids).toHaveLength(MAX_MINIMIZED);
    expect(ids[0]).toBe(`node-${6}`);
    expect(ids.at(-1)).toBe(`node-${MAX_MINIMIZED + 5}`);
  });

  it("leaves a comment of another marker alone", () => {
    expect(
      minimizableComments(request({ comments: [comment(1, "<!-- oxc-factory:plan run=x -->")] })),
    ).toEqual([]);
  });
});
