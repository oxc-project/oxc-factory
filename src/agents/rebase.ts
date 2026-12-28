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
const BASE = "refs/factory/base";
/** A lockfile is generated again after a merge. */
const LOCKFILE = /(^|\/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock|Cargo\.lock)$/;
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
    // Only a merge that really happened may be committed as one. Anything less would tell git
    // that the default branch is in, and quietly undo it.
    await sandbox.must(["git", "reset", "--quiet", "--hard", ctx.params.head]);
    await sandbox.must(["git", "clean", "-fdq"]);
    const { code, out } = await sandbox.exec(["git", "merge", "--no-commit", "--no-ff", BASE]);
    const files = list(await sandbox.must(CONFLICTED));
    const started = await sandbox.exec(["git", "rev-parse", "--verify", "--quiet", "MERGE_HEAD"]);
    if (started.code !== 0 || (code !== 0 && files.length === 0)) {
      throw new Error(`The merge did not start: ${tail(out, 500)}`);
    }
    ctx.keep("conflicted", files);
    const [forbidden] = unpushable(files);
    if (forbidden) throw new Error(`${forbidden} conflicts, and only a person may change it.`);
    if (files.length > 0) return null;
    ctx.keep("tree", await sandbox.record());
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
    // Outside the conflicts the result must be git's own merge, in both directions: nothing the
    // pull request or the default branch did may be missing, and nothing may be added.
    const merged = await sandbox.exec(["git", "merge-tree", "--write-tree", params.head, BASE]);
    const [expected = ""] = merged.out.split("\n");
    if (merged.code > 1 || !/^[0-9a-f]{40,64}$/.test(expected)) {
      throw new Error(`git merge-tree failed: ${tail(merged.out, 500)}`);
    }
    const tree = await sandbox.record();
    const strayed = (await sandbox.names(expected, tree)).filter(
      (file) => !conflicted.includes(file) && !LOCKFILE.test(file),
    );
    if (strayed.length > 0) {
      return `Outside the conflicts, these differ from a plain merge: ${strayed.join(", ")}. Restore each with \`git checkout ${expected} -- <file>\`, or delete it if it is not in that tree.`;
    }
    ctx.keep("tree", tree);
    return null;
  },
  act: async (ctx, report) => {
    const { params, sandbox } = ctx;
    const tree = ctx.kept<string>("tree")!;
    const hub = await ctx.hub();
    let head = ctx.kept<string>("pushed");
    const own = await sandbox.names(params.base, tree);
    if (head === undefined) {
      const pull = await hub.pull(params.pull!);
      if (pull.fork) throw new Error("The factory cannot push to a fork.");
      if (pull.base !== params.branch) throw new Error(`It now targets ${pull.base}.`);
      const files = await sandbox.changes(params.head, tree);
      const pushed = await hub.commit({
        branch: pull.branch,
        parents: [params.head, params.base],
        files,
        message: `Merge ${params.branch} into ${pull.branch}`,
        inherited: new Set(files.map((file) => file.path).filter((path) => !own.includes(path))),
      });
      if (pushed === null) throw new Error("The repository's level no longer allows a push.");
      head = pushed;
      ctx.keep("pushed", head);
      ctx.note(report.summary);
    }
    return { agent: "rebase", head, files: own, lines: await sandbox.lines(params.base, tree) };
  },
});
