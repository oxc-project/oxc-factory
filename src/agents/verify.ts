/**
 * The judge. Before the build it writes acceptance checks from the task alone; the builder never
 * sees them. After the build it runs them on the change, and only asks a model about the ones that
 * fail: is the change wrong, or the check?
 */
import { defineAgent, type Context } from "../core/agent.ts";
import { tail } from "../core/sandbox.ts";
import { verifySchema, type Check } from "../core/types.ts";
import skill from "../../skills/verify.md?raw";
import { taskText } from "./shared.ts";

/** A chore changes nothing a user sees, so there is little to check beyond the project's own tests. */
const MAX_CHORE_CHECKS = 2;

/** As long as a command the agent runs itself may take, so that a slow build fits. */
const CHECK_MINUTES = 25;
/** For all checks together. Judging a correction runs them three times in a stage of three hours. */
const ALL_MINUTES = 50;

interface Failure {
  id: string;
  /** A time limit stopped it, so what it tests was never seen. */
  late: boolean;
  out: string;
}

/** Runs each check on a clean checkout of what is there now, so one cannot help the next. */
async function failing({ sandbox }: Context, checks: readonly Check[]): Promise<Failure[]> {
  const failures: Failure[] = [];
  const clean = async () => {
    await sandbox.must(["git", "reset", "--quiet", "--hard"]);
    await sandbox.must(["git", "clean", "-fdq"]);
  };
  await clean();
  const end = Date.now() + ALL_MINUTES * 60_000;
  for (const { id, script } of checks) {
    const start = Date.now();
    const seconds = Math.min(CHECK_MINUTES * 60, Math.floor((end - start) / 1000));
    if (seconds < 1) {
      failures.push({
        id,
        late: true,
        out: "It did not run: the checks before it took all the time.",
      });
      continue;
    }
    const { code, out } = await sandbox.bash(script, { seconds });
    // `timeout` exits 124, or 137 when it had to kill. A script may exit so too, but sooner. The
    // container has its own clock, so a second is left for the difference.
    const late = (code === 124 || code === 137) && Date.now() - start >= (seconds - 1) * 1000;
    const exit = `exit ${code}${late ? `, stopped after ${seconds} seconds` : ""}`;
    if (code !== 0) failures.push({ id, late, out: `${exit}\n${tail(out, 3000)}` });
    await clean();
  }
  return failures;
}

/** A check that ran out of time shows nothing about the code, so it must not count as one that failed. */
function stopped(failures: readonly Failure[]): string | null {
  const late = failures.find((failure) => failure.late);
  if (!late) return null;
  return `Check ${late.id} ran out of time on the old code, so it shows nothing. A check, with what it builds, must finish within ${CHECK_MINUTES} minutes, and all of them within ${ALL_MINUTES}. Build less, or write fewer checks. If the program itself may hang, run it under its own short \`timeout\`.\n${late.out}`;
}

/** What is wrong with checks that should tell the old code from the new. */
async function useless(ctx: Context, checks: readonly Check[]): Promise<string | null> {
  const kind = ctx.params.item!.data.task!.kind;
  if (kind === "chore" && checks.length > MAX_CHORE_CHECKS) {
    return `A chore gets at most ${MAX_CHORE_CHECKS} checks. Keep the ones that say most about this task, and do not write new ones.`;
  }
  for (const { id, script } of checks) {
    const { code, out } = await ctx.sandbox.exec(["bash", "-n", "-c", script]);
    if (code !== 0) return `Check ${id} is not valid bash: ${tail(out, 500)}`;
  }
  if (kind === "chore") return null;
  if (checks.length === 0) return "Write at least one check.";
  const failures = await failing(ctx, checks);
  const late = stopped(failures);
  if (late) return late;
  if (failures.length > 0) return null;
  return "Every check already passes on the code as it is, so none shows whether the task is done. At least one must fail now and pass once the task is done.";
}

export const verify = defineAgent({
  name: "verify",
  skill,
  tools: ["run_command", "write_file"],
  // Room for a slow build: a check of a compiled project needs one.
  minutes: 30,
  output: verifySchema,
  // Never the builder's model: it would share the builder's blind spots.
  model: (settings) => settings.reviewModel,
  gate: async (ctx) => {
    if (ctx.params.mode !== "judge") return null;
    const failures = await failing(ctx, ctx.params.item!.data.checks ?? []);
    ctx.keep("failures", failures);
    return failures.length === 0 ? { checks: [], verdicts: [] } : null;
  },
  prompt: async (ctx) => {
    const { item, mode, base } = ctx.params;
    const { task, checks = [] } = item!.data;
    if (mode === "write") {
      return `Write the acceptance checks for this task, which nobody has started. The checkout is the code as it is now. Leave \`verdicts\` empty.\n\nThe builder and CI already run \`${ctx.params.config.check}\`. Do not run it to see whether it passes, and do not make a check of that. Run it only if it is also how the program your checks need is built.\n\n${taskText(task!)}`;
    }
    const failures = ctx.kept<Failure[]>("failures") ?? [];
    return [
      `A change for this task is checked out. Its base is ${base}; read it with \`git diff ${base}...HEAD\`. These checks fail on it. For each, give a verdict: is the change wrong, or the check?`,
      taskText(task!),
      ...failures.map(({ id, out }) => {
        const { behavior, script } = checks.find((check) => check.id === id)!;
        return `## ${id}: ${behavior}\n\n${script}\n\nIt printed:\n${out}`;
      }),
      "If a check is wrong, put its corrected version in `checks` under the same id. It must still test the same behavior, fail on the base and pass on this change. Leave correct checks out.",
      ...(failures.some((failure) => failure.late)
        ? [
            "Some checks ran out of time. Find out whether the change hangs or the check is slow. If one that did not run passes when you run it, call the check wrong and hand it in unchanged: it is then run again.",
          ]
        : []),
    ].join("\n\n");
  },
  check: async (ctx, report) => {
    if (ctx.params.mode === "write") {
      const ids = new Set(report.checks.map((check) => check.id));
      if (ids.size !== report.checks.length) return "Each check needs its own id.";
      return useless(ctx, report.checks);
    }
    const failures = ctx.kept<Failure[]>("failures") ?? [];
    const missing = failures.find(({ id }) => !report.verdicts.some((v) => v.id === id));
    if (missing) return `Give a verdict on ${missing.id}.`;
    const wrong = report.verdicts.filter((v) => v.fault === "check").map((v) => v.id);
    const fixed = report.checks.filter((check) => wrong.includes(check.id));
    if (fixed.length < wrong.length)
      return "Give a corrected version of every check you found wrong.";
    if (fixed.length === 0) return null;
    const { sandbox, params } = ctx;
    const go = (sha: string) =>
      sandbox.must(["git", "checkout", "--quiet", "--force", "--detach", sha]);
    // An earlier try may have died while the old code was checked out.
    await go(params.head);
    const [still] = await failing(ctx, fixed);
    if (still) return `The corrected check ${still.id} still fails on this change:\n${still.out}`;
    // A corrected check must still tell the old code from the new, if the original did.
    const old = (params.item!.data.checks ?? []).filter((check) => wrong.includes(check.id));
    await go(params.base);
    const told = (await failing(ctx, old)).filter((failure) => !failure.late);
    const tells = await failing(ctx, fixed);
    await go(params.head);
    const late = stopped(tells);
    if (late) return late;
    const lost = told.find(({ id }) => !tells.some((failure) => failure.id === id));
    if (lost)
      return `The corrected check ${lost.id} passes on the old code too, so it tests less than before.`;
    return null;
  },
  act: async ({ params }, report) => {
    if (params.mode === "write") return { agent: "verify", mode: "write", checks: report.checks };
    const old = params.item!.data.checks ?? [];
    const blamed = report.verdicts.filter((verdict) => verdict.fault === "change");
    const wrong = new Set(report.verdicts.filter((v) => v.fault === "check").map((v) => v.id));
    return {
      agent: "verify",
      mode: "judge",
      head: params.head,
      checks: old.map((c) => (wrong.has(c.id) ? report.checks.find((n) => n.id === c.id)! : c)),
      // The builder learns which behavior is wrong, never how it is tested.
      failed: blamed.map(({ id }) => old.find((check) => check.id === id)?.behavior ?? id),
    };
  },
});
