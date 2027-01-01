/** The agents' git work, on real repositories. */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import type { Context, RunParams } from "../core/agent.ts";
import { config, item, task } from "../core/fixtures.ts";
import { Sandbox } from "../core/sandbox.ts";
import { build } from "./build.ts";
import { rebase } from "./rebase.ts";
import { verify } from "./verify.ts";

let dir: string;
const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
};
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: dir, env, encoding: "utf8" }).trim();
const write = (path: string, text: string) => writeFileSync(join(dir, path), text);
const read = (path: string) => readFileSync(join(dir, path), "utf8");
const commit = (files: Record<string, string>) => {
  for (const [path, text] of Object.entries(files)) write(path, text);
  git("add", "--all");
  git("commit", "-qm", "x");
  return git("rev-parse", "HEAD");
};

/** A container that runs its commands here. `timeout` is not on every machine, so it is dropped. */
const container = {
  running: true,
  exec: async (argv: string[]) => {
    const { status, stdout, stderr } = spawnSync(argv[3]!, argv.slice(4), { cwd: dir, env });
    return {
      output: async () => ({ exitCode: status ?? 1, stdout: Buffer.concat([stdout, stderr]) }),
    };
  },
} as unknown as Container;

function context(params: Partial<RunParams>) {
  const kept = new Map<string, unknown>();
  const pushed: { files: { path: string }[]; parents: string[]; inherited?: Set<string> }[] = [];
  const hub = {
    pull: async () => ({ fork: false, branch: "topic", base: "main" }),
    commit: async (input: (typeof pushed)[number]) => (pushed.push(input), "new"),
    openPull: async () => 7,
  };
  const ctx = {
    params: {
      branch: "main",
      pull: 7,
      config: { ...config, check: "true" },
      mode: "implement",
      id: "run",
      ...params,
    },
    sandbox: new Sandbox(container, null as never),
    hub: async () => hub,
    keep: (key: string, value: unknown) => void kept.set(key, value),
    kept: (key: string) => kept.get(key),
    note: () => {},
  } as unknown as Context;
  return { ctx, pushed };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "factory-git-"));
  git("init", "-qb", "main");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("rebase", () => {
  /** Both sides change `a`; the default branch also changes `b`. */
  function conflict(theirs = "topic\n") {
    const start = commit({ a: "one\n", b: "old\n" });
    git("checkout", "-qb", "topic");
    const head = commit({ a: theirs, c: "new\n" });
    git("checkout", "-q", "main");
    const base = commit({ a: theirs === "one\n" ? "one\n" : "main\n", b: "fixed\n" });
    git("update-ref", "refs/factory/base", base);
    git("checkout", "-q", "--detach", head);
    return { start, head, base };
  }
  const report = { summary: "Kept both." };

  it("commits a merge without conflicts, with everything from both sides", async () => {
    const { head, base } = conflict("one\n");
    const { ctx, pushed } = context({ head, base });
    write("b", "dirt a refresh left\n");
    expect(await rebase.gate!(ctx)).not.toBeNull();
    const outcome = await rebase.act(ctx, report);
    expect(pushed).toMatchObject([{ parents: [head, base], files: [{ path: "b" }] }]);
    expect(outcome).toMatchObject({ files: ["c"] });
  });
  it("accepts a resolution, and nothing else that differs from a plain merge", async () => {
    const { head, base } = conflict();
    const { ctx, pushed } = context({ head, base });
    expect(await rebase.gate!(ctx)).toBeNull();
    expect(await rebase.check!(ctx, report, 0, false)).toContain("markers");
    write("a", "both\n");
    write("b", "old\n");
    expect(await rebase.check!(ctx, report, 0, false)).toContain("differ from a plain merge: b");
    write("b", "fixed\n");
    expect(await rebase.check!(ctx, report, 0, false)).toBeNull();
    write("late", "written after the check\n");
    await rebase.act(ctx, report);
    expect(pushed[0]!.files.map((file) => file.path)).toEqual(["a", "b"]);
    expect([...pushed[0]!.inherited!]).toEqual(["b"]);
  });
  it("notices an aborted merge, which would undo the default branch", async () => {
    const { head, base } = conflict();
    const { ctx } = context({ head, base });
    await rebase.gate!(ctx);
    git("merge", "--abort");
    expect(await rebase.check!(ctx, report, 0, false)).toContain("b");
  });
  it("fails when there is nothing to merge, and can run twice", async () => {
    const { head, base } = conflict();
    const { ctx } = context({ head, base });
    await rebase.gate!(ctx);
    expect(await rebase.gate!(ctx)).toBeNull();
    git("update-ref", "refs/factory/base", head);
    await expect(rebase.gate!(ctx)).rejects.toThrow("did not start");
  });
});

describe("build", () => {
  const report = {
    title: "Fix",
    summary: "s",
    testCommand: "sh test",
    testFiles: ["test"],
    blocked: "",
  };
  function start(kind: "bug" | "chore" = "bug") {
    const head = commit({ code: "bad\n" });
    git("update-ref", "refs/factory/base", head);
    write("code", "good\n");
    write("test", "grep good code\n");
    const work = { ...task, kind, paths: ["code", "test"] };
    return context({ head, base: head, item: item({ data: { task: work } }) });
  }

  it("proves a fix both ways and puts it back", async () => {
    const { ctx, pushed } = start();
    expect(await build.check!(ctx, report, 0, false)).toBeNull();
    expect(read("code")).toBe("good\n");
    write("late", "written after the check\n");
    expect(await build.act(ctx, report)).toMatchObject({ proven: true, files: ["code", "test"] });
    expect(pushed[0]!.files.map((file) => file.path)).toEqual(["code", "test"]);
  });
  it("asks for a test that fails without the fix", async () => {
    const { ctx } = start();
    write("test", "true\n");
    expect(await build.check!(ctx, report, 0, false)).toContain("fails without the fix");
  });
  it("restores the change when the check died while it was taken away", async () => {
    const { ctx } = start("chore");
    const run = ctx.sandbox.bash.bind(ctx.sandbox);
    let calls = 0;
    ctx.sandbox.bash = async (...args) => {
      // The repository's check, the test with the change, then the test without it.
      if (++calls === 3) throw new Error("The sandbox call was lost");
      return run(...args);
    };
    await expect(build.check!(ctx, report, 0, false)).rejects.toThrow("lost");
    expect(read("code")).toBe("bad\n");
    expect(await build.check!(ctx, report, 0, false)).toBeNull();
    expect(await build.act(ctx, report)).toMatchObject({ files: ["code", "test"] });
  });
});

it("verify holds a chore to two checks", async () => {
  commit({ code: "bad\n" });
  const chore = { ...task, kind: "chore" as const };
  const { ctx } = context({ mode: "write", item: item({ data: { task: chore } }) });
  const checks = ["a", "b", "c"].map((id) => ({ id, behavior: "It is good", script: "true" }));
  const report = { checks, verdicts: [] };
  expect(await verify.check!(ctx, report, 0, false)).toContain("at most 2");
  expect(await verify.check!(ctx, { ...report, checks: checks.slice(1) }, 0, false)).toBeNull();
});

it("verify tries a corrected check on the change, even after dying on the old code", async () => {
  const base = commit({ code: "bad\n" });
  const head = commit({ code: "good\n" });
  git("checkout", "-q", "--detach", base);
  const check = { id: "a", behavior: "It is good", script: "grep better code" };
  const { ctx } = context({
    mode: "judge",
    base,
    head,
    item: item({ data: { task, checks: [check] } }),
  });
  const report = {
    checks: [{ ...check, script: "grep good code" }],
    verdicts: [{ id: "a", fault: "check" as const, evidence: "Wrong word" }],
  };
  expect(await verify.check!(ctx, report, 0, false)).toBeNull();
  expect(git("rev-parse", "HEAD")).toBe(head);
});
