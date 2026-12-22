/**
 * The captain's actions: the five writes one report may propose, each with its tier fixed in code,
 * the caps a report may not pass, and the verb gate (`docs/design/captain-agent.md` §3, §10 C and
 * G).
 *
 * The agent proposes; the Workflow does every write, in a step of its own, from this list and no
 * other. A skill guides the turn and can neither add an action nor change a tier: the list, the
 * tiers and the caps live here, and the schema is closed, so an action outside it fails the report
 * and the turn continues once with the schema error.
 */
import { z } from "zod";
import { IMPLEMENT_LABEL, PLAN_LABELS } from "../plan/webhook.ts";
import { CAPTAIN_COMMAND } from "./webhook.ts";

/** The actions a report may propose, in the order a prompt lists them. */
export const CAPTAIN_ACTION_NAMES = [
  "open_issue",
  "triage",
  "cross_reference",
  "implement_run",
  "plan_run",
] as const;

export type CaptainActionName = (typeof CAPTAIN_ACTION_NAMES)[number];

/**
 * What an action costs: a safe write, which the factory does once its own live checks pass, or an
 * approving action, which starts a build or a plan and so needs a maintainer's own request (§3,
 * §10 G).
 */
export type CaptainActionTier = "safe-write" | "approving";

/** Each action's tier, fixed in code: a skill never changes one. */
export const CAPTAIN_ACTION_TIERS: Readonly<Record<CaptainActionName, CaptainActionTier>> = {
  open_issue: "safe-write",
  triage: "safe-write",
  cross_reference: "safe-write",
  implement_run: "approving",
  plan_run: "approving",
};

/**
 * The approving actions: the two a request's own verb may ask for, without a tick (§10 G). Every
 * other approving action in §3 waits for a maintainer's tick, which is later work.
 */
export const CAPTAIN_APPROVING_ACTIONS = ["implement_run", "plan_run"] as const;

export type CaptainApprovingAction = (typeof CAPTAIN_APPROVING_ACTIONS)[number];

/**
 * The label an approving action adds, as GitHub spells it: `implement: run` for a build, `plan:
 * run` for a plan. The plan agent's own labels, so the run it starts reads the trigger the captain
 * hands on.
 */
export function captainLabel(action: CaptainApprovingAction): string {
  return action === "implement_run" ? IMPLEMENT_LABEL.name : PLAN_LABELS.run.name;
}

/** The tier `name` keeps. */
export function captainActionTier(name: CaptainActionName): CaptainActionTier {
  return CAPTAIN_ACTION_TIERS[name];
}

/** Whether `name` is an approving action, one that starts a build or a plan. */
export function isCaptainApprovingAction(name: CaptainActionName): name is CaptainApprovingAction {
  return CAPTAIN_ACTION_TIERS[name] === "approving";
}

/** Most issues one report may open: a request that needs more is a plan, not a list. */
export const MAX_OPEN_ISSUE_ACTIONS = 1;

/** Most issues one report may triage. */
export const MAX_TRIAGE_ACTIONS = 1;

/** Most cross-references one report may comment: enough to link a few, never to fan out. */
export const MAX_CROSS_REFERENCE_ACTIONS = 3;

/**
 * Most approving actions one report may hold, counted across `implement_run` and `plan_run`: one
 * request asks for one build or one plan.
 */
export const MAX_APPROVING_ACTIONS = 1;

const CAPS: Readonly<Record<CaptainActionName, number>> = {
  open_issue: MAX_OPEN_ISSUE_ACTIONS,
  triage: MAX_TRIAGE_ACTIONS,
  cross_reference: MAX_CROSS_REFERENCE_ACTIONS,
  implement_run: MAX_APPROVING_ACTIONS,
  plan_run: MAX_APPROVING_ACTIONS,
};

/** Most of `name` one report may hold. */
export function captainActionCap(name: CaptainActionName): number {
  return CAPS[name];
}

/** Which cap a report's actions pass: one name for each, so a log line carries no model text. */
export type CaptainActionProblem =
  | "too-many-open-issues"
  | "too-many-triage"
  | "too-many-cross-references"
  | "too-many-approving";

const REASONS: Readonly<Record<CaptainActionProblem, string>> = {
  "too-many-open-issues": `at most ${MAX_OPEN_ISSUE_ACTIONS} open_issue action per report`,
  "too-many-triage": `at most ${MAX_TRIAGE_ACTIONS} triage action per report`,
  "too-many-cross-references": `at most ${MAX_CROSS_REFERENCE_ACTIONS} cross_reference actions per report`,
  "too-many-approving": `at most ${MAX_APPROVING_ACTIONS} approving action per report: implement_run or plan_run, never both`,
};

/** Why `problem` refused a report's actions, as one fixed phrase. */
export function captainActionProblemReason(problem: CaptainActionProblem): string {
  return REASONS[problem];
}

/** `actions`, counted by name. */
function countActions(
  actions: readonly CaptainAction[],
): Readonly<Record<CaptainActionName, number>> {
  const counts: Record<CaptainActionName, number> = {
    open_issue: 0,
    triage: 0,
    cross_reference: 0,
    implement_run: 0,
    plan_run: 0,
  };
  for (const action of actions) counts[action.action] += 1;
  return counts;
}

/**
 * The cap `actions` passes, or null when the report may hold them: at most one `open_issue`, one
 * approving action, one `triage` and three `cross_reference` (the direction's decision 5).
 */
export function captainActionsProblem(
  actions: readonly CaptainAction[],
): CaptainActionProblem | null {
  const counts = countActions(actions);
  if (counts.open_issue > MAX_OPEN_ISSUE_ACTIONS) return "too-many-open-issues";
  if (counts.triage > MAX_TRIAGE_ACTIONS) return "too-many-triage";
  if (counts.cross_reference > MAX_CROSS_REFERENCE_ACTIONS) return "too-many-cross-references";
  if (counts.implement_run + counts.plan_run > MAX_APPROVING_ACTIONS) return "too-many-approving";
  return null;
}

/** An issue or pull request number in this repository, which the Workflow reads live. */
const issueNumber = z.number().int().positive();

/**
 * The five actions, each a tagged object: the model chooses the action and its parameters, and the
 * tier comes from `CAPTAIN_ACTION_TIERS`, never from the report. Each object is strict, so a report
 * that names a `tier` of its own, or any other field, is refused.
 */
export const captainActionSchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("open_issue"),
      title: z
        .string()
        .describe(
          "The issue's title on one line: what is wrong, or what to build. The factory makes it safe to post",
        ),
      body: z
        .string()
        .describe(
          "The issue's body, Markdown: what you found, with the issue and pull request numbers, commits and paths it rests on",
        ),
      related: z
        .array(issueNumber)
        .optional()
        .describe(
          "Issue and pull request numbers in this repository the issue is about; the factory reads each live and links it. Leave it out when there are none",
        ),
      labels: z
        .array(z.string())
        .optional()
        .describe(
          "Classification labels the repository already has, such as `bug` or `documentation`. The factory refuses one it does not hold, and every factory label. Leave it out when none fits",
        ),
    })
    .strict(),
  z
    .object({
      action: z.literal("triage"),
      issue: issueNumber.describe("The number of an open issue in this repository to triage"),
    })
    .strict(),
  z
    .object({
      action: z.literal("cross_reference"),
      number: issueNumber.describe(
        "The number of an issue or pull request in this repository to comment on",
      ),
      note: z
        .string()
        .describe(
          "One line saying what the request found and how it bears on that issue or pull request; the factory posts it with a link to this reply",
        ),
    })
    .strict(),
  z
    .object({
      action: z.literal("implement_run"),
      issue: issueNumber.describe(
        "The number of an open issue in this repository with no plan branch and no plan or implement label: the issue you open in this report, or the one the request is on",
      ),
    })
    .strict(),
  z
    .object({
      action: z.literal("plan_run"),
      issue: issueNumber.describe(
        "The number of an open issue in this repository to plan, with no board under build: the issue you open in this report, or the one the request is on",
      ),
    })
    .strict(),
]);

export type CaptainAction = z.infer<typeof captainActionSchema>;

/**
 * A report's `actions`: the closed list above, and the caps. An action outside the list, or one
 * over a cap, fails the report, so the turn continues once with the schema error rather than doing
 * a write it may not.
 */
export const captainActionsSchema = z
  .array(captainActionSchema)
  .superRefine((actions, context) => {
    const problem = captainActionsProblem(actions);
    if (problem !== null) {
      context.addIssue({ code: "custom", message: captainActionProblemReason(problem) });
    }
  })
  .describe(
    "The writes you propose for the factory to do, each from the list the system prompt gives: at most one open_issue, one approving action, one triage and three cross_reference. Empty or left out when the request asks for no write",
  );

/**
 * The verbs a request may put first, and the approving action each one asks for (§10 G): a
 * maintainer's own word is what stands in for the tick.
 */
export const CAPTAIN_VERBS: Readonly<Record<string, CaptainApprovingAction>> = {
  fix: "implement_run",
  implement: "implement_run",
  plan: "plan_run",
  "re-plan": "plan_run",
};

/**
 * A leading mention, for a caller that hands this the whole comment rather than its request. It
 * ends where `isCaptainCommand()` says the mention ends, so `@oxc-captainfix` is no mention and
 * asks for no verb.
 */
const LEADING_MENTION = new RegExp(`^\\s*${CAPTAIN_COMMAND}(?=\\s|$)`, "i");

/** An optional "please" before the verb, with the punctuation a person may put after it. */
const PLEASE = /^\s*please\b[\s,;:.-]*/i;

/** Punctuation around a word: `Fix:` and `fix,` are the same verb. */
const AROUND_WORD = /^[^a-z-]+|[^a-z-]+$/g;

/**
 * The approving action `request` asks for, or null when its first word asks for neither: the first
 * word after the mention, case-insensitive, with an optional "please" before it. `fix` and
 * `implement` ask for `implement_run`, `plan` and `re-plan` for `plan_run`, and every other first
 * word asks for no approving action, so the run proposes none (constraint 2, t06).
 */
export function captainVerbAction(request: string): CaptainApprovingAction | null {
  const text = request.replace(LEADING_MENTION, "").replace(PLEASE, "").trimStart();
  const [first = ""] = text.split(/\s+/);
  const verb = first.toLowerCase().replace(AROUND_WORD, "");
  if (!Object.hasOwn(CAPTAIN_VERBS, verb)) return null;
  return CAPTAIN_VERBS[verb] ?? null;
}

/** What each action does, as a prompt says it in one line. */
const ACTION_SUMMARIES: Readonly<Record<CaptainActionName, string>> = {
  open_issue:
    "The factory opens one issue in this repository, with the title and body you wrote, the related numbers you named and the classification labels the repository holds.",
  triage:
    "The factory starts a triage of an open issue in this repository, as a writer's triage command does.",
  cross_reference:
    "The factory comments on one issue or pull request in this repository, with your one-line note and a link to this reply.",
  implement_run:
    "The factory starts a build of an open issue: it adds the label a maintainer would add, and the build takes your request as the maintainer's approval.",
  plan_run:
    "The factory starts a plan of an open issue: it adds the label a maintainer would add, and the planner takes your request as the maintainer's approval.",
};

/** One line per action, as a prompt lists it: its name, its tier, what it does and its cap. */
export function renderCaptainActions(): string {
  return CAPTAIN_ACTION_NAMES.map((name) => {
    const tier = CAPTAIN_ACTION_TIERS[name];
    const cap = CAPS[name];
    const limit = cap === 1 ? "At most one." : `At most ${cap}.`;
    return `- \`${name}\` (${tier}): ${ACTION_SUMMARIES[name]} ${limit}`;
  }).join("\n");
}

/** The caps as one sentence, for a prompt to state beside the list. */
export function renderCaptainActionCaps(): string {
  return `One report holds at most ${MAX_OPEN_ISSUE_ACTIONS} \`open_issue\`, ${MAX_APPROVING_ACTIONS} approving action (\`implement_run\` or \`plan_run\`), ${MAX_TRIAGE_ACTIONS} \`triage\` and ${MAX_CROSS_REFERENCE_ACTIONS} \`cross_reference\`. An action outside this list, or one over a cap, fails the report: the factory tells you the error and continues the turn once.`;
}

/**
 * The verbs as one sentence, for a prompt to state beside the list: each word, and the approving
 * action it asks for, built from `CAPTAIN_VERBS` so the prompt cannot drift from the gate.
 */
export function renderCaptainVerbs(): string {
  const groups = new Map<CaptainApprovingAction, string[]>();
  for (const [verb, action] of Object.entries(CAPTAIN_VERBS)) {
    groups.set(action, [...(groups.get(action) ?? []), `\`${verb}\``]);
  }
  return [...groups]
    .map(([action, verbs]) => `${verbs.join(" and ")} ask for \`${action}\``)
    .join(", and ");
}
