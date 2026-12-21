import { describe, expect, it } from "vite-plus/test";
import { buildBranch } from "./branches.ts";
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
import { PLAN_COMMAND, parsePlanCommand, planCommandText } from "./plan/amend-command.ts";
import { PLAN_BOX_TEXT, questionLine, taskLine } from "./plan/answers.ts";
import { MAX_TASKS } from "./plan/board.ts";
import { renderAnswerNotes, renderCarryRefused } from "./plan/report.ts";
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
  planCommandText("add"),
  planCommandText("edit"),
  planCommandText("drop"),
  planCommandText("confirm"),
  AUTHOR_REPLY_TEXT,
];

/** The four `/plan` commands' entries' texts. */
const PLAN_COMMANDS = [
  planCommandText("add"),
  planCommandText("edit"),
  planCommandText("drop"),
  planCommandText("confirm"),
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

  it("says which layer drops a merge request, and that only a kept run replies", () => {
    // The route and the queue drop in silence, so the label stays; only a run that started
    // and then refused posts the factory's own words and takes the label off.
    for (const text of [MERGE_LABEL, MERGE_COMMAND]) {
      const found = entry(text);
      expect(found.refusal).toContain("silence when the route");
      expect(found.refusal).toContain("in the factory's own words");
      expect(found.refusal).toContain("when a kept run refuses");
      expect(found.blocks.join(" ")).toContain("the route drops");
      expect(found.blocks.join(" ")).toContain("the run ends with a comment");
    }
    // `merge: run`: the route drops a draft, a closed pull request, a build branch and the
    // skip label in silence, and the queue drops a label by someone who cannot push the same
    // way, so the label stays for a person to add again.
    const said = entry(MERGE_LABEL).blocks.join(" ");
    expect(said).toContain(
      "or a bot's label event: the route drops the delivery in silence, and the label stays",
    );
    expect(said).toContain(
      "the queue drops it in silence before it keeps an entry, and the label stays",
    );
    // `/merge`: extra text, `rebase: skip` and a bot's comment never reach a run.
    const command = entry(MERGE_COMMAND).blocks.join(" ");
    expect(command).toContain("extra text");
    expect(command).toContain(REBASE_SKIP_LABEL);
    expect(command).toContain("a bot's comment");
    expect(command).toContain("a closed pull request: the route drops the comment in silence");
  });

  it("says a label's route and queue drop it in silence, and only a kept run comments", () => {
    for (const text of [PLAN_LABELS.run.name, PLAN_LABELS.approved.name, IMPLEMENT_LABEL.name]) {
      const found = entry(text);
      const said = found.blocks.join(" ");
      // A bot's label event never reaches a run: the route drops it in silence, and the
      // label stays.
      expect(said).toContain("a bot's label event");
      expect(said).toContain("the route drops");
      expect(said).toContain("the label stays");
      // The queue drops a label by someone who cannot push while another run holds it, and
      // the label stays; a run that starts refuses it with a comment.
      expect(said).toContain("the queue drops it in silence while another run holds the queue");
      expect(found.refusal).toContain("silence when the route or the queue drops the label");
      expect(found.refusal).toContain("when a kept run refuses");
    }
    // The label removed before the run reads it is a skip: the run stops in silence.
    expect(entry(PLAN_LABELS.run.name).blocks.join(" ")).toContain(
      "the label removed before the run reads the issue: the run stops in silence",
    );
    // A pull request or a closed issue never starts an implement run.
    expect(entry(IMPLEMENT_LABEL.name).blocks.join(" ")).toContain(
      "a pull request, or a closed issue: the route drops the delivery in silence",
    );
  });

  it("names a skip label in backticks in a `Blocked by` line", () => {
    for (const label of [REVIEW_SKIP_LABEL, REBASE_SKIP_LABEL, TRIAGE_SKIP_LABEL]) {
      for (const found of PERSON_TEXTS) {
        for (const block of found.blocks) {
          if (!block.includes(label)) continue;
          expect(block).toContain(`\`${label}\``);
        }
      }
    }
  });

  it("builds the fix request's build branch from `buildBranch()`", () => {
    const where = entry(FIX_COMMAND).where;
    expect(where).toContain(buildBranch(42, "tNN"));
    expect(where).toContain("buildBranch()");
    expect(where).not.toContain("factory/build-<");
  });

  it("says a refused answer or feedback gets a notes comment, never silence", () => {
    for (const text of [PLAN_BOX_TEXT, questionLine("qN"), taskLine("tNN")]) {
      const refusal = entry(text).refusal;
      expect(refusal).not.toContain("silence");
      expect(refusal).toContain("a notes comment in the factory's own words");
      expect(refusal).toContain(`\`${renderAnswerNotes.name}()\``);
      expect(refusal).toContain("not record");
    }
    // A tick is undone by the next render, and the answer run posts the notes comment itself.
    for (const text of [PLAN_BOX_TEXT, questionLine("qN"), taskLine("tNN")]) {
      expect(entry(text).refusal).toContain(
        "a tick that is not recorded is also undone on the next render",
      );
    }
    const notes = renderAnswerNotes("<!-- marker -->", ["no answer below the quote"]);
    expect(notes).toContain("Some answers or task feedback were not recorded");
    expect(notes).toContain("no answer below the quote");
  });

  it("says feedback alone re-plans only the tasks it names, and a broader change is refused", () => {
    const found = entry(taskLine("tNN"));
    const said = [found.where, ...found.blocks, found.refusal].join(" ");
    expect(said).toContain("only the tasks it names");
    expect(said).toContain("broader change");
    expect(said).toContain(`\`${renderCarryRefused.name}()\``);
    expect(said).toContain("the board stands as it was");
    // The carry run's refusal comment says the same, with the planner's reason as data.
    const refused = renderCarryRefused({ runId: "run-1", reason: "It needs a new task" });
    expect(refused).toContain("broader change");
    expect(refused).toContain("this board stands");
    expect(refused).toContain("It needs a new task");
  });

  it("holds the four /plan commands, each a first line the parser reads", () => {
    for (const text of PLAN_COMMANDS) {
      const found = entry(text);
      expect(found.text.startsWith(`${PLAN_COMMAND} `)).toBe(true);
      expect(found.written).toBe("first-line");
      expect(found.agents).toEqual(["captain", "plan"]);
      expect(found.who).toBe("anyone who can push to the repository");
      expect(found.checked).toContain("`hasWriteAccess()`");
      expect(found.checked).toContain("sha256");
      const said = found.blocks.join(" ");
      // The amend run acts on drop; the others are answered with a note until their paths land.
      if (text === planCommandText("drop")) {
        expect(said).not.toContain("does not run this command yet");
      } else {
        expect(found.blocks[0]).toContain("does not run this command yet");
      }
      expect(said).toContain("title or body changed");
      expect(said).toContain("no approved board");
      expect(said).toContain(PLAN_LABELS.stop.name);
      expect(said).toContain("on hold");
      expect(said).toContain("edited after the factory received it");
      expect(said).toContain("a bot's comment");
      // A bot or someone who cannot push gets no reply; a refusal is a fixed note.
      expect(found.refusal).toContain("no reply at all");
      expect(found.refusal).toContain("`amendRefusalBody()`");
      expect(found.refusal).toContain("never the writer's");
      const filled = text.replace("tNN", "t01").replace("<text>", "Do it");
      expect(parsePlanCommand(filled)).not.toBeNull();
    }
    expect(words(planCommandText("add"))).toContain(`${MAX_TASKS} tasks`);
    expect(words(planCommandText("add"))).toContain("existing build branch or pull request");
    for (const text of [planCommandText("edit"), planCommandText("drop")]) {
      expect(words(text)).toContain(`\`${FIX_COMMAND}\` on its pull request`);
      expect(words(text)).toContain("open a new issue");
    }
    expect(words(planCommandText("edit"))).toContain("drop it and add a new one");
    expect(words(planCommandText("drop"))).toContain("the refusal names them");
    expect(words(planCommandText("confirm"))).toContain("does not wait for a confirm");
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
