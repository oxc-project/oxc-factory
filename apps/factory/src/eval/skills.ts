/**
 * The skills a case's turn may load with `load_skill`: the skills the case carries, and the extras
 * at the case's clone (`.agents/skills/<agent>/<name>/` and `.agents/skills/shared/`), as one
 * index and one set of bodies. The harness gives both to the turn, so a model reads the same
 * `<skills>` block and gets the same answers in the eval as in a run.
 *
 * The clash rule is the factory's own, inverted: `buildSkills()` keeps the factory's skill over
 * the repository's, and here the case's skills are the ones that stand in for the factory's. A
 * case carries a skill the case's commit does not have yet — the skill the change that merged
 * added — so the case's copy is the one a turn must read.
 *
 * Pure: `scripts/local.ts` walks the clone (`readExtraSkills()`) and passes what it read here, so
 * this module touches no filesystem, no model and no network.
 */
import {
  type BuiltSkills,
  buildSkills,
  SKILLS_DIR,
  type SkillAgent,
  type SkillFile,
} from "../skills.ts";
import type { CaseSkill } from "./case.ts";

/** What `turnSkills()` reads. */
export interface TurnSkillsInput {
  /** The agent whose turn it is: its folder is where the case's skills sit. */
  agent: SkillAgent;
  /** The skills the case carries, which stand in for the factory's own. */
  caseSkills: readonly CaseSkill[];
  /** The extras at the case's clone, as `readExtraSkills()` read them. */
  cloneSkills: readonly SkillFile[];
}

/** A description as one front matter line: the parser reads `key: value`, one line per field. */
function oneLine(text: string): string {
  return text.replaceAll(/\s+/g, " ").trim();
}

/**
 * The case's skills as skill files, in the turn agent's folder, with the front matter
 * `parseSkillFrontMatter()` reads: the case states the name, the description and the body apart,
 * and the factory's rules take the file. `source` is `factory`, which is what makes the case's
 * skill win the clash against the clone's.
 */
function caseSkillFiles(agent: SkillAgent, caseSkills: readonly CaseSkill[]): SkillFile[] {
  return caseSkills.map((skill) => ({
    path: `${SKILLS_DIR}/${agent}/${skill.name}/SKILL.md`,
    text: [
      "---",
      `name: ${skill.name}`,
      `description: ${oneLine(skill.description)}`,
      "---",
      "",
      skill.body.trim(),
      "",
    ].join("\n"),
    source: "factory",
  }));
}

/**
 * The turn's skills: the case's, then the clone's, under `buildSkills()`' rules — one index, one
 * set of bodies, and the case's skill kept when both carry a name.
 */
export function turnSkills(input: TurnSkillsInput): BuiltSkills {
  return buildSkills({
    agent: input.agent,
    factory: caseSkillFiles(input.agent, input.caseSkills),
    repo: input.cloneSkills,
  });
}
