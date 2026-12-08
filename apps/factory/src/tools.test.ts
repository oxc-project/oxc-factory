import { describe, expect, it } from "vite-plus/test";
import { parseNumstatBinary, parseRawDiffZ } from "./tools.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);
const ZERO = "0".repeat(40);

describe("parseNumstatBinary", () => {
  it("names the paths git shows as binary, deleted ones included, and refuses anything else", () => {
    expect(
      parseNumstatBinary("3\t1\t.github/a.yml\x00-\t-\t.github/logo.png\x000\t-\tb\x00"),
    ).toEqual([".github/logo.png", "b"]);
    expect(parseNumstatBinary("")).toEqual([]);
    expect(() => parseNumstatBinary("garbage\0")).toThrow();
  });
});

describe("parseRawDiffZ", () => {
  it("reads added, modified, deleted, mode and type changes", () => {
    const output = [
      `:000000 100644 ${ZERO} ${A} A`,
      "new file.txt",
      `:100644 100755 ${A} ${A} M`,
      "scripts/run.sh",
      `:100644 000000 ${A} ${ZERO} D`,
      "old.txt",
      `:100644 120000 ${A} ${B} T`,
      "link",
      "",
    ].join("\0");
    expect(parseRawDiffZ(output)).toEqual([
      { path: "new file.txt", oldMode: null, newMode: "100644", blob: A },
      { path: "scripts/run.sh", oldMode: "100644", newMode: "100755", blob: A },
      { path: "old.txt", oldMode: "100644", newMode: null, blob: null },
      { path: "link", oldMode: "100644", newMode: "120000", blob: B },
    ]);
  });

  it("returns nothing for no changes", () => {
    expect(parseRawDiffZ("")).toEqual([]);
  });

  it("rejects renames and malformed output", () => {
    expect(() => parseRawDiffZ(`:100644 100644 ${A} ${B} R100\0a\0b\0`)).toThrow();
    expect(() => parseRawDiffZ(`:100644 100644 ${A} ${B} M\0`)).toThrow();
    expect(() => parseRawDiffZ("M  file\0")).toThrow();
  });
});
