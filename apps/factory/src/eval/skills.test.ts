import { describe, expect, it } from "vite-plus/test";
import WORKERS_TEST_SKILL from "../../../../.agents/skills/build/workers-test/SKILL.md?raw";
import type { SkillFile } from "../skills.ts";
import { MAX_DESCRIPTION_CHARS, SKILLS_DIR, parseSkillFrontMatter } from "../skills.ts";
import { type CaseSkill, parseCase } from "./case.ts";
import APPLIES from "./cases/build-107-t04-skills.json?raw";
import DOES_NOT from "./cases/build-173-t01-f2-skills.json?raw";
import { turnSkills } from "./skills.ts";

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
  it("puts the case's skills in the index and the set, with their bodies", () => {
    const built = turnSkills({ agent: "build", caseSkills: [WORKERS_TEST], cloneSkills: [] });
    expect(built.index).toEqual([
      {
        name: "workers-test",
        description: WORKERS_TEST.description,
        characters: WORKERS_TEST.body.length,
        hash: expect.stringMatching(/^[0-9a-f]{8}$/),
        source: "factory",
      },
    ]);
    expect(built.skills["workers-test"]?.body).toBe(WORKERS_TEST.body);
    expect(built.leftOut).toEqual([]);
  });

  it("adds the clone's own and shared extras beside the case's", () => {
    const built = turnSkills({
      agent: "build",
      caseSkills: [WORKERS_TEST],
      cloneSkills: [
        cloneSkill("build", "lint", "Run the linter first."),
        cloneSkill("shared", "docs", "Write the docs too."),
        cloneSkill("plan", "planning", "Not this agent's business."),
      ],
    });
    expect(built.index.map((entry) => [entry.name, entry.source])).toEqual([
      ["docs", "repo"],
      ["lint", "repo"],
      ["workers-test", "factory"],
    ]);
    expect(built.skills.lint?.body).toBe("Run the linter first.");
  });

  it("keeps the case's skill when the clone carries the same name, as the factory's own wins", () => {
    const built = turnSkills({
      agent: "build",
      caseSkills: [WORKERS_TEST],
      cloneSkills: [cloneSkill("build", "workers-test", "The clone's older copy.")],
    });
    expect(built.skills["workers-test"]?.body).toBe(WORKERS_TEST.body);
    expect(built.skills["workers-test"]?.source).toBe("factory");
    expect(built.leftOut).toEqual([
      {
        path: `${SKILLS_DIR}/build/workers-test/SKILL.md`,
        name: "workers-test",
        source: "repo",
        reason: "name clash",
      },
    ]);
  });

  it("keeps a multi-line description on the one front matter line the parser reads", () => {
    const built = turnSkills({
      agent: "plan",
      caseSkills: [{ ...WORKERS_TEST, description: "First line.\nSecond line." }],
      cloneSkills: [],
    });
    expect(built.index[0]?.description).toBe("First line. Second line.");
  });

  it("leaves a case skill with bad front matter out, as the factory's own read does", () => {
    const built = turnSkills({
      agent: "build",
      caseSkills: [{ ...WORKERS_TEST, name: "workers-test", body: "   " }],
      cloneSkills: [],
    });
    expect(built.index).toEqual([]);
    expect(built.leftOut).toEqual([
      {
        path: `${SKILLS_DIR}/build/workers-test/SKILL.md`,
        name: "workers-test",
        source: "factory",
        reason: "bad front matter",
      },
    ]);
  });
});

describe("the workers-test skill", () => {
  it("parses as the factory's own read parses it: name, description and body", () => {
    const parsed = parseSkillFrontMatter(WORKERS_TEST_SKILL, "workers-test");
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.name).toBe("workers-test");
    expect(parsed.description.length).toBeLessThanOrEqual(MAX_DESCRIPTION_CHARS);
    expect(parsed.body).toContain("src/workers-test/");
    expect(parsed.body).toContain("scriptPrepare");
    expect(parsed.body).toContain("also");
  });

  it("is the skill both cases carry, word for word", () => {
    const parsed = parseSkillFrontMatter(WORKERS_TEST_SKILL, "workers-test");
    if (!parsed.ok) throw new Error(parsed.error);
    for (const text of [APPLIES, DOES_NOT]) {
      const read = parseCase(text);
      if (!read.ok) throw new Error(read.errors.join("; "));
      expect(read.case.skills).toEqual([
        { name: parsed.name, description: parsed.description, body: parsed.body },
      ]);
    }
  });
});
