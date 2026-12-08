import { describe, expect, it } from "vite-plus/test";
import { commandProblem, type ListedComment } from "./command.ts";

const ON_15 = "https://api.github.com/repos/oxc-project/oxc-factory/issues/15";

function comment(overrides: Partial<ListedComment> = {}): ListedComment {
  return { body: "/merge", issue_url: ON_15, user: { login: "alice", type: "User" }, ...overrides };
}

describe("commandProblem", () => {
  it("accepts a person's /merge comment on the pull request", () => {
    expect(commandProblem(comment(), 15)).toBeNull();
    expect(commandProblem(comment({ body: " /MERGE\n" }), 15)).toBeNull();
  });

  it("refuses a comment deleted, elsewhere, edited, or by a bot", () => {
    expect(commandProblem(null, 15)).toMatch(/deleted/);
    expect(commandProblem(comment(), 1)).toMatch(/not on this pull request/);
    expect(commandProblem(comment({ issue_url: `${ON_15}5` }), 15)).toMatch(/not on this/);
    expect(commandProblem(comment({ body: "/merge later" }), 15)).toMatch(/edited/);
    expect(commandProblem(comment({ body: null }), 15)).toMatch(/edited/);
    expect(commandProblem(comment({ user: null }), 15)).toMatch(/no person/);
    expect(commandProblem(comment({ user: { login: "x[bot]", type: "Bot" } }), 15)).toMatch(
      /no person/,
    );
  });
});
