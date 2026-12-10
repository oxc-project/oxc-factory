/**
 * The eval's Node side: the clone a case runs on, the tools the model's calls run in it, and what
 * the runner reads from it. The eval runs in Node, on an Actions runner, with no container, so
 * this is the only part of the eval that touches the machine — the app's typecheck has the
 * Workers' types and not Node's (`apps/factory/tsconfig.json`), which is why it lives here.
 *
 * The commands run with `bash -lc` in the clone, with a constructed minimal environment and never
 * the runner's (`commandEnvironment()`), so no credential the eval holds reaches the turn; files
 * are written inside it, and `fetch_url` keeps the factory's allowlist
 * (`assertFetchAllowed()`) and truncation, so a model meets the same tools and limits it meets in
 * the sandbox.
 */
import { execFile } from "node:child_process";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { CaseFile } from "../src/eval/case.ts";
import type { EvalTools } from "../src/eval/harness.ts";
import type { RunReport } from "../src/eval/run.ts";
import { renderRun, renderRunJson } from "../src/eval/run.ts";
import { COMMAND_TIMEOUT_S } from "../src/eval/tools.ts";
import { clonePath, commandEnvironment, commandResult, rootNames } from "../src/eval/workspace.ts";
import { SKILL_PATH } from "../src/plan/prompt.ts";
import { NO_POLICY, POLICY_PATH, type ParsedPolicy, parsePolicy } from "../src/policy.ts";
import { assertFetchAllowed, truncateHead } from "../src/tools.ts";

const execFileAsync = promisify(execFile);

/** The largest output a command's buffer keeps; its result is cut to `MAX_OUTPUT_CHARS`. */
const MAX_BUFFER = 16 * 1024 * 1024;

/** What a tool needs of the network, so a test runs it without one. */
export interface LocalToolOptions {
  /** The `fetch` a `fetch_url` call uses; the global one when absent. */
  fetch?: typeof fetch;
}

/** The tools a turn's model calls, run against the clone at `root`. */
export function localTools(root: string, options: LocalToolOptions = {}): EvalTools {
  const fetchImpl = options.fetch ?? fetch;
  const env = commandEnvironment(dirname(process.execPath), homedir());
  return {
    async runCommand(command, timeoutSeconds) {
      const seconds = timeoutSeconds ?? COMMAND_TIMEOUT_S;
      try {
        const { stdout, stderr } = await execFileAsync("bash", ["-lc", command], {
          cwd: root,
          env,
          timeout: seconds * 1000,
          maxBuffer: MAX_BUFFER,
          killSignal: "SIGKILL",
        });
        return commandResult(0, stdout, stderr);
      } catch (error) {
        const failure = error as {
          code?: number | string;
          killed?: boolean;
          stdout?: string;
          stderr?: string;
        };
        const code = failure.killed ? `timed out after ${seconds} seconds` : (failure.code ?? 1);
        return commandResult(code, failure.stdout ?? "", failure.stderr ?? "");
      }
    },

    async writeFile(path, content) {
      const target = clonePath(root, path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content, "utf8");
      return `Wrote ${target}`;
    },

    async fetchUrl(url) {
      const parsed = assertFetchAllowed(url);
      const response = await fetchImpl(parsed, {
        headers: {
          "User-Agent": "oxc-factory",
          Accept: "text/markdown, text/plain, application/json, text/html",
        },
      });
      return `HTTP ${response.status}\n${truncateHead(await response.text())}`;
    },
  };
}

/** The URL a case's repository is cloned from: its public repository, over https. */
export function repoUrl(repo: string): string {
  return `https://github.com/${repo}.git`;
}

/** The commit the factory itself is at: the prompts, checks, scorers and harness a run measured. */
export async function factoryCommit(root: string): Promise<string> {
  const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: root });
  return stdout.trim();
}

/**
 * Clones `url` into `dir` and checks it out at `commit`. The clone is the model's `/workspace`:
 * its tools run there, and nothing outside it is touched. A full clone, because a case's commit
 * is older than the default branch's head and may be reachable from no branch.
 */
export async function cloneAt(url: string, commit: string, dir: string): Promise<void> {
  await execFileAsync("git", ["clone", "--quiet", "--no-hardlinks", url, dir], {
    maxBuffer: MAX_BUFFER,
  });
  await execFileAsync("git", ["checkout", "--quiet", "--detach", commit], { cwd: dir });
}

/** The case files in `dir`, sorted by name, as `loadCases()` takes them. */
export async function readCaseFiles(dir: string): Promise<CaseFile[]> {
  const names = (await readdir(dir)).filter((name) => name.endsWith(".json")).sort();
  return Promise.all(
    names.map(async (name) => ({ name, text: await readFile(join(dir, name), "utf8") })),
  );
}

/** The policy at the case's commit, or `NO_POLICY` when the repository has no policy file. */
export async function readPolicy(root: string): Promise<ParsedPolicy> {
  try {
    return parsePolicy(await readFile(join(root, POLICY_PATH), "utf8"));
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return { ok: true, policy: NO_POLICY };
    throw error;
  }
}

/**
 * The names at the clone's root, as `validatePlan()`'s `root` reads them: every entry but `.git`,
 * a directory's with a trailing `/` (`rootNames()`), as the plan step lists the commit's tree.
 */
export async function readRootNames(root: string): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true });
  return rootNames(
    entries.map((entry) => ({ name: entry.name, isDirectory: entry.isDirectory() })),
  );
}

/** The repository's plan skill at the case's commit, as the plan prompt shows it. */
export async function readPlanSkill(root: string): Promise<string> {
  try {
    return await readFile(join(root, SKILL_PATH), "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return "";
    throw error;
  }
}

/** Writes the report's JSON and Markdown into `dir`, and answers both paths. */
export async function writeRunReport(
  report: RunReport,
  dir: string,
): Promise<{ json: string; markdown: string }> {
  await mkdir(dir, { recursive: true });
  const json = join(dir, "report.json");
  const markdown = join(dir, "report.md");
  await writeFile(json, renderRunJson(report), "utf8");
  await writeFile(markdown, renderRun(report), "utf8");
  return { json, markdown };
}
