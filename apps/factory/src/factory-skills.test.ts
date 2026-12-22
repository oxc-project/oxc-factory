import { describe, expect, it } from "vite-plus/test";
import { parseSkill } from "agents/skills";
import {
  factoryCoreSkill,
  factorySkillFiles,
  FACTORY_SKILL_FILES,
} from "./factory-skills.ts";
import {
  chooseSkills,
  CORE_SKILL_PATHS,
  extraSkillTarget,
  isCoreSkillPath,
  SKILL_AGENTS,
} from "./skills.ts";

/** A bundled skill's text, with the front matter the format asks for. */
function skillText(name: string, description = `Use when ${name} is the work.`): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\nDo ${name}.\n`;
}

/** A stub of the glob's record, in the shape `import.meta.glob` gives it. */
const STUB = {
  "../skills/captain/answer/SKILL.md": skillText("answer"),
  "../skills/build/lint/SKILL.md": skillText("lint"),
  "../skills/shared/notes/SKILL.md": skillText("notes"),
};

describe("the factory's bundled skills", () => {
  it("mirrors the repository's paths below .agents/skills/", () => {
    expect(factorySkillFiles(STUB).map((file) => file.path)).toEqual([
      ".agents/skills/captain/answer/SKILL.md",
      ".agents/skills/build/lint/SKILL.md",
      ".agents/skills/shared/notes/SKILL.md",
    ]);
    for (const file of factorySkillFiles(STUB)) expect(file.source).toBe("factory");
    for (const file of FACTORY_SKILL_FILES) {
      expect(file.path.startsWith(".agents/skills/")).toBe(true);
      expect(file.path.endsWith("/SKILL.md")).toBe(true);
      expect(file.source).toBe("factory");
    }
  });

  it("passes every bundled skill through the parser, with no warning", () => {
    for (const file of FACTORY_SKILL_FILES) {
      // A bundled path is the default core skill at a core path, or an extra the folder rule takes.
      expect(isCoreSkillPath(file.path) || extraSkillTarget(file.path) !== null).toBe(true);
      const parsed = parseSkill(file.text, { directory: file.path.split("/").at(-2) });
      expect(parsed, file.path).toMatchObject({ ok: true, warnings: [] });
    }
  });

  it("leaves none out for any agent", () => {
    for (const agent of SKILL_AGENTS) {
      expect(chooseSkills({ agent, factory: FACTORY_SKILL_FILES, repo: [] }).leftOut).toEqual([]);
    }
  });

  it("ships a default for every core path", () => {
    expect(CORE_SKILL_PATHS).toHaveLength(6);
    for (const core of CORE_SKILL_PATHS) {
      const file = factoryCoreSkill(core);
      expect(file, core).not.toBeNull();
      expect(file?.path).toBe(core);
      expect(file?.source).toBe("factory");
    }
    expect(factoryCoreSkill(".agents/skills/captain/answer/SKILL.md")?.text).toMatch(
      /^---\nname: answer\n/,
    );
  });
});

describe("the default core skill", () => {
  it("takes the repository core path, never an agent name", () => {
    const files = factorySkillFiles(STUB);
    const core = factoryCoreSkill(".agents/skills/captain/answer/SKILL.md", files);
    expect(core?.path).toBe(".agents/skills/captain/answer/SKILL.md");
    expect(core?.text).toBe(skillText("answer"));
    expect(factoryCoreSkill("captain/answer", files)).toBeNull();
    expect(factoryCoreSkill("captain", files)).toBeNull();
    expect(factoryCoreSkill(".agents/skills/build/lint/SKILL.md", files)).toBeNull();
    expect(factoryCoreSkill(".agents/skills/build/SKILL.md", files)).toBeNull();
  });

  it("is never one of the extras", () => {
    const { files } = chooseSkills({
      agent: "captain",
      factory: factorySkillFiles(STUB),
      repo: [],
    });
    expect(files.map((file) => file.path)).toEqual([".agents/skills/shared/notes/SKILL.md"]);
  });
});
