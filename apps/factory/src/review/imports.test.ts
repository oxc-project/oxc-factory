import { describe, expect, it } from "vite-plus/test";
import { NO_POLICY, type RepoPolicy } from "../policy.ts";
import {
  addedLines,
  importCheckedFiles,
  importsDenied,
  resolve,
  statements,
  type CheckedFile,
  type ImportEvidence,
} from "./imports.ts";

/** A policy that lets a planned task change anything, and denies `denied`. */
function policy(denied: readonly string[]): RepoPolicy {
  return {
    ...NO_POLICY,
    auto_merge: { "triage-fix": [], "bump-deps": [], "planned-task": ["**"] },
    auto_merge_except: { "planned-task": [...denied] },
  };
}

const DENIED = policy(["apps/factory/src/review/report.ts"]);

/** A changed file as the check reads it: its text at the head, and at the base. */
function file(
  path: string,
  head: string | null,
  base: string | null = null,
  additions = 1,
): CheckedFile {
  return { path, status: "modified", additions, deletions: 0, head, base };
}

function evidence(...files: CheckedFile[]): ImportEvidence {
  return { changed: files };
}

const IMPORTER = "apps/factory/src/review/other.ts";

describe("importsDenied", () => {
  it("refuses a planned task that adds an import of a denied module", () => {
    const added = 'import { mergeDecision } from "./report.ts";\n';
    expect(importsDenied(DENIED, evidence(file(IMPORTER, added)))).toEqual({
      merge: false,
      reason: `this planned task adds an import of \`apps/factory/src/review/report.ts\` in \`${IMPORTER}\`, which the repository's policy lists under auto_merge_except["planned-task"], so a person must merge this pull request`,
      final: true,
    });
    // `export … from` names a module too, and a multi-line import is one statement.
    expect(
      importsDenied(
        DENIED,
        evidence(file(IMPORTER, 'export { mergeDecision } from "./report.ts";')),
      ),
    ).toMatchObject({ merge: false, final: true });
    expect(
      importsDenied(
        DENIED,
        evidence(file(IMPORTER, 'import {\n  mergeDecision,\n} from "./report.ts";\n')),
      ),
    ).toMatchObject({ merge: false, final: true });
    // A side-effect import, and TypeScript's `import x = require(…)`.
    expect(importsDenied(DENIED, evidence(file(IMPORTER, 'import "./report.ts";')))).toMatchObject({
      merge: false,
      final: true,
    });
    expect(
      importsDenied(DENIED, evidence(file(IMPORTER, 'import report = require("./report.ts");'))),
    ).toMatchObject({ merge: false, final: true });
  });

  it("refuses a denied module by every path TypeScript resolves the specifier to", () => {
    const directory = policy(["apps/factory/src/review/"]);
    for (const specifier of ["./report", "./report.ts", "./report.js", "../review/report", "."]) {
      const text = `import x from "${specifier}";`;
      expect([specifier, importsDenied(directory, evidence(file(IMPORTER, text)))]).toEqual([
        specifier,
        expect.objectContaining({ merge: false, final: true }),
      ]);
    }
    // A directory's index, and a path from the repository's root.
    expect(
      importsDenied(
        policy(["apps/factory/src/review/index.ts"]),
        evidence(file(IMPORTER, 'import x from "./";')),
      ),
    ).toMatchObject({ merge: false, final: true });
    expect(
      importsDenied(
        policy(["apps/factory/src/review/report.ts"]),
        evidence(file(IMPORTER, 'import x from "/apps/factory/src/review/report.ts";')),
      ),
    ).toMatchObject({ merge: false, final: true });
  });

  it("merges a file that imports nothing the deny-list names", () => {
    // A bare specifier names a package, and a relative one another path.
    for (const text of [
      'import { z } from "zod";',
      'import x from "./imports.ts";',
      'import x from "../build/area.ts";',
      'import type { A } from "node:fs";',
      "const x = import.meta.url;",
      '// import x from "./report.ts";',
      'const text = `import x from "./report.ts"`;',
      "export const x = 1;",
      "export { a };",
    ]) {
      expect([text, importsDenied(DENIED, evidence(file(IMPORTER, text)))]).toEqual([text, null]);
    }
  });

  it("checks only the lines the diff adds", () => {
    const base = 'import x from "./report.ts";\nexport const a = 1;\n';
    // The denied import is already at the base: the diff adds nothing but the second line.
    expect(importsDenied(DENIED, evidence(file(IMPORTER, base, base)))).toBeNull();
    expect(
      importsDenied(DENIED, evidence(file(IMPORTER, `${base}export const b = 2;\n`, base))),
    ).toBeNull();
    // A line added above it moves the import down, and the diff still adds only that line.
    expect(
      importsDenied(DENIED, evidence(file(IMPORTER, `// a comment\n${base}`, base))),
    ).toBeNull();
  });

  it("refuses a dynamic import, an unparseable statement and an unresolvable specifier", () => {
    for (const text of [
      'const m = await import("./report.ts");',
      "const m = import(\n  `./${name}.ts`\n);",
    ]) {
      expect([text, importsDenied(DENIED, evidence(file(IMPORTER, text)))]).toEqual([
        text,
        expect.objectContaining({ merge: false, final: true }),
      ]);
    }
    for (const text of ["import { a }", "export { a } from name;", "import x = foo;"]) {
      expect([text, importsDenied(DENIED, evidence(file(IMPORTER, text)))]).toEqual([
        text,
        expect.objectContaining({ merge: false, final: true }),
      ]);
    }
    for (const text of ['import x from "../../../../../outside.ts";', 'import x from "";']) {
      expect([text, importsDenied(DENIED, evidence(file(IMPORTER, text)))]).toEqual([
        text,
        expect.objectContaining({ merge: false, final: true }),
      ]);
    }
  });

  it("fails closed on a file it could not read, and on evidence it was not given", () => {
    const unread = importsDenied(DENIED, evidence(file(IMPORTER, null)));
    expect(unread).toMatchObject({ merge: false, reason: expect.stringContaining(IMPORTER) });
    expect(unread).not.toHaveProperty("final");
    const missing = importsDenied(DENIED, null);
    expect(missing).toMatchObject({
      merge: false,
      reason: expect.stringContaining('auto_merge_except["planned-task"]'),
    });
    expect(missing).not.toHaveProperty("final");
    // A file the diff only removes, or one the allow list does not admit, is never read.
    expect(importsDenied(DENIED, evidence(file(IMPORTER, null, null, 0)))).toBeNull();
  });

  it("checks nothing, and reads nothing, while the deny-list is empty", () => {
    expect(importsDenied(NO_POLICY, null)).toBeNull();
    expect(
      importsDenied(NO_POLICY, evidence(file(IMPORTER, 'import x from "./report.ts";'))),
    ).toBeNull();
    expect(importCheckedFiles(NO_POLICY, [file(IMPORTER, "")])).toEqual([]);
  });

  it("checks the files auto_merge admits whose diff adds lines", () => {
    const files = [
      file("apps/factory/src/review/a.ts", "", null, 2),
      file("apps/factory/src/review/b.ts", "", null, 0),
    ];
    const narrow = {
      ...DENIED,
      auto_merge: { "triage-fix": [], "bump-deps": [], "planned-task": ["apps/factory/src/"] },
    };
    expect(importCheckedFiles(narrow, files).map((one) => one.path)).toEqual([
      "apps/factory/src/review/a.ts",
    ]);
  });
});

describe("statements", () => {
  it("reads whole statements, with their lines", () => {
    expect(
      statements('import {\n  a,\n  b,\n} from "./x";\nconst y = 1;\nexport * from "./z";'),
    ).toEqual([
      { kind: "specifier", specifier: "./x", from: 1, to: 4 },
      { kind: "specifier", specifier: "./z", from: 6, to: 6 },
    ]);
    expect(statements('import a from "./a"\nimport b from "./b"\n')).toEqual([
      { kind: "specifier", specifier: "./a", from: 1, to: 1 },
      { kind: "specifier", specifier: "./b", from: 2, to: 2 },
    ]);
  });

  it("finds a dynamic import wherever it appears", () => {
    expect(statements('const m = await import("./x");')).toEqual([
      { kind: "dynamic", specifier: "", from: 1, to: 1 },
    ]);
    expect(statements('if (a) {\n  import(\n    "./x",\n  );\n}')).toEqual([
      { kind: "dynamic", specifier: "", from: 2, to: 4 },
    ]);
  });
});

describe("addedLines", () => {
  it("names the lines of the head the base does not have", () => {
    expect([...addedLines(null, "a\nb")]).toEqual([1, 2]);
    expect([...addedLines("a\nb", "a\nb")]).toEqual([]);
    expect([...addedLines("a\nb", "a\nx\nb")]).toEqual([2]);
    expect([...addedLines("a\nb", "x\na\nb")]).toEqual([1]);
    // A change too large to diff counts as adding all of it.
    const base = Array.from({ length: 900 }, (_, i) => `base ${i}`).join("\n");
    const head = Array.from({ length: 900 }, (_, i) => `head ${i}`).join("\n");
    expect(addedLines(base, head).size).toBe(900);
  });
});

describe("resolve", () => {
  it("resolves a relative specifier beside the importing file", () => {
    expect(resolve(IMPORTER, "./a")).toEqual({
      kind: "relative",
      candidates: expect.arrayContaining(["apps/factory/src/review/a.ts"]),
    });
    expect(resolve(IMPORTER, "./a")).toEqual({
      kind: "relative",
      candidates: expect.arrayContaining(["apps/factory/src/review/a/index.ts"]),
    });
    expect(resolve(IMPORTER, "../a/b.js")).toEqual({
      kind: "relative",
      candidates: ["apps/factory/src/a/b.js"],
    });
    expect(resolve(IMPORTER, "/a.ts")).toEqual({ kind: "relative", candidates: ["a.ts"] });
    // Vite's queries name the file without them.
    expect(resolve(IMPORTER, "./a.ts?raw")).toEqual({
      kind: "relative",
      candidates: ["apps/factory/src/review/a.ts"],
    });
  });

  it("names no path for a package, and nothing it cannot resolve", () => {
    expect(resolve(IMPORTER, "zod")).toEqual({ kind: "bare" });
    expect(resolve(IMPORTER, "node:fs")).toEqual({ kind: "bare" });
    expect(resolve(IMPORTER, "../../../../outside.ts")).toEqual({
      kind: "relative",
      candidates: ["outside.ts"],
    });
    expect(resolve(IMPORTER, "../../../../../outside.ts")).toEqual({ kind: "unresolvable" });
    expect(resolve(IMPORTER, "")).toEqual({ kind: "unresolvable" });
  });
});
