import { describe, expect, it } from "vite-plus/test";
import type { Octokit } from "./github.ts";
import type { ListedComment } from "./rebase/command.ts";
import {
  FIX_COMMAND,
  fixCommandProblem,
  fixCommandRequest,
  fixCommentProblem,
  fixRefusalBody,
  fixRefusalReason,
  fixRequestText,
} from "./fix-command.ts";

const ON_15 = "https://api.github.com/repos/oxc-project/oxc-factory/issues/15";
const REF = { owner: "oxc-project", repo: "oxc-factory" };

function comment(overrides: Partial<ListedComment> = {}): ListedComment {
  return {
    body: "/fix rename it",
    issue_url: ON_15,
    user: { login: "alice", type: "User" },
    ...overrides,
  };
}

/** A GitHub whose comment read answers `found`, and whose permission check answers `permission`. */
function github(found: ListedComment | "deleted" | "error", permission = "write") {
  const asked: string[] = [];
  const fake = {
    rest: {
      issues: {
        getComment: async () => {
          if (found === "deleted") throw Object.assign(new Error("Not Found"), { status: 404 });
          if (found === "error") throw Object.assign(new Error("Server Error"), { status: 500 });
          return { data: found };
        },
      },
      repos: {
        getCollaboratorPermissionLevel: async ({ username }: { username: string }) => {
          asked.push(username);
          return { data: { permission } };
        },
      },
    },
  };
  return { github: fake as unknown as Octokit, asked };
}

describe("fixRequestText", () => {
  it("takes the text after a /fix that starts the comment", () => {
    expect(fixRequestText("/fix rename it")).toBe("rename it");
    expect(fixRequestText("  /fix  \n rename it \n")).toBe("rename it");
    expect(fixRequestText("/fix\nfirst line\nsecond line")).toBe("first line\nsecond line");
  });

  it("reads the command case-insensitively", () => {
    expect(fixRequestText("/FIX rename it")).toBe("rename it");
    expect(fixRequestText("/Fix rename it")).toBe("rename it");
  });

  it("is null without text, and for anything that is not the command", () => {
    expect(fixRequestText("/fix")).toBeNull();
    expect(fixRequestText("/fix   \n\t")).toBeNull();
    expect(fixRequestText("")).toBeNull();
    expect(fixRequestText(undefined)).toBeNull();
    expect(fixRequestText("/fixes rename it")).toBeNull();
    expect(fixRequestText("please /fix rename it")).toBeNull();
    expect(fixRequestText("> /fix rename it")).toBeNull();
  });
});

describe("fixCommentProblem", () => {
  it("accepts a person's /fix comment on the pull request", () => {
    expect(fixCommentProblem(comment(), 15)).toBeNull();
    expect(fixCommentProblem(comment({ body: "/FIX rename it" }), 15)).toBeNull();
  });

  it("refuses a comment deleted, elsewhere, edited away, or by a bot", () => {
    expect(fixCommentProblem(null, 15)).toBe("deleted");
    expect(fixCommentProblem(comment(), 1)).toBe("other-pr");
    expect(fixCommentProblem(comment({ issue_url: `${ON_15}5` }), 15)).toBe("other-pr");
    expect(fixCommentProblem(comment({ body: "/fix" }), 15)).toBe("edited");
    expect(fixCommentProblem(comment({ body: "/merge" }), 15)).toBe("edited");
    expect(fixCommentProblem(comment({ body: null }), 15)).toBe("edited");
    expect(fixCommentProblem(comment({ user: null }), 15)).toBe("author");
    expect(fixCommentProblem(comment({ user: { login: "x[bot]", type: "Bot" } }), 15)).toBe(
      "author",
    );
  });
});

describe("fixCommandProblem", () => {
  it("accepts a writer's /fix comment, read live by id", async () => {
    const { github: fake, asked } = github(comment());
    expect(await fixCommandProblem(fake, REF, 15, 900)).toBeNull();
    expect(asked).toEqual(["alice"]);
  });

  it("refuses a comment deleted, edited away, on another pull request, or a bot's", async () => {
    expect(await fixCommandProblem(github("deleted").github, REF, 15, 900)).toBe("deleted");
    expect(await fixCommandProblem(github(comment({ body: "/fix" })).github, REF, 15, 900)).toBe(
      "edited",
    );
    expect(await fixCommandProblem(github(comment()).github, REF, 8, 900)).toBe("other-pr");
    const bot = comment({ user: { login: "x[bot]", type: "Bot" } });
    expect(await fixCommandProblem(github(bot).github, REF, 15, 900)).toBe("author");
  });

  it("refuses an author who cannot push, and a run that names no comment", async () => {
    const { github: fake } = github(comment(), "read");
    expect(await fixCommandProblem(fake, REF, 15, 900)).toBe("no-push");
    expect(await fixCommandProblem(fake, REF, 15, undefined)).toBe("unnamed");
  });

  it("throws on a failed read other than a deletion, so it never counts as yes", async () => {
    await expect(fixCommandProblem(github("error").github, REF, 15, 900)).rejects.toThrow(
      "Server Error",
    );
  });
});

describe("fixCommandRequest", () => {
  it("returns the writer's text, and the refusal for a comment that no longer stands", async () => {
    expect(await fixCommandRequest(github(comment()).github, REF, 15, 900)).toEqual({
      request: "rename it",
    });
    expect(await fixCommandRequest(github("deleted").github, REF, 15, 900)).toEqual({
      refusal: "deleted",
    });
    expect(await fixCommandRequest(github(comment(), "read").github, REF, 15, 900)).toEqual({
      refusal: "no-push",
    });
  });
});

describe("refusals' phrases", () => {
  it("says each in a fixed phrase, never the writer's words", () => {
    const body = fixRefusalBody("cap");
    expect(body).toContain(`The factory did not start a fix round for this ${FIX_COMMAND}`);
    expect(body).toContain("the task has used its fix rounds");
    expect(fixRefusalBody("deleted")).not.toContain("/fix rename it");
    expect(fixRefusalReason("edited")).toBe(
      `the ${FIX_COMMAND} comment was edited and no longer asks for a fix`,
    );
    expect(fixRefusalReason("no-task")).toBe("no task's status names this pull request");
  });

  it("answers a held task's /fix with its own phrase, and names what lifts the hold", () => {
    const body = fixRefusalBody("held");
    expect(body).toContain(`The factory did not start a fix round for this ${FIX_COMMAND}`);
    // The task's hold is the writer's to lift: the phrase says so, and never names a login.
    expect(body).toContain("a writer's comment holds the task");
    expect(body).toContain(`a ${FIX_COMMAND} written after it answers the hold`);
    expect(fixRefusalReason("held")).toBe(
      "a writer's comment holds the task, and this request does not answer it",
    );
  });
});
