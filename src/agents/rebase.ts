/**
 * Brings a pull request up to date with a merge commit, never a force-push. A merge without
 * conflicts needs no model.
 */
import { defineAgent } from "../core/agent.ts";
import { unpushable } from "../core/policy.ts";
import { tail } from "../core/sandbox.ts";
import { rebaseSchema } from "../core/types.ts";
import skill from "../../skills/rebase.md?raw";

const CONFLICTED = ["git", "diff", "--name-only", "-z", "--diff-filter=U"];
const list = (text: string) => text.split("\0").filter(Boolean);

export const rebase = defineAgent({
  name: "rebase",
  skill,
  tools: ["run_command", "write_file", "edit_file"],
  minutes: 60,
  output: rebaseSchema,
  model: (settings) => settings.buildModel,
  gate: async (ctx) => {
    const { sandbox } = ctx;
    await sandbox.exec(["git", "merge", "--no-commit", "--no-ff", "refs/factory/base"]);
    const files = list(await sandbox.must(CONFLICTED));
    ctx.keep("conflicted", files);
    const [forbidden] = unpushable(files);
    if (forbidden) throw new Error(`${forbidden} conflicts, and only a person may change it.`);
    if (files.length > 0) return null;
    await sandbox.must(["git", "add", "--all"]);
    ctx.keep("tree", (await sandbox.must(["git", "write-tree"])).trim());
    return { summary: "Merged without conflicts." };
  },
  prompt: async ({ params, kept }) =>
    [
      `Pull request #${params.pull} conflicts with ${params.branch}. A merge of refs/factory/base into it is in progress. Resolve these files:`,
      (kept<string[]>("conflicted") ?? []).map((file) => `- ${file}`).join("\n"),
      "Do not commit.",
    ].join("\n\n"),
  check: async (ctx) => {
    const { sandbox, params } = ctx;
    const conflicted = ctx.kept<string[]>("conflicted") ?? [];
    const marked = await sandbox.exec(["git", "grep", "-lE", "^(<{7}|>{7}) ", "--", ...conflicted]);
    if (marked.code === 0) return `Conflict markers are left in:\n${marked.out}`;
    const { check, checkMinutes } = params.config;
    const full = await sandbox.bash(check, { seconds: checkMinutes * 60 });
    if (full.code !== 0) return `\`${check}\` fails after your merge:\n${tail(full.out, 6000)}`;
    await sandbox.must(["git", "add", "--all"]);
    // Everything the default branch did not touch must stay as the pull request had it.
    const allowed = new Set([
      ...conflicted,
      ...list(
        await sandbox.must([
          "git",
          "diff",
          "--name-only",
          "-z",
          "--no-renames",
          `${params.head}...refs/factory/base`,
        ]),
      ),
    ]);
    const files = list(
      await sandbox.must([
        "git",
        "diff",
        "--cached",
        "--name-only",
        "-z",
        "--no-renames",
        params.head,
      ]),
    );
    const extra = files.filter((file) => !allowed.has(file) && !/(^|\/)[^/]*lock[^/]*$/.test(file));
    if (extra.length > 0)
      return `The merge does not need changes to ${extra.join(", ")}. Undo them.`;
    ctx.keep("tree", (await sandbox.must(["git", "write-tree"])).trim());
    return null;
  },
  act: async (ctx, report) => {
    const { params, sandbox } = ctx;
    const tree = ctx.kept<string>("tree")!;
    const hub = await ctx.hub();
    let head = ctx.kept<string>("pushed");
    await sandbox.must(["git", "read-tree", "--reset", "-u", tree]);
    if (head === undefined) {
      const pull = await hub.pull(params.pull!);
      if (pull.fork) throw new Error("The factory cannot push to a fork.");
      const message = `Merge ${params.branch} into ${pull.branch}`;
      const parents = [params.head, params.base];
      const files = await sandbox.changes(params.head);
      const pushed = await hub.commit({ branch: pull.branch, parents, files, message });
      if (pushed === null) throw new Error("The repository's level no longer allows a push.");
      head = pushed;
      ctx.keep("pushed", head);
      ctx.note(report.summary);
    }
    const names = await sandbox.must([
      "git",
      "diff",
      "--cached",
      "--name-only",
      "-z",
      "--no-renames",
      params.base,
    ]);
    return { agent: "rebase", head, files: list(names), lines: await sandbox.lines(params.base) };
  },
});
