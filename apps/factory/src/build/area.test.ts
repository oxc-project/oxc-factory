import { describe, expect, it } from "vite-plus/test";
import { areaViolations, implementForbidden } from "./area.ts";

const file = (path: string) => ({ path, link: false });

describe("areaViolations", () => {
  it("passes paths within a directory or file pattern", () => {
    const files = ["docs/", "apps/factory/src/build/**", "README.md"];
    expect(
      areaViolations(
        [file("docs/a.md"), file("apps/factory/src/build/x/y.ts"), file("README.md")],
        files,
      ),
    ).toBe(null);
  });

  it("names paths outside every pattern, deletions included", () => {
    expect(areaViolations([file("docs/a.md"), file("src/b.ts")], ["docs/"])).toEqual({
      outside: ["src/b.ts"],
      links: [],
    });
  });

  it("never counts a parent of a match, or another case", () => {
    expect(areaViolations([file("docs")], ["docs/"])?.outside).toEqual(["docs"]);
    expect(areaViolations([file("README.md/a.ts")], ["README.md"])?.outside).toEqual([
      "README.md/a.ts",
    ]);
    expect(areaViolations([file("Docs/a.md")], ["docs/"])?.outside).toEqual(["Docs/a.md"]);
  });

  it("refuses a symbolic link even within the area", () => {
    expect(areaViolations([{ path: "docs/link", link: true }], ["docs/"])).toEqual({
      outside: [],
      links: ["docs/link"],
    });
  });

  it("refuses everything for an empty area", () => {
    expect(areaViolations([file("a")], [])?.outside).toEqual(["a"]);
  });
});

describe("the implement: run area", () => {
  it("admits every path, and refuses only what runs in CI or at deploy on top of the bars", () => {
    const changes = [
      file("src/a.ts"),
      file("docs/deep/b.md"),
      file("package.json"),
      file("apps/x/vite.config.ts"),
      file("pnpm-lock.yaml"),
    ];
    expect(areaViolations(changes, ["**"])).toBeNull();
    expect(implementForbidden(changes)).toEqual([
      "package.json",
      "apps/x/vite.config.ts",
      "pnpm-lock.yaml",
    ]);
    expect(implementForbidden([file("src/a.ts")])).toEqual([]);
    expect(areaViolations([{ path: "src/link", link: true }], ["**"])).toEqual({
      outside: [],
      links: ["src/link"],
    });
  });
});
