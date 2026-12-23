/**
 * The triage state labels. An issue carries at most one; the factory sets it at the start
 * and end of a run, re-reading the issue first, so a maintainer can change it any time. A
 * comment's run sets none at its start, and none at all when the comment changes nothing.
 */
import type { OwnLogins } from "../app-logins.ts";
import type { RepositoryConfig } from "../environment.ts";
import { FACTORY_LABEL_PREFIX } from "../filing/labels.ts";
import type { LabelSpec } from "../github.ts";
import { isImplementLabel, isPlanLabel } from "../plan/webhook.ts";
import { hasLabel, isBot, labelNames, type User } from "../webhook.ts";
import type { Investigation } from "./report.ts";

export const STATE_LABELS = {
  inProgress: {
    name: "triage: in progress",
    color: "fbca04",
    description: "The factory is triaging this issue",
  },
  needsInfo: {
    name: "triage: needs info",
    color: "d876e3",
    description: "The factory needs more details; the author's reply reruns triage",
  },
  confirmed: {
    name: "triage: confirmed",
    color: "d93f0b",
    description: "The factory reproduced this bug",
  },
  notReproduced: {
    name: "triage: not reproduced",
    color: "c5def5",
    description: "The factory could not reproduce this",
  },
  accept: {
    name: "triage: accept",
    color: "c2e0c6",
    description: "The factory recommends this feature; its code owner decides",
  },
  decline: {
    name: "triage: decline",
    color: "f9d0c4",
    description: "The factory recommends against this feature; its code owner decides",
  },
  discuss: {
    name: "triage: discuss",
    color: "bfdadc",
    description: "This feature needs a maintainer's decision; its code owner decides",
  },
  done: {
    name: "triage: done",
    color: "ededed",
    description: "The factory triaged this issue",
  },
  failed: {
    name: "triage: failed",
    color: "b60205",
    description: "The factory's triage run failed",
  },
} as const satisfies Record<string, LabelSpec>;

export type TriageState = keyof typeof STATE_LABELS;

/** Set by maintainers to keep the factory off an issue. The factory never adds it. */
export const SKIP_LABEL = "triage: skip";

/** Labels starting with this belong to the factory; the agent may not choose them. */
const TRIAGE_PREFIX = "triage:";

/** Most classification labels one run adds, besides its priority and area labels. */
export const MAX_CLASSIFICATION_LABELS = 5;

export function isTriageLabel(name: string): boolean {
  return name.trim().toLowerCase().startsWith(TRIAGE_PREFIX);
}

/**
 * The label families another agent of the factory owns: `merge:` (the merge queue's `merge: run`),
 * `review:` (`review: skip`) and `rebase:` (`rebase: skip`). Each one tells an agent what to do
 * on the issue or pull request, so a classification label never comes from one: only a person
 * sets them, and no model's choice may add one.
 */
const AGENT_PREFIXES = ["merge:", "review:", "rebase:"];

/** Whether `name` is one of those labels, whatever case the repository spells it in. */
export function isAgentLabel(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return AGENT_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

/**
 * Whether `name` is one of the factory's own labels (`factory: self-filed`, and the ones the
 * sweep files its reports with): the factory sets them, and no agent may choose one.
 */
export function isFactoryLabel(name: string): boolean {
  return name.trim().toLowerCase().startsWith(FACTORY_LABEL_PREFIX);
}

/** Factory labels that maintainers set, which are not states. */
const MAINTAINER_LABELS = [SKIP_LABEL].map((name) => name.toLowerCase());

/** The state labels to remove so that only `state` remains. `triage: skip` is kept. */
export function staleStateLabels(current: readonly string[], state: TriageState): string[] {
  const keep = STATE_LABELS[state].name.toLowerCase();
  return current.filter(
    (label) =>
      isTriageLabel(label) &&
      label.toLowerCase() !== keep &&
      !MAINTAINER_LABELS.includes(label.toLowerCase()),
  );
}

/** The issue's first `plan:` or `implement:` label, which hands it to the plan agent, if any. */
export function planLabel(current: readonly string[]): string | null {
  return current.find((label) => isPlanLabel(label) || isImplementLabel(label)) ?? null;
}

/**
 * What a run does once a `plan:` or `implement:` label hands the issue to the plan agent: it
 * stops, posting nothing, and removes only `triage: in progress`, the label it set, if it is
 * still there. `current` is the issue's labels now, and `addedSince` the labels added since the
 * run loaded the issue, from its events: the plan agent removes its own labels as it goes
 * (`plan: run` when a plan run starts), so a hand-off can leave no `plan:` label behind. Null
 * when the issue is still triage's.
 */
export function planHandOff(
  current: readonly string[],
  addedSince: readonly string[],
): { label: string; remove: string[] } | null {
  const label = planLabel(current) ?? planLabel(addedSince);
  if (label === null) return null;
  const inProgress = STATE_LABELS.inProgress.name.toLowerCase();
  return { label, remove: current.filter((name) => name.toLowerCase() === inProgress) };
}

/**
 * The state an earlier run left on the issue, which a `comment` trigger's run keeps when its
 * model judges that the comment changes nothing; null when there is none to keep (never triaged,
 * in progress or failed), and the run then triages the issue as any other.
 */
export function keptState(current: readonly string[]): TriageState | null {
  for (const [state, spec] of Object.entries(STATE_LABELS) as [TriageState, LabelSpec][]) {
    if (state === "inProgress" || state === "failed") continue;
    if (hasLabel(current, spec.name)) return state;
  }
  return null;
}

/** A feature request's state, by recommendation. One without a recommendation is discussed. */
const FEATURE_STATES = {
  accept: "accept",
  decline: "decline",
  discuss: "discuss",
  none: "discuss",
} as const satisfies Record<Investigation["feature"]["recommendation"], TriageState>;

/** The state an investigation ends in. Decided here, not by the agent. */
export function finalState(investigation: Investigation): TriageState {
  if (investigation.reproduction.status === "needs-info") return "needsInfo";
  if (investigation.kind === "feature") {
    return FEATURE_STATES[investigation.feature.recommendation];
  }
  if (investigation.kind !== "bug") return "done";
  switch (investigation.reproduction.status) {
    case "reproduced":
      return "confirmed";
    case "not-reproduced":
      return "notReproduced";
    case "not-applicable":
      return "done";
  }
}

/**
 * The repository's own label families (`labels.priority_prefix`, `labels.area_prefix` in its
 * config, `readRepositoryConfig()`): its priority labels and its area labels start with these.
 * A family without a prefix is not one, and its labels are classification labels like any other.
 */
export interface LabelRules {
  priorityPrefix: string | null;
  areaPrefix: string | null;
}

/** The rules of a repository that sets no prefix: today's classification labels alone. */
export const NO_LABEL_RULES: LabelRules = { priorityPrefix: null, areaPrefix: null };

/** The label families of a repository's config (`labels`). */
export function labelRules(labels: RepositoryConfig["labels"]): LabelRules {
  return { priorityPrefix: labels.priority_prefix, areaPrefix: labels.area_prefix };
}

/** Most area labels one run adds, with an area prefix. */
export const MAX_AREA_LABELS = 3;

/** Which family a label belongs to under `rules`; the priority prefix is tried first. */
export function labelFamily(name: string, rules: LabelRules): "priority" | "area" | "other" {
  const lower = name.trim().toLowerCase();
  const starts = (prefix: string | null) =>
    prefix !== null && lower.startsWith(prefix.toLowerCase());
  if (starts(rules.priorityPrefix)) return "priority";
  if (starts(rules.areaPrefix)) return "area";
  return "other";
}

/** How `selectClassificationLabels()` picks, besides the agent's choices. */
export interface LabelSelection {
  /** Most classification labels outside the priority and area families. */
  max?: number;
  /** The repository's label families. */
  rules?: LabelRules;
  /** The issue's labels now: one already in the priority family keeps the run from adding one. */
  current?: readonly string[];
}

/**
 * The agent's label choices that the factory applies: labels the repository already has
 * (spelled as the repository spells them), never a `triage:`, `plan:`, `implement:`,
 * `merge:`, `review:`, `rebase:` or `factory:` label. The plan two hand the issue to the plan
 * agent, and the agent three to the merge queue or to review, which only a writer sets; the
 * comment names the one triage suggests. The factory's own labels are its record that it
 * filed the issue, which no agent's choice may change. With the repository's prefixes
 * (`LabelRules`), it applies the first priority label chosen, unless the issue has one already,
 * and at most `MAX_AREA_LABELS` area labels; at most `max` of the rest.
 */
export function selectClassificationLabels(
  requested: readonly string[],
  repoLabels: readonly string[],
  { max = MAX_CLASSIFICATION_LABELS, rules = NO_LABEL_RULES, current = [] }: LabelSelection = {},
): string[] {
  const byLowerName = new Map(repoLabels.map((name) => [name.toLowerCase(), name]));
  const limits = {
    priority: current.some((name) => labelFamily(name, rules) === "priority") ? 0 : 1,
    area: MAX_AREA_LABELS,
    other: max,
  };
  const counts = { priority: 0, area: 0, other: 0 };
  const selected: string[] = [];
  for (const request of requested) {
    const name = byLowerName.get(request.trim().toLowerCase());
    if (
      !name ||
      isTriageLabel(name) ||
      isPlanLabel(name) ||
      isImplementLabel(name) ||
      isAgentLabel(name) ||
      isFactoryLabel(name)
    ) {
      continue;
    }
    if (selected.includes(name)) continue;
    const family = labelFamily(name, rules);
    if (counts[family] === limits[family]) continue;
    counts[family] += 1;
    selected.push(name);
  }
  return selected;
}

/** What the fast path reads of an issue: who wrote it, and the labels it carries. */
export interface FastPathIssue {
  user?: User;
  labels?: ({ name?: string } | string)[];
}

/**
 * Whether triage's fast path may build an issue without waiting for a writer's `plan: approved`.
 * Never an issue the App wrote: those are the factory's own reports, filed for a person to
 * decide. Never one carrying a `factory:` label either, whatever case the repository spells it
 * in. `own` is the deployment's own App logins (`connectApp()`: the current App's and any former
 * App's), so an issue a former App filed is refused too; a lone login is the current App's alone.
 * Without it, any bot's issue is refused, so a caller with no login at hand still never builds the
 * factory's own.
 */
export function fastPathAllowed(issue: FastPathIssue, own?: string | OwnLogins): boolean {
  const author = issue.user?.login.toLowerCase();
  const logins = typeof own === "string" ? [own] : own;
  const ownIssue =
    logins === undefined
      ? isBot(issue.user)
      : logins.some((login) => login.toLowerCase() === author);
  if (ownIssue) return false;
  return !labelNames(issue.labels ?? []).some(isFactoryLabel);
}
