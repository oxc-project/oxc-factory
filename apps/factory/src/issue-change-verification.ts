import { unsupportedPaths } from "./changes.ts";
import { log } from "./log.ts";
import { inlineCode } from "./markdown.ts";
import type { RepoPolicy } from "./policy.ts";
import { isLinkChange, triageForbidden, type PathChange } from "./protected.ts";
import type { SandboxAgent } from "./sandbox-agent.ts";
import type { FixOutcome } from "./triage/report.ts";

export type VerifyResult = { ok: true } | { ok: false; outcome: FixOutcome };
/**
 * The outcome for a fix that changes paths no triage fix may change (see src/protected.ts and
 * the repository's `.agents/policy.json`), or null if it changes none. A hard rule, independent
 * of the prompt and the skill.
 */
export function forbiddenChange(
  changes: readonly PathChange[],
  policy: RepoPolicy,
  runId: string,
): FixOutcome | null {
  const forbidden = changes.filter(triageForbidden(policy)).map((change) => change.path);
  if (forbidden.length === 0) return null;
  log("protected-change-rejected", { runId, paths: forbidden }, "error");
  return {
    status: "discarded",
    reason: `it changed ${forbidden.map((path) => inlineCode(path)).join(", ")}, which the factory may not touch.`,
  };
}

export const NOT_COMMITTED = "(a submodule, say), which the factory does not commit.";

/** `paths`, and that they are not files: what the factory does not commit. */
function notFiles(paths: readonly string[]): string {
  const list = paths.map((path) => inlineCode(path)).join(", ");
  return paths.length === 1
    ? `${list}, which is not a file or a symbolic link ${NOT_COMMITTED}`
    : `${list}, which are not files or symbolic links ${NOT_COMMITTED}`;
}

/** The outcome for a fix that changed `paths`, which are not files (`unsupportedPaths()`). */
function unsupportedChange(paths: readonly string[], runId: string): FixOutcome | null {
  if (paths.length === 0) return null;
  log("unsupported-change-rejected", { runId, paths }, "error");
  return {
    status: "discarded",
    reason: `it changed ${notFiles(paths)}`,
  };
}

export async function movedHead(
  agent: Pick<SandboxAgent, "headDescendsFrom">,
  headSha: string,
  runId: string,
): Promise<FixOutcome | null> {
  if (await agent.headDescendsFrom(headSha)) return null;
  log("fix-moved-head", { runId, headSha }, "error");
  return {
    status: "discarded",
    reason: `it moved the workspace off ${inlineCode(headSha)}, the commit it was to fix.`,
  };
}

/** Verify the actual workspace, independently of the model's report. */
export async function verifyIssueChange(
  agent: Pick<SandboxAgent, "headDescendsFrom" | "changedPaths" | "verify">,
  done: boolean,
  reason: string,
  policy: RepoPolicy,
  headSha: string,
  runId: string,
): Promise<VerifyResult> {
  if (!done) {
    return {
      ok: false,
      outcome: { status: "not-fixed", reason: reason.trim() || "no reason given." },
    };
  }
  // First, so a diff from another commit is reported as that, not as what it touches.
  const moved = await movedHead(agent, headSha, runId);
  if (moved) return { ok: false, outcome: moved };
  const entries = await agent.changedPaths(headSha);
  const changes = entries.map((entry) => ({
    path: entry.path,
    link: isLinkChange(entry.oldMode, entry.newMode),
  }));
  if (changes.length === 0) {
    return { ok: false, outcome: { status: "discarded", reason: "it changed no files." } };
  }
  // The pull-request step cannot commit these, so a fix that has them is discarded here.
  const unsupported = unsupportedChange(unsupportedPaths(entries), runId);
  if (unsupported) return { ok: false, outcome: unsupported };
  const forbidden = forbiddenChange(changes, policy, runId);
  if (forbidden) return { ok: false, outcome: forbidden };
  const result = await agent.verify();
  log(
    "verify",
    { runId, ok: result.ok, log: result.ok ? undefined : result.log },
    result.ok ? "info" : "warn",
  );
  if (!result.ok) {
    return {
      ok: false,
      outcome: { status: "discarded", reason: "`vp run ready` failed on it in the sandbox." },
    };
  }
  return { ok: true };
}
