/**
 * The skills a case's turn may load with `activate_skill`: the skills the case carries, and the extras
 * at the case's clone (`.agents/skills/<agent>/<name>/` and `.agents/skills/shared/`), as one
 * catalog. The harness gives it to the turn, so a model reads the same list and gets the same
 * answers in the eval as in a run.
 *
 * The clash rule is the factory's own, inverted: the order of `chooseSkills()` keeps the factory's skill over
 * the repository's, and here the case's skills are the ones that stand in for the factory's. A
 * case carries a skill the case's commit does not have yet — the skill the change that merged
 * added — so the case's copy is the one a turn must read.
 *
 * Pure: `scripts/local.ts` walks the clone (`readExtraSkills()`) and passes what it read here, so
 * this module touches no filesystem, no model and no network.
 */
import { loadSkillCatalog, type SkillCatalog } from "agents/skills";
import {
  chooseSkills,
  SKILLS_DIR,
  skillSource,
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

/**
 * The turn's skills as the catalog Think builds from the same source in a run: the case's, then
 * the clone's, with the case's skill kept when both carry a name.
 */
export function turnSkills(input: TurnSkillsInput): Promise<SkillCatalog> {
  const { files } = chooseSkills({
    agent: input.agent,
    factory: input.caseSkills.map((skill) => ({
      path: `${SKILLS_DIR}/${input.agent}/${skill.name}/SKILL.md`,
      text: `---\nname: ${JSON.stringify(skill.name)}\ndescription: ${JSON.stringify(skill.description)}\n---\n\n${skill.body}`,
      source: "factory",
    })),
    repo: input.cloneSkills,
  });
  return loadSkillCatalog([skillSource("eval", () => files)]);
}

/** The system prompt with the catalog below it, where Think puts it in a run. */
export function withCatalog(system: string, catalog: SkillCatalog): string {
  const prompt = catalog.prompt();
  return prompt === null ? system : `${system}\n\n${prompt}`;
}
