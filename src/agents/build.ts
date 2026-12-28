/** Implements one task, or repairs its pull request, and proves the change before pushing it. */
import { defineAgent, type Context } from "../core/agent.ts";
import { neutralize, title } from "../core/markdown.ts";
import { matchesAny, unpushable } from "../core/policy.ts";
import { pullBody } from "../core/render.ts";
import { tail } from "../core/sandbox.ts";
import { buildSchema, type BuildReport } from "../core/types.ts";
import skill from "../../skills/build.md?raw";
import { taskText } from "./shared.ts";

/** What the check measured, for `act` to push and record. */
interface Measured {
  tree: string;
  mergeBase: string;
  files: string[];
  lines: number;
  proven: boolean;
}

async function measure(ctx: Context, report: BuildReport): Promise<Measured | string> {
  const { sandbox, params } = ctx;
  const mergeBase = (
    await sandbox.must(["git", "merge-base", "refs/factory/base", params.head])
  ).trim();
  await sandbox.must(["git", "add", "--all"]);
  const tree = (await sandbox.must(["git", "write-tree"])).trim();
  const changed = async (from: string) =>
    (await sandbox.must(["git", "diff", "--name-only", "-z", "--no-renames", from, tree]))
      .split("\0")
      .filter(Boolean);
  if ((await changed(params.head)).length === 0) return "You changed nothing.";
  const files = await changed(mergeBase);
  const lines = await sandbox.lines(mergeBase);
  if (!report.testCommand) return { tree, mergeBase, files, lines, proven: false };

  const after = await sandbox.bash(report.testCommand, { seconds: 1200 });
  if (after.code !== 0) return `Your testCommand fails with your change:\n${tail(after.out, 4000)}`;
  // Take the change away but keep the tests: they must fail now, or they prove nothing.
  const source = files.filter((file) => !report.testFiles.includes(file));
  for (const file of source) {
    const { code } = await sandbox.exec(["git", "cat-file", "-e", `${mergeBase}:${file}`]);
    await sandbox.must(
      code === 0 ? ["git", "checkout", "--quiet", mergeBase, "--", file] : ["rm", "-f", "--", file],
    );
  }
  const before = await sandbox.bash(report.testCommand, { seconds: 1200 });
  await sandbox.must(["git", "read-tree", "--reset", "-u", tree]);
  await sandbox.must(["git", "clean", "-fdq"]);
  const proven = source.length > 0 && before.code !== 0 && before.code !== 124;
  return { tree, mergeBase, files, lines, proven };
}

export const build = defineAgent({
  name: "build",
  skill,
  tools: ["run_command", "write_file", "edit_file"],
  minutes: 120,
  output: buildSchema,
  model: (settings) => settings.buildModel,
  prompt: async ({ params }) => {
    const { data } = params.item!;
    const context = data.triage?.cause ? `Triage found this cause:\n${data.triage.cause}` : "";
    const text = [taskText(data.task!), context];
    if (params.mode === "repair") {
      text.unshift(
        `Your earlier change for this task is checked out. See it with \`git diff ${params.base}...HEAD\`. It has these problems. Fix them, and keep what already works.`,
        (data.feedback ?? []).join("\n\n"),
        "Your report must describe the whole change, not only this repair.",
      );
    } else {
      text.unshift("Implement this task.");
    }
    return text.join("\n\n");
  },
  check: async (ctx, report, round, last) => {
    if (report.blocked) return null;
    const { params, sandbox } = ctx;
    const { config } = params;
    const task = params.item!.data.task!;
    const full = await sandbox.bash(config.check, { seconds: config.checkMinutes * 60 });
    if (full.code !== 0) {
      return `The repository's own check fails (\`${config.check}\`, exit ${full.code}):\n${tail(full.out, 6000)}`;
    }
    const measured = await measure(ctx, report);
    if (typeof measured === "string") return measured;
    const [forbidden] = unpushable(measured.files);
    if (forbidden) return `You may not change ${forbidden}. Undo it.`;
    ctx.keep("measured", measured);
    if (task.kind === "bug" && !measured.proven && !last) {
      return "This fixes a bug, so it needs a test that fails without the fix. Yours is missing, or it passes on the old code too. Set `testCommand` to run only that test, and list every test and snapshot file in `testFiles`.";
    }
    const outside = measured.files.filter((file) => !matchesAny(task.paths, file));
    ctx.keep("outside", outside);
    if (outside.length > 0 && round === 0) {
      return `These files are outside the planned paths: ${outside.join(", ")}. Undo what the task does not need. If it needs all of them, hand in the same report again.`;
    }
    return null;
  },
  giveUp: (problem) => ({
    agent: "build",
    blocked: `The change never passed its checks. ${problem.slice(0, 1000)}`,
  }),
  act: async (ctx, report) => {
    if (report.blocked) return { agent: "build", blocked: report.blocked };
    const { params, sandbox } = ctx;
    const { item, id, head: parent } = params;
    const { data } = item!;
    const measured = ctx.kept<Measured>("measured")!;
    const hub = await ctx.hub();
    const branch = data.branch ?? `factory/${id}`;
    let head = ctx.kept<string>("pushed");
    if (head === undefined) {
      await sandbox.must(["git", "read-tree", "--reset", "-u", measured.tree]);
      const files = await sandbox.changes(parent);
      const message = `${title(report.title)}\n\n${neutralize(report.summary)}`;
      const pushed = await hub.commit({ branch, parents: [parent], files, message });
      if (pushed === null) throw new Error("The repository's level no longer allows a push.");
      head = pushed;
      ctx.keep("pushed", head);
    }
    const body = pullBody({
      issue: item!.number || null,
      report,
      checks: data.checks ?? [],
      proven: measured.proven,
      outside: ctx.kept<string[]>("outside") ?? [],
    });
    const pr =
      data.pr ??
      (await hub.openPull({ branch, base: params.branch, title: title(report.title), body }));
    if (pr === null) throw new Error("The repository's level no longer allows a pull request.");
    const { proven, files, lines } = measured;
    return { agent: "build", report, pr, branch, head, proven, files, lines };
  },
});
