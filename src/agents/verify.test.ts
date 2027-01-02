import { expect, it } from "vite-plus/test";
import type { Context } from "../core/agent.ts";
import { item, task } from "../core/fixtures.ts";
import type { Sandbox } from "../core/sandbox.ts";
import { verify } from "./verify.ts";

const check = (id: string, script: string) => ({ id, behavior: "It is good", script });

/** A sandbox whose scripts exit with what `codes` says for the commit that is checked out. */
function context(codes: Record<string, Record<string, number>>, params: object) {
  let at = "base";
  const limits: (number | undefined)[] = [];
  const sandbox = {
    exec: async () => ({ code: 0, out: "" }),
    must: async (argv: string[]) => {
      if (argv.includes("--detach")) at = argv.at(-1)!;
      return "";
    },
    bash: async (script: string, options: { seconds?: number }) => {
      limits.push(options.seconds);
      return { code: codes[script]![at]!, out: "" };
    },
  } as unknown as Sandbox;
  const kept = () => [{ id: "a", late: false, out: "" }];
  const ctx = { params: { base: "base", head: "head", ...params }, sandbox, kept };
  return { ctx: ctx as unknown as Context, limits };
}

it("does not take a check that was stopped for one that fails", async () => {
  const codes = { slow: { base: 124 }, killed: { base: 137 }, bad: { base: 1 }, good: { base: 0 } };
  const { ctx, limits } = context(codes, { mode: "write", item: item({ data: { task } }) });
  const run = (...scripts: string[]) =>
    verify.check!(ctx, { checks: scripts.map((s) => check(s, s)), verdicts: [] }, 0, false);
  expect(await run("bad", "slow")).toContain("Check slow was stopped");
  expect(await run("killed")).toContain("Check killed was stopped");
  expect(await run("bad", "good")).toBeNull();
  expect(await run("good")).toContain("already passes");
  // A build of 20 minutes fits.
  expect(Math.min(...limits.map(Number))).toBe(25 * 60);
});

it("does not take a corrected check that is stopped on the old code for one that fails", async () => {
  const codes = {
    old: { base: 1, head: 1 },
    slow: { base: 124, head: 0 },
    right: { base: 1, head: 0 },
  };
  const data = { task, checks: [check("a", "old")] };
  const { ctx } = context(codes, { mode: "judge", item: item({ data }) });
  const verdicts = [{ id: "a", fault: "check" as const, reason: "It was wrong" }];
  const run = (script: string) =>
    verify.check!(ctx, { checks: [check("a", script)], verdicts }, 0, false);
  expect(await run("slow")).toContain("Check a was stopped");
  expect(await run("right")).toBeNull();
});
