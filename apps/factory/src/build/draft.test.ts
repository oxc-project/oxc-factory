import { describe, expect, it } from "vite-plus/test";
import {
  MAX_DRAFT_CHARS,
  draftComments,
  draftMarker,
  hasFactoryMarker,
  renderDraft,
  type DraftInput,
} from "./draft.ts";

const REPO = "oxc-project/oxc-factory";
const input: DraftInput = {
  repo: REPO,
  issue: 43,
  task: { id: "t02", title: "Pin @alice's action <!-- x -->" },
  summary: "Re-pins the action. Fixes #7.",
  diff: "diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml\n ```\n-<!-- x -->\n \n",
  approvedSha: "a".repeat(40),
  baseSha: "b".repeat(40),
  runId: "build-43-t02-aaaaaaa-a1",
};

describe("renderDraft", () => {
  it("shows the diff verbatim in a fence it cannot close, under the marker", () => {
    const body = renderDraft(input)!;
    expect(body.startsWith(draftMarker(43, "t02"))).toBe(true);
    // Untouched, blank context line and comment included, so `git apply` takes it as shown.
    expect(body).toContain(`\`\`\`\`diff\n${input.diff}\`\`\`\``);
    expect(body).not.toContain("@alice");
    expect(body).toContain("`aaaaaaa`");
    expect(body).toContain("`git apply`");
  });

  it("refuses a diff too long for the comment, never cutting it", () => {
    expect(renderDraft({ ...input, diff: "+x\n".repeat(MAX_DRAFT_CHARS / 3) })).toBeNull();
  });
});

describe("draftComments", () => {
  it("finds the App's newest draft comment for each task", () => {
    const body = (task: string) => `${draftMarker(43, task)}\nx`;
    const found = draftComments(
      [
        { id: 1, user: { login: "app[bot]" }, body: body("t02") },
        { id: 2, user: { login: "mallory" }, body: body("t03") },
        { id: 3, user: { login: "app[bot]" }, body: body("t02") },
        { id: 4, user: { login: "app[bot]" }, body: `${draftMarker(44, "t04")}` },
      ],
      ["app[bot]"],
      43,
    );
    expect([...found]).toEqual([["t02", 3]]);
  });
});

describe("hasFactoryMarker", () => {
  it("finds anything that starts like the factory's markers", () => {
    expect(hasFactoryMarker("+<!-- oxc-factory:plan-status issue=1 -->")).toBe(true);
    expect(hasFactoryMarker("+<!--OXC-FACTORY")).toBe(true);
    expect(hasFactoryMarker("+<!-- a comment -->")).toBe(false);
  });
});
