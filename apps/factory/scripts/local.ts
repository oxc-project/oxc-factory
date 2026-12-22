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
 *
 * A build or triage case also needs what the factory's prepare and verify steps do: `vp install`
 * before the turn, the turn's change as a commit the review can read, and `vp run ready` after it.
 */
import { execFile } from "node:child_process";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { BOARD_FILE } from "../src/plan/board.ts";
import { NO_POLICY, POLICY_PATH, type ParsedPolicy, parsePolicy } from "../src/policy.ts";
import {
  extraSkillTarget,
  SHARED_SKILL_FOLDER,
  SKILLS_DIR,
  type SkillAgent,
  type SkillFile,
} from "../src/skills.ts";
import { assertFetchAllowed, truncateHead } from "../src/tools.ts";
import type { CaseFile } from "../src/eval/case.ts";
import {
  CHANGE_BASE_REF,
  type ChangeDiff,
  type CommandRun,
  changedFiles,
} from "../src/eval/change.ts";
import type { EvalTools } from "../src/eval/harness.ts";
import type { RunReport } from "../src/eval/run.ts";
import { renderRun, renderRunJson } from "../src/eval/run.ts";
import { COMMAND_TIMEOUT_S } from "../src/eval/tools.ts";
import { clonePath, commandEnvironment, commandResult, rootNames } from "../src/eval/workspace.ts";

const execFileAsync = promisify(execFile);

/** The largest output a command's buffer keeps; its result is cut to `MAX_OUTPUT_CHARS`. */
const MAX_BUFFER = 16 * 1024 * 1024;

/** The longest `vp install` may run in a clone: it fetches the whole dependency graph. */
const INSTALL_TIMEOUT_MS = 30 * 60 * 1000;

/** The longest `vp run ready` may run in a clone: typegen, checks, every app's tests and builds. */
const READY_TIMEOUT_MS = 60 * 60 * 1000;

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

/**
 * The tools a review's calls run: `run_command` in the clone, read-only. A review reads the change
 * and the code around it, and the factory discards whatever it writes, so the clone is put back as
 * its commit left it after each command: no review's write can change what the next command or a
 * score reads.
 */
export function reviewTools(root: string): EvalTools {
  const tools = localTools(root);
  return {
    ...tools,
    async runCommand(command, timeoutSeconds) {
      // The commit the review reads, taken before its first command can move HEAD.
      const head = await cloneHead(root);
      const result = await tools.runCommand(command, timeoutSeconds);
      try {
        await restoreClone(root, head);
      } catch (error) {
        return `${result}\n(The eval could not put the clone back after this command: ${String(error)})`;
      }
      return result;
    },
  };
}

/** The commit the clone's HEAD is at. */
async function cloneHead(root: string): Promise<string> {
  const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: root });
  return stdout.trim();
}

/**
 * Puts the clone back at `head` as that commit left it: HEAD and the working tree, keeping the
 * files git ignores (the installed dependencies), whatever a command checked out, committed or
 * wrote.
 */
async function restoreClone(root: string, head: string): Promise<void> {
  await execFileAsync("git", ["reset", "--quiet", "--hard", head], { cwd: root });
  await execFileAsync("git", ["clean", "--quiet", "-fd"], { cwd: root });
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
 * is older than the default branch's head and may be reachable from no branch — and because a
 * build case's board lives on a branch of the same repository.
 */
export async function cloneAt(url: string, commit: string, dir: string): Promise<void> {
  await execFileAsync("git", ["clone", "--quiet", "--no-hardlinks", url, dir], {
    maxBuffer: MAX_BUFFER,
  });
  await execFileAsync("git", ["checkout", "--quiet", "--detach", commit], { cwd: dir });
}

/**
 * Checks the clone out at `sha`, the head a fix-round case records. The clone holds it when it is
 * on the default branch or on a branch that still exists; a head the factory pushed and then
 * replaced is fetched by its sha, which the repository serves while it keeps the commit. Answers
 * whether the clone is at the head, with git's output when it is not.
 */
export async function checkoutCommit(root: string, sha: string): Promise<CommandRun> {
  const git = (args: readonly string[]) =>
    execFileAsync("git", [...args], { cwd: root, maxBuffer: MAX_BUFFER });
  try {
    await git(["cat-file", "-e", `${sha}^{commit}`]);
  } catch {
    try {
      await git(["fetch", "--quiet", "origin", sha]);
    } catch (error) {
      return {
        passed: false,
        log: `the clone has no commit ${sha}, and fetching it failed: ${why(error)}`,
      };
    }
  }
  try {
    await git(["checkout", "--quiet", "--detach", sha]);
    return { passed: true, log: `checked out ${sha}` };
  } catch (error) {
    return { passed: false, log: `git checkout ${sha} failed: ${why(error)}` };
  }
}

/** A failure's message, for a log line. */
function why(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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

/**
 * A skill of the repository at the case's commit, as its prompt shows it — empty when the
 * repository has none, which a prompt shows as an empty `<skill>`.
 */
export async function readSkill(root: string, path: string): Promise<string> {
  try {
    return await readFile(join(root, path), "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return "";
    throw error;
  }
}

/**
 * The extras at the case's clone for `agent`: every `.agents/skills/<agent>/<name>/SKILL.md` and
 * `.agents/skills/shared/<name>/SKILL.md`, read as the repository's skills. They join the case's
 * own in the turn's index (`turnSkills()` in `src/eval/skills.ts`), so a case measures a turn
 * that meets the extras its commit has, and a folder with no `SKILL.md` is skipped, as the
 * factory's own read skips it. The agent's folder holds its core skill's own `SKILL.md` beside
 * its extras, so only a folder is a skill here. The flat skills, `.agents/skills/<name>/SKILL.md`,
 * follow by the factory's own rule (`extraSkillTarget()`). This is a different read from
 * `readSkill()`: that one takes the one path a prompt names, and this one walks the folders an
 * extra can sit in.
 */
export async function readExtraSkills(root: string, agent: SkillAgent): Promise<SkillFile[]> {
  const files: SkillFile[] = [];
  for (const folder of [agent, SHARED_SKILL_FOLDER, ""]) {
    let names: string[];
    try {
      const entries = await readdir(join(root, SKILLS_DIR, folder), { withFileTypes: true });
      names = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") continue;
      throw error;
    }
    for (const name of names.sort()) {
      const path = [SKILLS_DIR, folder, name, "SKILL.md"].filter((part) => part !== "").join("/");
      if (extraSkillTarget(path) === null) continue;
      const text = await readSkill(root, path);
      if (text.trim() === "") continue;
      files.push({ path, text, source: "repo" });
    }
  }
  return files;
}

export type BoardRead = { ok: true; text: string } | { ok: false; error: string };

/**
 * `board.json` at a build case's board revision, read from the clone: the board branch
 * (`factory/plan-<issue>`) is a branch of the same repository, so the full clone has its commits.
 * The caller checks the text with `checkBoard()`, as the build's load-task does.
 */
export async function readBoard(root: string, sha: string): Promise<BoardRead> {
  try {
    const { stdout } = await execFileAsync("git", ["show", `${sha}:${BOARD_FILE}`], {
      cwd: root,
      maxBuffer: MAX_BUFFER,
    });
    return { ok: true, text: stdout };
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `the clone has no ${BOARD_FILE} at ${sha}: ${why}` };
  }
}

/**
 * Installs the clone's dependencies, as the sandbox's prepare does before a turn: the model's own
 * commands and `vp run ready` both need them. Answers whether it passed and the tail of its
 * output, which a failed case's report carries.
 */
export async function installDependencies(root: string): Promise<CommandRun> {
  return runInClone(root, "vp install", INSTALL_TIMEOUT_MS);
}

/**
 * Runs `vp run ready` in the clone — the command CI runs — and answers whether it passed and the
 * tail of its output.
 */
export async function runReady(root: string): Promise<CommandRun> {
  return runInClone(root, "vp run ready", READY_TIMEOUT_MS);
}

/** Runs `command` with `bash -lc` in the clone, with the constructed environment, and answers. */
async function runInClone(root: string, command: string, timeoutMs: number): Promise<CommandRun> {
  const env = commandEnvironment(dirname(process.execPath), homedir());
  try {
    const { stdout, stderr } = await execFileAsync("bash", ["-lc", command], {
      cwd: root,
      env,
      timeout: timeoutMs,
      maxBuffer: MAX_BUFFER,
      killSignal: "SIGKILL",
    });
    return { passed: true, log: commandResult(0, stdout, stderr) };
  } catch (error) {
    const failure = error as {
      code?: number | string;
      killed?: boolean;
      stdout?: string;
      stderr?: string;
    };
    const minutes = Math.round(timeoutMs / 60_000);
    const code = failure.killed ? `timed out after ${minutes} minutes` : (failure.code ?? 1);
    return { passed: false, log: commandResult(code, failure.stdout ?? "", failure.stderr ?? "") };
  }
}

/**
 * Commits the change the turn left in the clone, on top of the clone's HEAD (the case's commit, or
 * a fix round's head), and points `origin/<CHANGE_BASE_REF>` at `base` (the case's commit): the
 * review agent's prompt reads the change with `git diff origin/<baseRef>...HEAD`, as it reads a
 * pull request's, so the change is a commit it can read. Answers the files the whole change
 * changes, `base..HEAD` (a fix round's head included, as a pull request's file list would), and the
 * commit that holds them; a change that is empty answers no files and `base` as the head.
 */
export async function commitChange(root: string, base: string): Promise<ChangeDiff> {
  const git = (args: readonly string[]) =>
    execFileAsync("git", [...args], { cwd: root, maxBuffer: MAX_BUFFER });
  await git(["update-ref", `refs/remotes/origin/${CHANGE_BASE_REF}`, base]);
  const status = await git(["status", "--porcelain"]);
  if (status.stdout.trim() !== "") {
    await git(["add", "--all"]);
    await git([
      "-c",
      "user.name=oxc-factory",
      "-c",
      "user.email=oxc-factory@users.noreply.github.com",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--quiet",
      "--no-verify",
      "-m",
      `The eval's turn's change on ${base}`,
    ]);
  }
  const head = (await git(["rev-parse", "HEAD"])).stdout.trim();
  const nameStatus = await git(["diff", "--name-status", "--no-renames", base, head]);
  const numstat = await git(["diff", "--numstat", "--no-renames", base, head]);
  const files = changedFiles(nameStatus.stdout, numstat.stdout);
  return {
    files,
    baseSha: base,
    headSha: files.length === 0 ? base : head,
    baseRef: CHANGE_BASE_REF,
  };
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
