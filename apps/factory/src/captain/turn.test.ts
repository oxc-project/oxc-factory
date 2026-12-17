import { describe, expect, it } from "vite-plus/test";
import { type Octokit, heldPermissions, refusedTokenError } from "../github.ts";
import {
  createTurnReads,
  missingPermission,
  READ_TOOL_NAMES,
  READ_TOOL_PERMISSIONS,
  readsFor,
  type TurnClient,
} from "./turn.ts";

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
      "read_file",
      "read_check_runs",
      "read_job_log",
    ]);
  });
});

describe("heldPermissions", () => {
  const asked = {
    issues: "read",
    pull_requests: "read",
    contents: "read",
    checks: "read",
    actions: "read",
  } as const;

  it("keeps what the installation grants at read or above, and drops the rest", () => {
    const held = { issues: "write", pull_requests: "write", contents: "read", checks: "read" };
    expect(heldPermissions(asked, held)).toEqual({
      issues: "read",
      pull_requests: "read",
      contents: "read",
      checks: "read",
    });
  });

  it("drops a permission the installation lists at no level", () => {
    expect(heldPermissions({ actions: "read" }, { actions: "none" })).toEqual({});
  });

  it("asks for everything when GitHub gave no list", () => {
    expect(heldPermissions(asked, undefined)).toEqual(asked);
  });
});

describe("missingPermission", () => {
  const repositories = ["oxc-project/oxc-factory"];

  it("lets a tool run when its token holds what it needs", () => {
    expect(
      missingPermission("read_job_log", { repositories, permissions: { actions: "read" } }),
    ).toBeNull();
    expect(
      missingPermission("read_issue", { repositories, permissions: { issues: "read" } }),
    ).toBeNull();
  });

  it("names the tool, the repositories and the permission the App is not granted", () => {
    expect(
      missingPermission("read_job_log", { repositories, permissions: { issues: "read" } }),
    ).toBe(
      "read_job_log cannot run on oxc-project/oxc-factory: the factory's GitHub App is not granted the actions permission there.",
    );
  });

  it("maps every read tool to a permission", () => {
    expect(Object.keys(READ_TOOL_PERMISSIONS)).toEqual([...READ_TOOL_NAMES]);
  });

  it("asks the contents permission for read_file, as for read_commit and search_code", () => {
    expect(READ_TOOL_PERMISSIONS.read_file).toBe("contents");
    expect(
      missingPermission("read_file", { repositories, permissions: { contents: "read" } }),
    ).toBeNull();
    expect(missingPermission("read_file", { repositories, permissions: {} })).toBe(
      "read_file cannot run on oxc-project/oxc-factory: the factory's GitHub App is not granted the contents permission there.",
    );
  });
});

describe("createTurnReads", () => {
  const REPO = "oxc-project/oxc-factory";
  /** A turn's client, whose contents API answers one file, as the fake GitHub does. */
  function one(permissions: TurnClient["permissions"]): TurnClient {
    const github = {
      rest: {
        repos: {
          getContent: async () => ({
            data: { type: "file", encoding: "base64", content: btoa("FILE_MARKER\n") },
          }),
        },
      },
    };
    return { github: github as unknown as Octokit, repositories: [REPO], permissions };
  }

  it("serves read_file on a token that holds contents", async () => {
    const reads = createTurnReads(async () => [one({ contents: "read" })]);
    const text = await reads.read_file.run({ path: "docs/a.md", ref: "abc1234" });
    expect(text).toContain(`File docs/a.md at abc1234 in ${REPO}`);
    expect(text).toContain("FILE_MARKER");
  });

  it("answers with the missing permission instead of reading", async () => {
    const reads = createTurnReads(async () => [one({ issues: "read" })]);
    expect(await reads.read_file.run({ path: "docs/a.md", ref: "abc1234" })).toContain(
      "the factory's GitHub App is not granted the contents permission there",
    );
  });
});

describe("refusedTokenError", () => {
  it("adds what the token asked for and what the installation lists to GitHub's message", () => {
    const github = new Error("The permissions requested are not granted to this installation.");
    const error = refusedTokenError(github, {
      owner: "oxc-project",
      repos: ["oxc-factory"],
      permissions: { issues: "read", checks: "read" },
      held: { issues: "write", metadata: "read", actions: undefined },
    });
    expect(error.message).toBe(
      "GitHub refused the captain's read token for oxc-project/oxc-factory: The permissions requested are not granted to this installation. Asked for: checks (read), issues (read). The installation lists: issues (write), metadata (read).",
    );
    expect(error.cause).toBe(github);
  });

  it("says when GitHub gave no permissions list", () => {
    const error = refusedTokenError("refused", {
      owner: "o",
      repos: ["a", "b"],
      permissions: {},
      held: undefined,
    });
    expect(error.message).toBe(
      "GitHub refused the captain's read token for o/a, o/b: refused Asked for: none. The installation lists: no permissions list.",
    );
  });
});
