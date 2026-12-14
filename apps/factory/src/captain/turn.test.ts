import { describe, expect, it } from "vite-plus/test";
import { READ_TOOL_NAMES, readsFor } from "./turn.ts";

/** A client for `repositories`, as `createInstallationReadTokens()` gives one. */
function client(repositories: string[]) {
  return { client: { repositories } };
}

describe("readsFor", () => {
  it("reads the turn's own repository when a tool names none", () => {
    const own = client(["oxc-project/oxc-factory"]);
    const other = client(["oxc-project/oxc"]);
    expect(readsFor([own, other], undefined)).toBe(own);
    expect(readsFor([own, other], "  ")).toBe(own);
  });

  it("picks the client whose token covers the repository named, without case", () => {
    const own = client(["oxc-project/oxc-factory"]);
    const other = client(["oxc-project/oxc"]);
    expect(readsFor([own, other], "oxc-project/oxc")).toBe(other);
    expect(readsFor([own, other], "OXC-Project/OXC")).toBe(other);
    expect(readsFor([own, other], "oxc-project/oxc-factory")).toBe(own);
  });

  it("refuses a repository no token covers, naming what it may read", () => {
    const own = client(["oxc-project/oxc-factory"]);
    expect(() => readsFor([own], "someone/private")).toThrow(
      "The captain may not read someone/private; it may read oxc-project/oxc-factory",
    );
  });

  it("refuses to read at all with no repository", () => {
    expect(() => readsFor([], undefined)).toThrow("The captain has no repository it may read.");
  });
});

describe("READ_TOOL_NAMES", () => {
  it("names every read tool the prompt lists", () => {
    expect([...READ_TOOL_NAMES]).toEqual([
      "search_issues",
      "search_code",
      "read_issue",
      "read_pull_request",
      "read_commit",
      "read_check_runs",
      "read_job_log",
    ]);
  });
});
