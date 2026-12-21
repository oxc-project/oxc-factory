import { describe, expect, it } from "vite-plus/test";
import {
  factoryCoreSkill,
  factoryExtrasFor,
  factorySkillFiles,
  factorySkills,
  FACTORY_SKILL_FILES,
} from "./factory-skills.ts";
import {
  buildSkills,
  CORE_SKILL_PATHS,
  extraSkillTarget,
  isCoreSkillPath,
  MAX_DESCRIPTION_CHARS,
  MAX_SKILL_BYTES,
  parseSkillFrontMatter,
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

  it("passes every bundled skill through the module's rules", () => {
    for (const file of FACTORY_SKILL_FILES) {
      const folder = file.path.split("/").at(-2) ?? "";
      // A bundled path is the default core skill at a core path, or an extra the folder rule takes.
      expect(isCoreSkillPath(file.path) || extraSkillTarget(file.path) !== null).toBe(true);
      const parsed = parseSkillFrontMatter(file.text, folder);
      expect(parsed).toMatchObject({ ok: true });
      if (!parsed.ok) continue;
      expect(parsed.description.length).toBeLessThanOrEqual(MAX_DESCRIPTION_CHARS);
      expect(new TextEncoder().encode(parsed.body).length).toBeLessThanOrEqual(MAX_SKILL_BYTES);
    }
  });

  it("builds every agent's index with nothing left out", () => {
    for (const agent of SKILL_AGENTS) {
      const built = buildSkills({ agent, factory: FACTORY_SKILL_FILES, repo: [] });
      expect(built.leftOut).toEqual([]);
      expect(built.index).toHaveLength(factoryExtrasFor(agent).length);
      for (const entry of built.index) expect(entry.source).toBe("factory");
    }
  });

  it("ships a default for every core path", () => {
    expect(CORE_SKILL_PATHS).toHaveLength(7);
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

  it("keeps every default's description within the cap as written, not cut", () => {
    for (const core of CORE_SKILL_PATHS) {
      const text = factoryCoreSkill(core)?.text ?? "";
      const description = /^description: (.*)$/m.exec(text)?.[1] ?? "";
      expect(description, core).not.toBe("");
      expect(description.length, core).toBeLessThanOrEqual(MAX_DESCRIPTION_CHARS);
    }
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
    const files = factorySkillFiles(STUB);
    expect(factoryExtrasFor("captain", files).map((file) => file.path)).toEqual([
      ".agents/skills/shared/notes/SKILL.md",
    ]);
    const built = factorySkills("captain", files);
    expect(built.index.map((entry) => entry.name)).toEqual(["notes"]);
    expect(built.skills.answer).toBeUndefined();
    expect(built.leftOut).toEqual([]);
  });

  it("gives one agent its own extras and the shared ones", () => {
    const files = factorySkillFiles(STUB);
    expect(factoryExtrasFor("build", files).map((file) => file.path)).toEqual([
      ".agents/skills/build/lint/SKILL.md",
      ".agents/skills/shared/notes/SKILL.md",
    ]);
    const built = factorySkills("build", files);
    expect(built.index.map((entry) => entry.name)).toEqual(["lint", "notes"]);
    for (const entry of built.index) expect(entry.source).toBe("factory");
  });
});
