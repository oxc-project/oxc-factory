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

  it("refuses a `.js` specifier that TypeScript resolves to a denied `.ts` file", () => {
    // TypeScript and Vite map `./report.js` to `report.ts`, so the import loads the denied file.
    for (const [specifier, denied] of [
      ["./report.js", "apps/factory/src/review/report.ts"],
      ["./report.jsx", "apps/factory/src/review/report.tsx"],
      ["./report.mjs", "apps/factory/src/review/report.mts"],
      ["./report.cjs", "apps/factory/src/review/report.cts"],
    ] as const) {
      const text = `import x from "${specifier}";`;
      expect([specifier, importsDenied(policy([denied]), evidence(file(IMPORTER, text)))]).toEqual([
        specifier,
        expect.objectContaining({ merge: false, final: true }),
      ]);
    }
    // The reason names the denied file, not the `.js` name the specifier writes.
    expect(
      importsDenied(
        policy(["apps/factory/src/review/report.ts"]),
        evidence(file(IMPORTER, 'import { mergeDecision } from "./report.js";')),
      ),
    ).toMatchObject({
      merge: false,
      final: true,
      reason: expect.stringContaining("`apps/factory/src/review/report.ts`"),
    });
  });

  it("reads a specifier's escapes as JavaScript does", () => {
    // Each of these is `"./report.ts"` to JavaScript, so it loads the denied file.
    for (const specifier of [
      String.raw`./repo\u0072t.ts`,
      String.raw`./repo\x72t.ts`,
      String.raw`./repo\u{72}t.ts`,
      String.raw`./report\u002ets`,
      String.raw`.\u002freport.ts`,
      // A line continuation names nothing, so the two lines are one specifier.
      "./rep\\\nort.ts",
    ]) {
      const text = `import x from "${specifier}";`;
      expect([specifier, importsDenied(DENIED, evidence(file(IMPORTER, text)))]).toEqual([
        specifier,
        expect.objectContaining({ merge: false, final: true }),
      ]);
    }
    // An escape the factory cannot decode leaves the string's value unknown, so it refuses.
    for (const specifier of [
      String.raw`./report.ts\u12`,
      String.raw`./report.ts\xzz`,
      String.raw`./report.ts\8`,
    ]) {
      const text = `import x from "${specifier}";`;
      expect([specifier, importsDenied(DENIED, evidence(file(IMPORTER, text)))]).toEqual([
        specifier,
        expect.objectContaining({ merge: false, final: true }),
      ]);
    }
    // A literal that never closes is not the string JavaScript would read.
    const open = 'import x from "./report.ts';
    expect([open, importsDenied(DENIED, evidence(file(IMPORTER, open)))]).toEqual([
      open,
      expect.objectContaining({ merge: false, final: true }),
    ]);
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
      // A method named `import` names no module.
      'const m = registry.import("./report.ts");',
      'const m = registry?.import("./report.ts");',
      // A regular expression names no module either.
      "const re = /import(\\w*)/g;",
      "const quote = /['\"]/;",
    ]) {
      expect([text, importsDenied(DENIED, evidence(file(IMPORTER, text)))]).toEqual([text, null]);
    }
  });

  it("still reads the imports after a regular expression that holds a quote", () => {
    // Read as a string, `/"` would swallow the import that follows it.
    const hidden = 'const quote = /"/;\nimport x from "./report.ts";\n';
    expect(importsDenied(DENIED, evidence(file(IMPORTER, hidden)))).toMatchObject({
      merge: false,
      final: true,
    });
    const hiddenExport = 'const re = /[\'"]/g;\nexport * from "./report.js";\n';
    expect(importsDenied(DENIED, evidence(file(IMPORTER, hiddenExport)))).toMatchObject({
      merge: false,
      final: true,
    });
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

  it("counts the source's lines past a string's escapes", () => {
    const added = 'import y from "./report.ts";\n';
    for (const above of [
      // A `\n` escape names a line break but spans none.
      'const reason = "first\\nsecond";\n',
      "const reason = 'first\\nsecond';\n",
      // A line continuation spans a line break but names none, with `\n` or `\r\n`.
      'const reason = "first \\\nsecond";\n',
      'const reason = "first \\\r\nsecond";\n',
      // So does one in a template literal.
      "const reason = `first \\\nsecond`;\n",
      // An escape the reader cannot decode still spans only its own characters.
      'const reason = "first \\1 second";\n',
    ]) {
      // The base already holds the string: the diff adds only the import line below it.
      expect(
        importsDenied(DENIED, evidence(file(IMPORTER, `${above}${added}`, above))),
        above,
      ).toMatchObject({ merge: false, final: true });
      // The import already at the base, the diff adds a line below it that imports nothing.
      expect(
        importsDenied(
          DENIED,
          evidence(file(IMPORTER, `${above}${added}export const b = 2;\n`, `${above}${added}`)),
        ),
        above,
      ).toBeNull();
    }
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
    // A property access is not a dynamic import.
    expect(statements('const m = registry.import("./x");')).toEqual([]);
    expect(statements('const m = registry?.import("./x");')).toEqual([]);
  });

  it("skips a regular expression literal", () => {
    // A regex that holds the word `import`, a quote or a brace is not code.
    expect(statements("const re = /import(\\w*)/g;")).toEqual([]);
    expect(statements("const re = /[\"']/;")).toEqual([]);
    expect(statements("if (x) return /a\\/b/.test(y);")).toEqual([]);
    // A `/` that divides is not a regex, and the import after it is still read.
    expect(statements('const half = total / 2;\nimport x from "./x";')).toEqual([
      { kind: "specifier", specifier: "./x", from: 2, to: 2 },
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
    // A specifier written with an extension also names the files TypeScript substitutes for it.
    expect(resolve(IMPORTER, "../a/b.js")).toEqual({
      kind: "relative",
      candidates: [
        "apps/factory/src/a/b.js",
        "apps/factory/src/a/b.ts",
        "apps/factory/src/a/b.tsx",
        "apps/factory/src/a/b.d.ts",
        "apps/factory/src/a/b.jsx",
      ],
    });
    expect(resolve(IMPORTER, "./a.mjs")).toEqual({
      kind: "relative",
      candidates: [
        "apps/factory/src/review/a.mjs",
        "apps/factory/src/review/a.mts",
        "apps/factory/src/review/a.d.mts",
      ],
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
