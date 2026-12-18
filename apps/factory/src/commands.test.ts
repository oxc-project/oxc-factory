import { describe, expect, it } from "vite-plus/test";
import { CAPTAIN_COMMAND } from "./captain/webhook.ts";
import {
  AUTHOR_REPLY_TEXT,
  COMMAND_AGENTS,
  FACTORY_SET_LABELS,
  PERSON_TEXTS,
  personTextsFor,
  renderCommands,
} from "./commands.ts";
import { SELF_FILED_LABEL } from "./filing/labels.ts";
import { FIX_COMMAND } from "./fix-command.ts";
import { PLAN_BOX_TEXT, questionLine, taskLine } from "./plan/answers.ts";
import { IMPLEMENT_LABEL, PLAN_LABELS, doneLabel, personBuildLineText } from "./plan/webhook.ts";
import { MERGE_COMMAND, MERGE_LABEL, REBASE_SKIP_LABEL } from "./rebase/webhook.ts";
import { REVIEW_COMMAND, SKIP_LABEL as REVIEW_SKIP_LABEL } from "./review/webhook.ts";
import { SKIP_LABEL as TRIAGE_SKIP_LABEL, STATE_LABELS } from "./triage/labels.ts";
import { TRIAGE_COMMAND } from "./triage/webhook.ts";

/** Every text a person can write, in the reference's order, from its route module's constant. */
const TEXTS = [
  CAPTAIN_COMMAND,
  REVIEW_COMMAND,
  FIX_COMMAND,
  MERGE_COMMAND,
  TRIAGE_COMMAND,
  PLAN_LABELS.run.name,
  PLAN_LABELS.approved.name,
  PLAN_LABELS.stop.name,
  IMPLEMENT_LABEL.name,
  MERGE_LABEL,
  REVIEW_SKIP_LABEL,
  REBASE_SKIP_LABEL,
  TRIAGE_SKIP_LABEL,
  PLAN_BOX_TEXT,
  doneLabel("tNN"),
  personBuildLineText("<n>", "t<NN>"),
  questionLine("qN"),
  taskLine("tNN"),
  AUTHOR_REPLY_TEXT,
];

/** The text of the one entry a test reads, failing when the reference has no such entry. */
function entry(text: string) {
  const found = PERSON_TEXTS.find((candidate) => candidate.text === text);
  if (!found) throw new Error(`no entry for ${JSON.stringify(text)}`);
  return found;
}

/** Everything an entry says, in one string, for the tests that look for a phrase. */
function words(text: string): string {
  const found = entry(text);
  return [found.name, found.where, found.who, found.checked, ...found.blocks, found.refusal].join(
    " ",
  );
}

describe("PERSON_TEXTS", () => {
  it("builds every text from its route module's constant, never a copy", () => {
    expect(PERSON_TEXTS.map((found) => found.text)).toEqual(TEXTS);
  });

  it("says where, who, how it is checked, what blocks it and what a refusal does", () => {
    for (const found of PERSON_TEXTS) {
      expect(found.name.trim()).not.toBe("");
      expect(found.where.trim()).not.toBe("");
      expect(found.who.trim()).not.toBe("");
      expect(found.checked.trim()).not.toBe("");
      expect(found.blocks.length).toBeGreaterThan(0);
      expect(found.blocks.every((block) => block.trim() !== "")).toBe(true);
      expect(found.refusal.trim()).not.toBe("");
    }
  });

  it("holds person-written texts only, and names the factory's own labels apart", () => {
    const names = FACTORY_SET_LABELS.map((label) => label.name);
    for (const found of PERSON_TEXTS) expect(names).not.toContain(found.text);
    // Every writer label is an entry; every label the factory sets is on the second list.
    for (const label of [
      PLAN_LABELS.run,
      PLAN_LABELS.approved,
      PLAN_LABELS.stop,
      IMPLEMENT_LABEL,
    ]) {
      expect(PERSON_TEXTS.map((found) => found.text)).toContain(label.name);
    }
    for (const label of [PLAN_LABELS.ready, PLAN_LABELS.planning, PLAN_LABELS.building]) {
      expect(names).toContain(label.name);
    }
    for (const label of Object.values(STATE_LABELS)) expect(names).toContain(label.name);
    expect(names).toContain(SELF_FILED_LABEL);
    // No text is listed twice.
    expect(new Set(PERSON_TEXTS.map((found) => found.text)).size).toBe(PERSON_TEXTS.length);
  });

  it("says the captain's mention takes maintain or admin access or organization membership", () => {
    const said = words(CAPTAIN_COMMAND);
    expect(said).toContain("maintain");
    expect(said).toContain("admin");
    expect(said).toContain("organization");
    expect(entry(CAPTAIN_COMMAND).written).toBe("mention");
  });

  it("says `implement: run` builds a scoped issue without a plan, and refuses one with a board", () => {
    const said = words(IMPLEMENT_LABEL.name);
    expect(said).toContain("without a plan");
    expect(said).toContain("already has a board");
    expect(entry(IMPLEMENT_LABEL.name).written).toBe("label");
  });

  it("follows the re-plan checks of `plan: run`", () => {
    const said = words(PLAN_LABELS.run.name);
    expect(said).toContain("plan it again");
    for (const phrase of [
      "building",
      "in review",
      "fixing",
      "stopped",
      PLAN_LABELS.stop.name,
      "status",
    ]) {
      expect(said).toContain(phrase);
    }
    expect(said).toContain("budget");
  });

  it("covers the plan box, the done box, the build line and the author's reply", () => {
    expect(entry(PLAN_BOX_TEXT).written).toBe("box");
    expect(entry(doneLabel("tNN")).written).toBe("box");
    expect(entry(personBuildLineText("<n>", "t<NN>")).written).toBe("body-line");
    const reply = entry(AUTHOR_REPLY_TEXT);
    expect(reply.written).toBe("author-reply");
    expect(reply.where).toContain(STATE_LABELS.needsInfo.name);
    expect(entry(questionLine("qN")).written).toBe("quote-reply");
    expect(entry(taskLine("tNN")).written).toBe("quote-reply");
  });

  it("says a skip label is a person's to add and take off, and only triage reads `triage: skip`", () => {
    for (const label of [REVIEW_SKIP_LABEL, REBASE_SKIP_LABEL, TRIAGE_SKIP_LABEL]) {
      const found = entry(label);
      expect(found.written).toBe("label");
      expect(found.blocks.join(" ")).toContain("only a person takes it off");
    }
    // The plan agent's routes never read `triage: skip`: only triage ignores the issue for it.
    const where = entry(TRIAGE_SKIP_LABEL).where;
    expect(where).toContain("keeps triage off");
    expect(where).not.toContain("plan agent");
  });

  it("gives every entry at least one agent, from the agents' list", () => {
    for (const found of PERSON_TEXTS) {
      expect(found.agents.length).toBeGreaterThan(0);
      for (const agent of found.agents) expect(COMMAND_AGENTS).toContain(agent);
      // The captain may be asked about any of them, so its prompt renders every entry.
      expect(found.agents).toContain("captain");
    }
  });
});

describe("renderCommands", () => {
  it("gives every agent a non-empty share", () => {
    for (const agent of COMMAND_AGENTS) {
      expect(personTextsFor(agent).length).toBeGreaterThan(0);
      expect(renderCommands(agent).trim()).not.toBe("");
    }
  });

  it("gives the captain every person-written entry and every label the factory sets", () => {
    const rendered = renderCommands("captain");
    expect(personTextsFor("captain")).toHaveLength(PERSON_TEXTS.length);
    for (const found of PERSON_TEXTS) expect(rendered).toContain(`\`${found.text}\``);
    for (const label of FACTORY_SET_LABELS) expect(rendered).toContain(`\`${label.name}\``);
    expect(rendered).toContain("Labels the factory sets itself");
  });

  it("renders one agent's own entries, and not another agent's alone", () => {
    const plan = renderCommands("plan");
    for (const found of personTextsFor("plan")) expect(plan).toContain(`\`${found.text}\``);
    expect(plan).not.toContain(`\`${CAPTAIN_COMMAND}\``);
    expect(plan).not.toContain(`\`${REVIEW_COMMAND}\``);

    const triage = renderCommands("triage");
    for (const found of personTextsFor("triage")) expect(triage).toContain(`\`${found.text}\``);
    expect(triage).not.toContain(`\`${MERGE_COMMAND}\``);

    // bump-deps' own pull request is reviewed like any other, and a maintainer may keep the
    // factory off it; that is its share.
    expect(renderCommands("bump-deps")).toContain(`\`${REVIEW_SKIP_LABEL}\``);
  });

  it("states each entry's fields in the rendered Markdown", () => {
    const rendered = renderCommands("captain");
    for (const found of PERSON_TEXTS) {
      expect(rendered).toContain(`Where: ${found.where}.`);
      expect(rendered).toContain(`Who: ${found.who}.`);
      expect(rendered).toContain(`Checked: ${found.checked}.`);
      expect(rendered).toContain(`Blocked by: ${found.blocks.join("; ")}.`);
      expect(rendered).toContain(`Refused with: ${found.refusal}.`);
    }
  });
});
