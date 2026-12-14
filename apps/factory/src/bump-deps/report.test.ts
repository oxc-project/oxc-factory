import { describe, expect, it } from "vite-plus/test";
import { renderPrBody, reportSchema, type Report } from "./report.ts";

const report: Report = {
  upgraded: [
    {
      kind: "npm",
      name: "@types/node",
      from: "24.0.0",
      to: "24.1.0",
      releaseNotes: "",
      notes: "cc @alice, closes #12\n| injected |",
    },
    {
      kind: "npm",
      name: "vite",
      from: "7.0.0",
      to: "8.0.0",
      releaseNotes: "https://github.com/vitejs/vite/releases/tag/v8.0.0",
      notes: "",
    },
  ],
  skipped: [{ kind: "npm", name: "zod`\n@x", latest: "5.0.0", reason: "Fixes #3 <!-- marker -->" }],
  codeChanges: "Resolves oxc-project/oxc#4 for @oxc-project/core.",
};

describe("reportSchema", () => {
  it("gives an upgrade that cites no release notes an empty one", () => {
    const parsed = reportSchema.parse({
      upgraded: [{ kind: "npm", name: "x", from: "1.0.0", to: "1.1.0", notes: "" }],
      skipped: [],
      codeChanges: "",
    });
    expect(parsed.upgraded[0]?.releaseNotes).toBe("");
  });
});

describe("renderPrBody", () => {
  const body = renderPrBody(report, "bump-deps-1");

  it("neutralizes the agent's notes, reasons and code changes", () => {
    // Mentions do not notify inside code spans, where package names are.
    expect(body.replaceAll(/`[^`\n]*`/g, "")).not.toMatch(/@[A-Za-z0-9]/);
    expect(body).not.toContain("<!--");
    expect(body).not.toMatch(
      /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+(?:[\w.-]+\/[\w.-]+)?#\d/i,
    );
  });

  it("keeps each upgrade on its table row, with names as code", () => {
    expect(body).toContain("| npm | `@types/node` | 24.0.0 | 24.1.0 |");
    expect(body).toContain("| npm | ``zod` @x`` | 5.0.0 |");
    expect(body).toContain("\\| injected \\|");
  });

  it("shows the release-notes link a major upgrade cites, and a dash otherwise", () => {
    expect(body).toContain("| Kind | Name | From | To | Release notes | Notes |");
    expect(body).toContain("| 24.1.0 | — | cc @\u200balice, c\u200bloses #12 \\| injected \\| |");
    expect(body).toContain(
      "| 7.0.0 | 8.0.0 | https://github.com/vitejs/vite/releases/tag/v8.0.0 | — |",
    );
  });

  it("neutralizes a release-notes link as the rest of the report", () => {
    const row = renderPrBody(
      {
        ...report,
        upgraded: [
          {
            kind: "npm",
            name: "x",
            from: "1.0.0",
            to: "2.0.0",
            releaseNotes: "https://example.com/x/releases/fixes",
            notes: "",
          },
        ],
      },
      "bump-deps-1",
    );
    expect(row).toContain("https://example.com/x/releases/f\u200bixes");
  });

  it("defuses a keyword that ends a cell, as the next cell renders right after it", () => {
    // GitHub renders the row as `<td>1.0/fixes</td>\n<td>#7</td>`.
    const row = renderPrBody(
      {
        ...report,
        upgraded: [
          { kind: "npm", name: "x", from: "1.0/fixes", to: "#7", releaseNotes: "", notes: "" },
        ],
      },
      "bump-deps-1",
    );
    expect(row).toContain("| 1.0/f\u200bixes | #7 |");
  });
});
