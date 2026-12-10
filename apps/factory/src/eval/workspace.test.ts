import { describe, expect, it } from "vite-plus/test";
import { MAX_OUTPUT_CHARS } from "../tools.ts";
import { clonePath, commandResult } from "./workspace.ts";

describe("clonePath", () => {
  it("resolves a relative path inside the clone", () => {
    expect(clonePath("/tmp/clone", "src/a.ts")).toBe("/tmp/clone/src/a.ts");
  });

  it("resolves a path under /workspace, where the prompt says the repository is", () => {
    expect(clonePath("/tmp/clone", "/workspace/src/a.ts")).toBe("/tmp/clone/src/a.ts");
    expect(clonePath("/tmp/clone", "/workspace")).toBe("/tmp/clone");
  });

  it("applies . and .. segments", () => {
    expect(clonePath("/tmp/clone", "./src/./a.ts")).toBe("/tmp/clone/src/a.ts");
    expect(clonePath("/tmp/clone", "src/../package.json")).toBe("/tmp/clone/package.json");
  });

  it("refuses a path outside /workspace", () => {
    expect(() => clonePath("/tmp/clone", "/etc/passwd")).toThrow('Path "/etc/passwd" is outside');
    expect(() => clonePath("/tmp/clone", "../../outside.ts")).toThrow("is outside /workspace");
  });
});

describe("commandResult", () => {
  it("shows the exit code and what the command wrote", () => {
    expect(commandResult(0, "a\n", "")).toBe("Exit code: 0\nstdout:\na\n");
    expect(commandResult(3, "", "bad\n")).toBe("Exit code: 3\nstderr:\nbad\n");
    expect(commandResult("timed out after 5 seconds", "", "")).toBe(
      "Exit code: timed out after 5 seconds",
    );
  });

  it("keeps the tail of long output, where errors usually are", () => {
    const output = "x".repeat(MAX_OUTPUT_CHARS + 20);
    const result = commandResult(1, output, "");
    expect(result.length).toBeLessThan(MAX_OUTPUT_CHARS + 100);
    expect(result).toContain("earlier characters truncated");
    expect(result.endsWith("x")).toBe(true);
  });
});
