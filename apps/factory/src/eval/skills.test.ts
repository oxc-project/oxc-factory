import { parseSkill } from "agents/skills";
import { describe, expect, it } from "vite-plus/test";
import WORKERS_TEST_SKILL from "../../../../.agents/skills/build/workers-test/SKILL.md?raw";
import type { SkillFile } from "../skills.ts";
import { SKILLS_DIR } from "../skills.ts";
import { type CaseSkill, parseCase } from "./case.ts";
import APPLIES from "./cases/build-107-t04-skills.json?raw";
import DOES_NOT from "./cases/build-173-t01-f2-skills.json?raw";
import { turnSkills, withCatalog } from "./skills.ts";

const WORKERS_TEST: CaseSkill = {
  name: "workers-test",
  description: "Write a Workers-runtime test in workerd.",
  body: "# Workers-runtime tests\n\nDrive the real Worker with the fakes.",
};

/** An extra at the case's clone, as `readExtraSkills()` reads it. */
function cloneSkill(folder: string, name: string, body: string): SkillFile {
  return {
    path: `${SKILLS_DIR}/${folder}/${name}/SKILL.md`,
    text: `---\nname: ${name}\ndescription: The clone's ${name} skill.\n---\n\n${body}\n`,
    source: "repo",
  };
}

describe("turnSkills", () => {
  it("offers the case's skills beside the clone's own and shared extras", async () => {
    const catalog = await turnSkills({
      agent: "build",
      caseSkills: [{ ...WORKERS_TEST, description: "Test: a run # in workerd." }],
      cloneSkills: [
        cloneSkill("build", "lint", "Run the linter first."),
        cloneSkill("shared", "docs", "Write the docs too."),
        cloneSkill("plan", "planning", "Not this agent's business."),
      ],
    });
    expect(catalog.skills.map(({ skill }) => skill.name)).toEqual(["workers-test", "lint", "docs"]);
    expect(catalog.prompt()).toContain("- workers-test: Test: a run # in workerd.");
    expect(catalog.activate("lint")).toMatchObject({
      ok: true,
      value: expect.stringContaining("Run the linter first."),
    });
  });

  it("keeps the case's skill when the clone carries the same name, as the factory's own wins", async () => {
    const catalog = await turnSkills({
      agent: "build",
      caseSkills: [WORKERS_TEST],
      cloneSkills: [cloneSkill("build", "workers-test", "The clone's older copy.")],
    });
    expect(catalog.skills).toHaveLength(1);
    expect(catalog.skills[0]?.skill.body.trim()).toBe(WORKERS_TEST.body);
  });
});

describe("withCatalog", () => {
  it("puts the catalog below the system prompt, and nothing when there is none", async () => {
    const input = { agent: "build", cloneSkills: [] } as const;
    const catalog = await turnSkills({ ...input, caseSkills: [WORKERS_TEST] });
    expect(withCatalog("Rules.", catalog)).toBe(`Rules.\n\n${catalog.prompt()}`);
    expect(withCatalog("Rules.", await turnSkills({ ...input, caseSkills: [] }))).toBe("Rules.");
  });
});

describe("the workers-test skill", () => {
  it("is the skill both cases carry, word for word", () => {
    const parsed = parseSkill(WORKERS_TEST_SKILL, { directory: "workers-test" });
    if (!parsed.ok) throw new Error(String(parsed.error));
    const { name, description, body } = parsed.value;
    for (const text of [APPLIES, DOES_NOT]) {
      const read = parseCase(text);
      if (!read.ok) throw new Error(read.errors.join("; "));
      expect(read.case.skills).toEqual([{ name, description, body: body.trim() }]);
    }
  });
});
