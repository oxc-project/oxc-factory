import { describe, expect, it } from "vite-plus/test";
import {
  commentMarker,
  renderFailedComment,
  renderRebaseComment,
  renderSkippedComment,
  renderSupersededComment,
  type Rebase,
} from "./report.ts";

const SHA = "8c79f1f232351812ea917f1f38fd8b9508dba0af";
const HEAD = "e".repeat(40);

function rebase(overrides: Partial<Rebase> = {}): Rebase {
  return {
    finished: true,
    reason: "",
    conflicts: [
      {
        path: "src/a.ts",
        resolution: "Kept both: the default branch's import order and the pull request's handler.",
      },
    ],
    checks: ["vp run ready"],
    ...overrides,
  };
}

const INPUT = {
  runId: "rebase-15-actions-48031726752",
  repo: "oxc-project/oxc-factory",
  baseRef: "main",
  baseSha: SHA,
  headSha: HEAD,
};

describe("renderRebaseComment", () => {
  const comment = renderRebaseComment({ ...INPUT, report: rebase() });

  it("carries the run marker, the rebase and the hand-over to review", () => {
    expect(comment.startsWith(`${commentMarker(INPUT.runId)}\n`)).toBe(true);
    expect(comment).toContain("### Rebase: 1 conflict resolved");
    expect(comment).toContain("onto `main` at 8c79f1f");
    expect(comment).toContain(`its head is now ${HEAD.slice(0, 7)}`);
    expect(comment).toContain(
      "I handed the rebased head to the review agent, which reviews it like any other change and merges this pull request under the factory's rules.",
    );
    expect(comment).toContain(
      `<sub>Automated rebase by the oxc-factory **rebase** agent at ${HEAD.slice(0, 7)}, run \`${INPUT.runId}\`. It is a language model and can be wrong.</sub>`,
    );
  });

  it("shows the agent's resolutions and checks as written, but for closing keywords", () => {
    expect(comment).toContain("- `src/a.ts`: Kept both");
    expect(comment).toContain("- `vp run ready`");
    const closing = renderRebaseComment({
      ...INPUT,
      report: rebase({
        conflicts: [{ path: "src/a`b.ts", resolution: "Fixes #12 and Closes #7." }],
      }),
    });
    expect(closing).toContain("- ``src/a`b.ts``: F\u200bixes #12 and C\u200bloses #7.");
    expect(closing).not.toMatch(/fixes #12/i);
    expect(closing).not.toMatch(/closes #7/i);
  });

  it("neutralizes mentions and makes the agent's relative links absolute", () => {
    const linked = renderRebaseComment({
      ...INPUT,
      report: rebase({
        conflicts: [
          {
            path: "src/a.ts",
            resolution: "Thanks @alice; see [the skill](.agents/skills/review/SKILL.md).",
          },
        ],
      }),
    });
    expect(linked).toContain("@\u200balice");
    expect(linked).toContain(
      `[the skill](https://github.com/oxc-project/oxc-factory/blob/${HEAD}/.agents/skills/review/SKILL.md)`,
    );
  });

  it("keeps a path with a line break on its line", () => {
    const broken = renderRebaseComment({
      ...INPUT,
      report: rebase({
        conflicts: [{ path: "src/a.ts\n\n@org/team", resolution: "Merged both sides." }],
      }),
    });
    expect(broken).toContain("- `src/a.ts  @org/team`: Merged both sides.");
    expect(broken.split("\n").some((line) => line.startsWith("@org"))).toBe(false);
  });

  it("says a rebase that replayed without conflicts", () => {
    const none = renderRebaseComment({ ...INPUT, report: rebase({ conflicts: [] }) });
    expect(none).toContain("### Rebase: replayed without conflicts");
    expect(none).not.toContain("How each conflict");
  });
});

describe("the run-end comments", () => {
  const END = {
    runId: "rebase-15-actions-48031726752",
    repo: "oxc-project/oxc-factory",
    headSha: SHA,
    via: "label" as const,
  };

  it("names why a skipped entry ended and that the merge label was removed", () => {
    const comment = renderSkippedComment({
      ...END,
      reason: "the writer who labeled it, @alice, no longer has write access",
    });
    expect(comment.startsWith(`${commentMarker(END.runId)}\n`)).toBe(true);
    expect(comment).toContain(
      "I took this pull request out of the merge queue and removed the `merge: run` label: the writer who labeled it, @\u200balice, no longer has write access.",
    );
  });

  it("says a superseded run moved nothing, and how to enter the queue again", () => {
    const comment = renderSupersededComment({
      ...END,
      reason: "its branch is now at another head",
    });
    expect(comment).toContain(
      "Someone pushed to this pull request while I was rebasing it, so I stopped and moved nothing: its branch is now at another head.",
    );
    expect(comment).toContain(
      "adds the `merge: run` label again, removing it first if it is still there",
    );
  });

  it("tells a /merge entry to comment again, and removes no label", () => {
    const command = { ...END, via: "command" as const, reason: "it is a draft" };
    const skipped = renderSkippedComment(command);
    expect(skipped).toContain(
      "I took this pull request out of the merge queue: it is a draft. To enter it again, someone who can push comments `/merge`.",
    );
    expect(skipped).not.toContain("label");
    for (const render of [renderSupersededComment, renderFailedComment]) {
      const comment = render(command);
      expect(comment).toContain("someone who can push comments `/merge`.");
      expect(comment).not.toContain("label");
    }
  });

  it("says a failed run failed, and how to retry", () => {
    const comment = renderFailedComment({
      ...END,
      reason: "`vp run ready` failed, and fixes #12 in the log",
    });
    expect(comment).toContain(
      "I could not rebase this pull request: `vp run ready` failed, and f\u200bixes #12 in the log.",
    );
    expect(comment).not.toMatch(/fixes #12/i);
  });
});
