/**
 * What the eval's tools and the clone agree on, kept pure so the runner's Node side
 * (`scripts/local.ts`) and its tests share it: where a path the model wrote lands inside the
 * clone, and how a command's exit code and output read to the model.
 *
 * The clone stands in for the sandbox: the prompt tells the model the repository is at
 * `/workspace`, so a path under `/workspace`, or a relative one, is the clone's, and anything
 * else is refused, as the sandbox refuses it.
 */
import { MAX_OUTPUT_CHARS, WORKSPACE, truncateTail } from "../tools.ts";

/** The path `input` names inside the clone at `root`. Throws for a path outside `/workspace`. */
export function clonePath(root: string, input: string): string {
  const inside =
    input === WORKSPACE
      ? ""
      : input.startsWith(`${WORKSPACE}/`)
        ? input.slice(WORKSPACE.length + 1)
        : input.startsWith("/")
          ? null
          : input;
  if (inside === null) throw new Error(`Path "${input}" is outside ${WORKSPACE}`);
  const target = segments(root, inside);
  if (target !== root && !target.startsWith(`${root}/`)) {
    throw new Error(`Path "${input}" is outside ${WORKSPACE}`);
  }
  return target;
}

/**
 * `path` with `.` and `..` segments applied, joined to `root`. Resolving by hand, not with
 * `node:path`, keeps this module pure: the eval's tests run in the app's typecheck, which has no
 * Node types.
 */
function segments(root: string, path: string): string {
  const parts = root.split("/").filter((part) => part !== "");
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `/${parts.join("/")}`;
}

/** A command's exit code and output, as the sandbox's `run_command` answers the model. */
export function commandResult(exitCode: number | string, stdout: string, stderr: string): string {
  const parts = [`Exit code: ${exitCode}`];
  if (stdout !== "") parts.push("stdout:", truncateTail(stdout, MAX_OUTPUT_CHARS));
  if (stderr !== "") parts.push("stderr:", truncateTail(stderr, MAX_OUTPUT_CHARS));
  return parts.join("\n");
}
