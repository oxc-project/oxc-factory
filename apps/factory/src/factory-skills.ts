/// <reference types="vite/client" />
/**
 * The skills the factory ships: a default core skill for an agent whose repository has none, and
 * extras it can offer every agent. They are read when the Worker is built, through
 * `import.meta.glob`, so a deploy carries them and no run reads them from GitHub or a sandbox.
 *
 * The bundle mirrors the repository's layout below `.agents/skills/`, and each bundled file
 * becomes the repository path it mirrors: `apps/factory/skills/captain/answer/SKILL.md` is
 * `.agents/skills/captain/answer/SKILL.md`, the captain's default core skill, never an extra.
 * Every other bundled path (`<agent>/<name>/SKILL.md`, `shared/<name>/SKILL.md`) is a factory
 * extra, and the folder rule in `skills.ts` decides which agents it reaches.
 *
 * Nothing here touches a GitHub client, a Durable Object or the sandbox: the pickers are pure, and
 * a caller hands the result to the same `buildSkills()` a repository's skills go through.
 */
import {
  buildSkills,
  CORE_SKILL_PATHS,
  coreSkillKey,
  isCoreSkillPath,
  extraSkillTarget,
  SKILLS_DIR,
  type BuiltSkills,
  type SkillAgent,
  type SkillFile,
} from "./skills.ts";

/**
 * Every bundled `SKILL.md`, as its path in this module's folder to its text. The glob runs when
 * the Worker is built, so the text is part of the bundle.
 */
const bundled = import.meta.glob("../skills/**/SKILL.md", {
  query: "?raw",
  import: "default",
  eager: true,
});

/** The prefix a glob key starts with, from this module to `apps/factory/skills/`. */
const BUNDLE_PREFIX = "../skills/";

/** The repository path a bundled skill mirrors: `../skills/a/SKILL.md` is `.agents/skills/a/SKILL.md`. */
function mirroredPath(key: string): string {
  return key.startsWith(BUNDLE_PREFIX) ? `${SKILLS_DIR}/${key.slice(BUNDLE_PREFIX.length)}` : key;
}

/**
 * The factory's skills from the glob's record, as `buildSkills()` takes them: the pure mapping a
 * test can feed a stub record, so a bad bundled skill fails a test rather than a run.
 */
export function factorySkillFiles(files: Record<string, string>): SkillFile[] {
  const skills: SkillFile[] = [];
  for (const [key, text] of Object.entries(files)) {
    skills.push({ path: mirroredPath(key), text, source: "factory" });
  }
  return skills;
}

/** Every skill the factory ships, at the repository paths they mirror. */
export const FACTORY_SKILL_FILES: readonly SkillFile[] = factorySkillFiles(bundled);

/**
 * The factory's default core skill for `corePath`, the repository core path it stands in for
 * (`.agents/skills/captain/answer/SKILL.md`), or null when the factory ships none for it. It takes
 * a core path, never an agent name: the key is that path below `.agents/skills/` without
 * `/SKILL.md`, so every caller names a skill the same way it names the repository's.
 */
export function factoryCoreSkill(
  corePath: string,
  files: readonly SkillFile[] = FACTORY_SKILL_FILES,
): SkillFile | null {
  const core = CORE_SKILL_PATHS.find((path) => path === corePath);
  if (core === undefined) return null;
  const bundledPath = `${SKILLS_DIR}/${coreSkillKey(core)}/SKILL.md`;
  return files.find((file) => file.path === bundledPath) ?? null;
}

/**
 * The factory extras `agent` may load: the bundled skills at `<agent>/<name>/SKILL.md` and
 * `shared/<name>/SKILL.md`. A bundled path at a repository core path is a default core skill, and
 * is never one of these.
 */
export function factoryExtrasFor(
  agent: SkillAgent,
  files: readonly SkillFile[] = FACTORY_SKILL_FILES,
): SkillFile[] {
  return files.filter(
    (file) =>
      !isCoreSkillPath(file.path) && (extraSkillTarget(file.path)?.includes(agent) ?? false),
  );
}

/**
 * The factory's skills for `agent`, through the same `buildSkills()` a run uses, with no
 * repository skills: a caller adds those in its own call.
 */
export function factorySkills(
  agent: SkillAgent,
  files: readonly SkillFile[] = FACTORY_SKILL_FILES,
): BuiltSkills {
  return buildSkills({ agent, factory: files, repo: [] });
}
