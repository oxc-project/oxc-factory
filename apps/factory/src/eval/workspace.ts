/**
 * What the eval's tools and the clone agree on, kept pure so the runner's Node side
 * (`scripts/local.ts`) and its tests share it: where a path the model wrote lands inside the
 * clone, how a command's exit code and output read to the model, what the clone's root is to
 * `validatePlan()`, and the environment a command runs with.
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

/** An entry at a repository's root, as `readdir(..., { withFileTypes: true })` reports it. */
export interface RootEntry {
  name: string;
  isDirectory: boolean;
}

/**
 * `validatePlan()`'s `root` for a clone, from its root entries: every entry but `.git`, sorted,
 * a directory's with a trailing `/` (`src/`), which is how the plan step's `rootNames()` lists
 * the commit's tree (`src/plan/workflow.ts`). The trailing `/` matters: `nearRootName()` only
 * compares a new directory with the existing ones (`entry.endsWith("/")`), so bare directory
 * names would leave that near-miss check off and score plans the factory refuses as valid.
 */
export function rootNames(entries: readonly RootEntry[]): string[] {
  return entries
    .filter((entry) => entry.name !== ".git")
    .map((entry) => (entry.isDirectory ? `${entry.name}/` : entry.name))
    .sort();
}

/** The `PATH` a model's command runs with: the Node.js running the eval, then the system's. */
const COMMAND_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

/**
 * The environment a model's `run_command` runs with: constructed, never the runner's own, so no
 * credential the eval holds (`AI_GATEWAY_ACCOUNT_ID`, `AI_GATEWAY_API_TOKEN`, an Actions secret)
 * reaches the turn — the case's text and clone are untrusted, and the clone's bash has the
 * runner's network. The sandbox gives its commands the same shape (`SANDBOX_ENV` in
 * `src/sandbox-agent.ts`): a fixed PATH with the Node.js that runs the eval first (a login shell
 * may reset PATH from `/etc/profile`), HOME for the caches git and Node.js keep there, and `CI`
 * so installers stay non-interactive.
 */
export function commandEnvironment(nodeDir: string, home: string): Record<string, string> {
  return {
    PATH: nodeDir === "" ? COMMAND_PATH : `${nodeDir}:${COMMAND_PATH}`,
    HOME: home,
    CI: "1",
  };
}
