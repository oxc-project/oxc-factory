import { spawnSync } from "node:child_process";
import { expect, it } from "vite-plus/test";
import type { Context } from "../core/agent.ts";
import { item, task } from "../core/fixtures.ts";
import type { Sandbox } from "../core/sandbox.ts";
import { verify } from "./verify.ts";

const check = (id: string, script: string) => ({ id, behavior: "It is good", script });

/** What a script does on a commit: its exit code, and the minutes it needs. */
type Runs = Record<string, Record<string, [code: number, minutes: number]>>;

/** A sandbox that runs `exit` for each script, and stops those that need too long as `timeout` does. */
function context(runs: Runs, params: object) {
  let at = "base";
  let now = 0;
  const ran: string[] = [];
  const sandbox = {
    exec: async (argv: string[], { seconds = 0 }: { seconds?: number } = {}) => {
      if (argv.includes("-n")) return { code: 0, out: "" };
      const script = argv.at(-1)!;
      ran.push(script);
      const [code, minutes] = runs[script]![at]!;
      now += Math.min(minutes * 60, seconds) * 1000;
      if (minutes * 60 > seconds) return { code: 124, out: "" };
      const { status, stdout } = spawnSync(argv[0]!, [...argv.slice(1, -1), `exit ${code}`]);
      return { code: status!, out: String(stdout) };
    },
    must: async (argv: string[]) => {
      if (argv.includes("--detach")) at = argv.at(-1)!;
      return "";
    },
  } as unknown as Sandbox;
  const kept = () => [{ id: "a", late: false, out: "" }];
  const ctx = { params: { base: "base", head: "head", ...params }, sandbox, kept, keep: () => {} };
  return { ctx: ctx as unknown as Context, now: () => now, ran };
}

it("tells a check that ran out of time from one that fails", async () => {
  const runs: Runs = {
    hangs: { base: [0, 999] },
    builds: { base: [1, 14] },
    bad: { base: [1, 1] },
    good: { base: [0, 1] },
    // Its own `timeout` ran out, or something killed the program.
    own: { base: [124, 1] },
    killed: { base: [137, 1] },
  };
  const { ctx } = context(runs, { mode: "write", item: item({ data: { task } }) });
  const run = (...scripts: string[]) =>
    verify.check!(ctx, { checks: scripts.map((s) => check(s, s)), verdicts: [] }, 0, false);
  expect(await run("bad", "hangs")).toContain("Check hangs ran out of time");
  for (const fails of ["bad", "builds", "own", "killed"])
    expect(await run(fails, "good")).toBeNull();
  expect(await run("good")).toContain("already passes");
});

it("runs every check on a change, however slow the others are, within what a stage allows", async () => {
  const checks = ["1", "2", "3", "4", "5", "6", "7", "8"].map((id) => check(id, id));
  const slow: Runs = Object.fromEntries(checks.map(({ id }) => [id, { base: [0, 14] }] as const));
  const passing = context(slow, { mode: "judge", item: item({ data: { task, checks } }) });
  expect(await verify.gate!(passing.ctx)).toEqual({ checks: [], verdicts: [] });
  expect(passing.ran).toEqual(checks.map(({ id }) => id));
  const hung: Runs = Object.fromEntries(checks.map(({ id }) => [id, { base: [0, 999] }] as const));
  const hanging = context(hung, { mode: "judge", item: item({ data: { task, checks } }) });
  expect(await verify.gate!(hanging.ctx)).toBeNull();
  expect(hanging.ran).toEqual(checks.map(({ id }) => id));
  expect(hanging.now()).toBeLessThan(3 * 60 * 60_000);
});

it("does not take a corrected check that runs out of time on the old code for one that fails", async () => {
  const runs: Runs = {
    old: { base: [1, 1], head: [1, 1] },
    slow: { base: [0, 999], head: [0, 1] },
    right: { base: [1, 1], head: [0, 1] },
  };
  const data = { task, checks: [check("a", "old")] };
  const { ctx } = context(runs, { mode: "judge", item: item({ data }) });
  const verdicts = [{ id: "a", fault: "check" as const, reason: "It was wrong" }];
  const run = (script: string) =>
    verify.check!(ctx, { checks: [check("a", script)], verdicts }, 0, false);
  expect(await run("slow")).toContain("Check a ran out of time");
  expect(await run("right")).toBeNull();
});

it("wants a correction to fail on the old code when the original ran out of time there", async () => {
  const runs: Runs = {
    old: { base: [0, 999], head: [1, 1] },
    always: { base: [0, 1], head: [0, 1] },
  };
  const verdicts = [{ id: "a", fault: "check" as const, reason: "It was wrong" }];
  const run = (kind: "bug" | "chore") => {
    const data = { task: { ...task, kind }, checks: [check("a", "old")] };
    const { ctx } = context(runs, { mode: "judge", item: item({ data }) });
    return verify.check!(ctx, { checks: [check("a", "always")], verdicts }, 0, false);
  };
  expect(await run("bug")).toContain("tests less than before");
  // A chore's check guards what already works, so it passes on both.
  expect(await run("chore")).toBeNull();
});

it("does not run the original of a correction that fails on the old code", async () => {
  const checks = ["a", "b", "c", "d", "e"].map((id) => check(id, `old ${id}`));
  const fixed = checks.map(({ id }) => check(id, `new ${id}`));
  const runs: Runs = {};
  for (const { script } of checks) runs[script] = { base: [1, 14], head: [1, 14] };
  for (const { script } of fixed) runs[script] = { base: [1, 14], head: [0, 14] };
  const { ctx, now, ran } = context(runs, {
    mode: "judge",
    item: item({ data: { task, checks } }),
  });
  const verdicts = checks.map(({ id }) => ({ id, fault: "check" as const, reason: "Wrong" }));
  expect(await verify.check!(ctx, { checks: fixed, verdicts }, 0, false)).toBeNull();
  expect(ran.some((script) => script.startsWith("old"))).toBe(false);
  expect(now()).toBeLessThan(3 * 60 * 60_000);
});
