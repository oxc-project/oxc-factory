/** Every text the factory posts. Agent text goes through `markdown.ts` first. */
import { COMMANDS } from "./commands.ts";
import { bodyCode, code, comment as safe, fence, neutralize } from "./markdown.ts";
import { approves } from "./policy.ts";
import type { BuildReport, Check, Finding, Item, ReviewReport, State } from "./types.ts";

/** Marks what the factory opened itself, so its own issues are not taken for a stranger's. */
export const OWN = "<!-- oxc-factory:own -->";

export const STATES: Record<State, string> = {
  new: "Triage",
  waiting: "Waiting for a person",
  planning: "Planning",
  tracking: "In progress",
  ready: "Ready to build",
  building: "Building",
  verifying: "Verifying",
  reviewing: "In review",
  merging: "Merging",
  watching: "Merged, watching the default branch",
  done: "Done",
  "needs-human": "Needs a person",
};

const details = (summary: string, body: string) =>
  `<details><summary>${summary}</summary>\n\n${body}\n\n</details>`;

export function issueStatus(item: Item, children: readonly Item[]): string {
  const { triage, plan } = item.data;
  // One task that waits for a person is what a reader must see, however busy the others are.
  const stuck = item.state === "tracking" && children.some((c) => c.state === "needs-human");
  const state = stuck ? "needs-human" : item.state;
  const parts = [`**${STATES[state]}**${item.note ? `: ${safe(item.note)}` : ""}`];
  if (triage && triage.summary !== item.note) parts.push(safe(triage.summary));
  if (plan?.summary && plan.summary !== item.note) parts.push(safe(plan.summary));
  if (children.length > 0) {
    parts.push(
      children
        .map((task) => {
          const pull = task.data.pr ? ` (#${task.data.pr})` : "";
          const note = task.note ? `: ${safe(task.note).replaceAll("\n", " ").slice(0, 300)}` : "";
          const box = task.state === "done" ? "x" : " ";
          return `- [${box}] ${safe(task.title)}${pull}. ${STATES[task.state]}${note}`;
        })
        .join("\n"),
    );
  }
  if (triage?.cause) parts.push(details("Cause", safe(triage.cause)));
  if (triage?.evidence) parts.push(details("Evidence", fence(triage.evidence)));
  if (state === "waiting" || state === "needs-human") {
    const useful = state === "waiting" ? (["approve", "stop"] as const) : (["retry"] as const);
    parts.push(useful.map((name) => `\`/${name}\`: ${COMMANDS[name]}.`).join(" "));
  }
  return parts.join("\n\n");
}

export function questions(list: readonly string[]): string {
  return `To go on, the factory needs to know:\n\n${list.map((text, i) => `${i + 1}. ${safe(text)}`).join("\n")}`;
}

/** A pull request body can become a commit message, so closing keywords are defused too. */
export function pullBody(input: {
  issue: number | null;
  report: BuildReport;
  checks: readonly Check[];
  proven: boolean;
  outside: readonly string[];
}): string {
  const { issue, report, checks, proven, outside } = input;
  const parts = [neutralize(report.summary)];
  if (issue !== null) parts.push(`Part of #${issue}.`);
  const proof = report.testCommand
    ? `${bodyCode(report.testCommand)} passes with this change${proven ? " and fails without it" : ""}. The factory ran it both ways.`
    : "This change adds no test.";
  parts.push(`**Proof:** ${proof}`);
  if (checks.length > 0) {
    const list = checks.map((check) => `- ${neutralize(check.behavior)}`).join("\n");
    parts.push(details("Acceptance checks, written before the change", list));
  }
  if (outside.length > 0) {
    parts.push(
      `Outside the planned paths: ${outside
        .slice(0, 20)
        .map((p) => bodyCode(p))
        .join(", ")}.`,
    );
  }
  return parts.join("\n\n");
}

/** GitHub refuses a longer review, and then the whole report would be lost. */
const MAX_REVIEW = 60_000;

export function reviewBody(
  report: ReviewReport,
  risk: string,
  inline: (f: Finding) => boolean,
): string {
  const verdict = approves(report.findings) ? "No blocking problem found." : "This needs changes.";
  const rest = report.findings.filter((finding) => !inline(finding));
  const parts = [`**${verdict}** Risk: ${risk}.`, safe(report.assessment)];
  if (rest.length > 0) {
    parts.push(
      rest
        .map((f) => {
          const place = code(f.line ? `${f.path}:${f.line}` : f.path);
          return `- **${f.severity}** ${place} ${safe(f.title)}\n\n  ${safe(f.body).replaceAll("\n", "\n  ")}`;
        })
        .join("\n"),
    );
  }
  const text = parts.join("\n\n");
  return text.length <= MAX_REVIEW ? text : `${text.slice(0, MAX_REVIEW)}\n\n[Cut: too long.]`;
}

export const findingBody = (f: Finding): string =>
  `**${f.severity}: ${safe(f.title)}**\n\n${safe(f.body)}`;

export const ownIssue = (body: string): string => `${OWN}\n${safe(body)}`;
export const reply = (text: string): string => safe(text);

export function revertBody(pr: number): string {
  return `Reverts #${pr}. The default branch failed its checks after that merge, and passed before it.`;
}
