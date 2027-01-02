/** Reviews one commit of a pull request. A high-risk change gets a second, security-only pass. */
import { defineAgent, untrusted } from "../core/agent.ts";
import { protectedFiles, riskOf, type Risk } from "../core/policy.ts";
import { findingBody, reviewBody } from "../core/render.ts";
import { reviewSchema } from "../core/types.ts";
import skill from "../../skills/review.md?raw";
import { taskText } from "./shared.ts";

interface Size {
  files: string[];
  lines: number;
  risk: Risk;
}

export const review = defineAgent({
  name: "review",
  skill,
  tools: ["run_command", "write_file", "github_get"],
  minutes: 30,
  output: reviewSchema,
  model: (settings) => settings.reviewModel,
  prompt: async (ctx) => {
    const { params } = ctx;
    const hub = await ctx.hub();
    const pull = await hub.pull(params.pull!);
    if (pull.head !== params.head)
      throw new Error("The pull request changed before the review began.");
    const listed = await hub.pullFiles(params.pull!);
    const files = listed.flatMap((f) =>
      f.previous_filename ? [f.filename, f.previous_filename] : [f.filename],
    );
    const lines = listed.reduce((sum, file) => sum + file.changes, 0);
    const guarded = protectedFiles(files, params.config).length > 0;
    const risk = guarded ? "high" : riskOf(files, lines, params.config);
    ctx.keep("size", { files, lines, risk } satisfies Size);
    const { task } = params.item!.data;
    return [
      `Review pull request #${params.pull}. It is checked out. Read the change with \`git diff ${params.base}...HEAD\`. Its risk is ${risk}: ${files.length} files, ${lines} lines.`,
      untrusted(`pull request by ${pull.author}`, `${pull.title}\n\n${pull.body}`),
      task ? `It should do this:\n\n${taskText(task)}` : "",
    ].join("\n\n");
  },
  check: async (ctx, _, round) => {
    if (round > 0 || ctx.kept<Size>("size")?.risk !== "high") return null;
    return "This change is high risk. Read it a second time, only for security: injection, path traversal, unsafe code, secrets, permissions, new dependencies and their install scripts, and code that runs in CI or on a user's machine. Then report again, with every finding of both passes that holds.";
  },
  act: async (ctx, report) => {
    const { params } = ctx;
    const { files, lines, risk } = ctx.kept<Size>("size")!;
    if (!ctx.kept("posted")) {
      await (
        await ctx.hub()
      ).review(
        params.pull!,
        params.head,
        report.findings,
        (inline) => reviewBody(report, risk, inline),
        findingBody,
      );
      ctx.keep("posted", true);
    }
    return { agent: "review", report, head: params.head, files, lines };
  },
});
