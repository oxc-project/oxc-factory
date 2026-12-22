/**
 * Reading an agent's skills at one commit: the core skill its prompt pastes whole, and the index
 * of the extras it may load with `load_skill`.
 *
 * `steps.ts` imports `cloudflare:workflows`, so no Node test can import it. This module is the
 * read without the import: the core skill into a typed result (missing, a file's text, or another
 * kind of entry, like `entryAt()`), and one recursive tree listing of `.agents/skills/` for every
 * extra the folder rule in `skills.ts` gives `agent`. `readSkillsAt()` and `readCoreSkillAt()` in
 * `steps.ts` are the thin wrappers that turn a typed core failure into a `NonRetryableError`.
 *
 * Nothing here reads a sandbox or a pull request's head: the caller passes the commit it already
 * trusts. The factory's bundle reaches this module as a parameter (the Worker passes
 * `FACTORY_SKILL_FILES`, a test passes a stub), so this file never imports the
 * `import.meta.glob` that loads it, and plain Node runs it.
 *
 * A repository's config may name a flat folder as the triage agent's core skill (`triage.skill`),
 * which is then no extra.
 *
 * The log events come from here, all carrying `runId` (the run page keeps only those): at info,
 * `core-skill-default` when the bundle's default answers a missing core skill, and `skills-indexed`
 * with the index's names, sizes, sources and hashes; at warn, `extra-skill-invalid` for each skill
 * left out, with its path and reason. A body is never logged.
 */
import { decodeBase64Utf8, httpStatus, type Octokit, type RepoRef } from "./github.ts";
import { log } from "./log.ts";
import {
  buildSkills,
  coreSkillKey,
  extraSkillFolder,
  extraSkillTarget,
  MAX_SKILL_BYTES,
  SKILLS_DIR,
  type LeftOutSkill,
  type SkillAgent,
  type SkillFile,
  type SkillIndexEntry,
  type SkillSet,
  type SkillSource,
} from "./skills.ts";

/** The folder `.agents`, and the `skills` folder below it, read from the one constant. */
const [AGENTS_DIR = ".agents", SKILLS_FOLDER = "skills"] = SKILLS_DIR.split("/");

/** What the read found at the core skill's path: a file's text, or why there is none. */
export type CoreSkillRead =
  | { kind: "file"; text: string; source: SkillSource }
  | { kind: "missing" }
  | { kind: "empty" }
  | { kind: "other"; type: string }
  | { kind: "too-large" };

/** A core read that is not a usable file, which the wrapper fails the run on. */
export type CoreSkillFailure = Exclude<CoreSkillRead, { kind: "file" }>;

/** What one `readSkills()` read gives: the core, the index, the bodies, and what was left out. */
export interface SkillsRead {
  /** The core skill, or why the run cannot have one. */
  core: CoreSkillRead;
  /** The `<skills>` index's entries, sorted by name: the factory's extras first, then the repo's. */
  index: SkillIndexEntry[];
  /** The bodies `load_skill` answers from, by name. */
  skills: SkillSet;
  /** The skills left out of the index, each with its reason. */
  leftOut: LeftOutSkill[];
}

/** What `readSkillsAt()` in `steps.ts` gives its caller: the core is known to be a usable file. */
export interface ReadSkills {
  /** The core skill's text, pasted whole into the prompt, and where it came from. */
  core: { text: string; source: SkillSource };
  index: SkillIndexEntry[];
  skills: SkillSet;
  leftOut: LeftOutSkill[];
}

/** What `readSkills()` reads. */
export interface SkillsReadInput {
  github: Octokit;
  ref: RepoRef;
  /** The commit the caller already trusts, never a pull request's head. */
  sha: string;
  runId: string;
  /** The agent whose skills these are: its extras' folder, and the set's name in the log. */
  agent: SkillAgent;
  /**
   * The core skill's repository path, one of `CORE_SKILL_PATHS`, never an agent name; for
   * `readCoreSkill()`, also a skill a run pastes beside its core skill, such as the bump-deps one.
   */
  corePath: string;
  /** The factory's bundled skills, as `FACTORY_SKILL_FILES` loads them. */
  factory: readonly SkillFile[];
  /**
   * The core skill paths the repository's config names in place of a default one (`triage.skill`).
   * They are an agent's own, so the flat layout offers them to no agent as an extra.
   */
  corePaths?: readonly string[];
}

/** One entry of a tree listing, as the Git Data API gives it. */
interface TreeEntry {
  path?: string | undefined;
  type?: string | undefined;
  sha?: string | undefined;
  size?: number | undefined;
}

/** What the walk to the `.agents/skills` subtree found. */
type ExtraTree =
  | { kind: "none" }
  | { kind: "truncated" }
  | { kind: "listed"; entries: readonly TreeEntry[] };

/**
 * The skill at `path` at commit `sha`, as a typed result rather than a throw: a 404 is `missing`,
 * a file's text is `file`, and the rest is the failure it names. The checks: not a regular file, over the 1 MB the contents API answers inline (a 403
 * with `too_large`, or an encoding that is not base64), and empty. Any other request error, such
 * as a 5xx, is rethrown, so the step's retry spends an attempt on it.
 */
async function coreAt(
  github: Octokit,
  ref: RepoRef,
  sha: string,
  path: string,
): Promise<CoreSkillRead> {
  let data;
  try {
    ({ data } = await github.rest.repos.getContent({ ...ref, path, ref: sha }));
  } catch (error) {
    if (httpStatus(error) === 404) return { kind: "missing" };
    // Over 1 MB, the default media type may answer 403 with the error code `too_large`.
    if (httpStatus(error) === 403 && responseText(error).includes("too_large")) {
      return { kind: "too-large" };
    }
    throw error;
  }
  if (Array.isArray(data)) return { kind: "other", type: "dir" };
  if (data.type !== "file") return { kind: "other", type: data.type };
  // Above 1 MB the contents API leaves the content out: only base64 carries the text.
  if (data.encoding !== "base64") return { kind: "too-large" };
  const text = decodeBase64Utf8(data.content);
  if (text.trim() === "") return { kind: "empty" };
  return { kind: "file", text, source: "repo" };
}

/** The body of a failed request's response, as text, or "" when it has none. */
function responseText(error: unknown): string {
  const data = (error as { response?: { data?: unknown } }).response?.data;
  if (data === undefined) return "";
  return typeof data === "string" ? data : JSON.stringify(data);
}

/**
 * The bundle's default core skill for `corePath`, or null when the factory ships none for it. The
 * key is that path below `.agents/skills/` without `/SKILL.md`, as the bundle names it: the same
 * lookup `factoryCoreSkill()` makes, done here so this module never imports the bundle's glob.
 */
function bundledCore(corePath: string, factory: readonly SkillFile[]): SkillFile | null {
  const path = `${SKILLS_DIR}/${coreSkillKey(corePath)}/SKILL.md`;
  return factory.find((file) => file.path === path) ?? null;
}

/** The sha of the tree entry named `path` in tree `treeSha`, or null when it holds none. */
async function subtreeAt(
  github: Octokit,
  ref: RepoRef,
  treeSha: string,
  path: string,
): Promise<string | null> {
  const { data } = await github.rest.git.getTree({ ...ref, tree_sha: treeSha });
  const entry = data.tree.find((listed) => listed.path === path && listed.type === "tree");
  return entry?.sha ?? null;
}

/**
 * The `.agents/skills` subtree of commit `sha`: the commit's tree, then `.agents`, then `skills`,
 * and one recursive listing of that subtree, never a call per skill. A repository without the
 * subtree is `none`, and a listing GitHub truncates is `truncated`, which is no failure.
 */
async function extraTree(github: Octokit, ref: RepoRef, sha: string): Promise<ExtraTree> {
  const agents = await subtreeAt(github, ref, sha, AGENTS_DIR);
  if (agents === null) return { kind: "none" };
  const skills = await subtreeAt(github, ref, agents, SKILLS_FOLDER);
  if (skills === null) return { kind: "none" };
  const { data } = await github.rest.git.getTree({ ...ref, tree_sha: skills, recursive: "1" });
  if (data.truncated === true) return { kind: "truncated" };
  return { kind: "listed", entries: data.tree };
}

/**
 * The repository's extras for `agent`, each read as a blob and decoded from base64, and the skills
 * whose tree entry is over `MAX_SKILL_BYTES` left out without a fetch: the tree states the size,
 * so a blob that no index could hold is never downloaded. A path the folder rule does not give
 * `agent` is skipped without a reason, as `buildSkills()` does, and so is one of `corePaths`.
 */
async function repoExtras(
  github: Octokit,
  ref: RepoRef,
  entries: readonly TreeEntry[],
  agent: SkillAgent,
  corePaths: readonly string[],
): Promise<{ files: SkillFile[]; skipped: LeftOutSkill[] }> {
  const files: SkillFile[] = [];
  const skipped: LeftOutSkill[] = [];
  for (const entry of entries) {
    if (entry.type !== "blob" || entry.path === undefined || entry.sha === undefined) continue;
    const path = `${SKILLS_DIR}/${entry.path}`;
    if (!(extraSkillTarget(path)?.includes(agent) ?? false)) continue;
    if (corePaths.includes(path)) continue;
    const name = extraSkillFolder(path);
    if ((entry.size ?? 0) > MAX_SKILL_BYTES) {
      skipped.push({ path, name, source: "repo", reason: "over the 32 KB body limit" });
      continue;
    }
    const { data } = await github.rest.git.getBlob({ ...ref, file_sha: entry.sha });
    const folder = entry.path.slice(0, -"SKILL.md".length);
    const hasFiles = entries.some(
      (other) =>
        other.type === "blob" && other.path !== entry.path && other.path?.startsWith(folder),
    );
    files.push({ path, text: decodeBase64Utf8(data.content), source: "repo", hasFiles });
  }
  return { files, skipped };
}

/**
 * The agent's skills at commit `sha`: its core skill, and one index and one set of bodies from
 * `buildSkills()` over the factory's bundle and the repository's extras in one call, so both count
 * toward the same limits and a name clash keeps the factory's skill. A missing core skill is
 * answered by the bundle's default for that path, logged, and by nothing else: every other core
 * failure stays typed, for the wrapper to fail the run on.
 */
export async function readSkills(input: SkillsReadInput): Promise<SkillsRead> {
  const { github, ref, sha, runId, agent, factory } = input;
  const corePaths = [input.corePath, ...(input.corePaths ?? [])];

  const core = await readCoreSkill(input);

  const tree = await extraTree(github, ref, sha);
  let extras: { files: SkillFile[]; skipped: LeftOutSkill[] } = { files: [], skipped: [] };
  if (tree.kind === "truncated") {
    // A tree too large to list is not a failure: a bad extra skill must never fail a run, so the
    // run goes on with the factory's extras alone.
    log(
      "extra-skill-invalid",
      { runId, agent, path: SKILLS_DIR, reason: "the tree is too large to list" },
      "warn",
    );
  } else if (tree.kind === "listed") {
    extras = await repoExtras(github, ref, tree.entries, agent, corePaths);
  }

  const built = buildSkills({ agent, factory, repo: extras.files });
  const leftOut = [...built.leftOut, ...extras.skipped];
  // The set is named by the agent whose skills these are: the build agent's self-review read
  // walks `review`, and logs it as that set. Never a body, only what the index states.
  log("skills-indexed", {
    runId,
    agent,
    set: agent,
    names: built.index.map((entry) => entry.name),
    sizes: built.index.map((entry) => entry.characters),
    sources: built.index.map((entry) => entry.source),
    hashes: built.index.map((entry) => entry.hash),
  });
  for (const skill of leftOut) {
    log("extra-skill-invalid", { runId, agent, path: skill.path, reason: skill.reason }, "warn");
  }
  return { core, index: built.index, skills: built.skills, leftOut };
}

/**
 * One skill file at commit `sha`, alone, with no index: the core read `readSkills()` makes, for a
 * skill a run pastes beside its core skill (the build's bump task reads the bump-deps skill this
 * way). A missing file is answered by the bundle's default for `corePath`, logged as
 * `core-skill-default`, when the factory ships one, and stays `missing` when it does not; every
 * other failure stays typed, for the wrapper to fail the run on.
 */
export async function readCoreSkill(input: SkillsReadInput): Promise<CoreSkillRead> {
  const { github, ref, sha, runId, agent, corePath, factory } = input;
  const core = await coreAt(github, ref, sha, corePath);
  if (core.kind !== "missing") return core;
  const bundled = bundledCore(corePath, factory);
  if (bundled === null) return core;
  // The repository has no core skill for this agent: the factory's default stands in for it.
  // The default never hides a broken file, so only the 404 reaches this branch.
  log("core-skill-default", { runId, agent, path: corePath });
  return { kind: "file", text: bundled.text, source: "factory" };
}

/**
 * Why the core read is not a usable file, in the words a run has always failed with: the
 * wrapper in `steps.ts` turns this into its `NonRetryableError`, so a core skill that is missing
 * with no bundled default, empty, not a file or too large fails without spending the retry.
 */
export function coreSkillFailure(path: string, core: CoreSkillFailure): string {
  switch (core.kind) {
    case "missing":
      return `${path} not found in the repository. Commit a skill there that tells the agent what to do.`;
    case "empty":
      return `${path} is empty. Commit a skill there that tells the agent what to do.`;
    case "other": {
      const kind = core.type === "dir" ? "a directory" : `a ${core.type}`;
      return `${path} is ${kind}, not a file. Commit the skill as a regular file.`;
    }
    case "too-large":
      return `${path} is over 1 MB, too large for the GitHub contents API.`;
  }
}
