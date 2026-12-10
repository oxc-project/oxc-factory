/**
 * The triage state labels. An issue carries at most one; the factory sets it at the start
 * and end of every run, re-reading the issue first, so a maintainer can change it any time.
 */
import type { LabelSpec } from "../github.ts";
import { isImplementLabel, isPlanLabel } from "../plan/webhook.ts";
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
  fixProposed: {
    name: "triage: fix proposed",
    color: "0e8a16",
    description: "The factory opened a pull request with a fix",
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

/** Most classification labels one run adds. */
export const MAX_CLASSIFICATION_LABELS = 5;

export function isTriageLabel(name: string): boolean {
  return name.trim().toLowerCase().startsWith(TRIAGE_PREFIX);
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

/** A feature request's state, by recommendation. One without a recommendation is discussed. */
const FEATURE_STATES = {
  accept: "accept",
  decline: "decline",
  discuss: "discuss",
  none: "discuss",
} as const satisfies Record<Investigation["feature"]["recommendation"], TriageState>;

/** The state an investigation ends in. Decided here, not by the agent. */
export function finalState(investigation: Investigation, prOpened: boolean): TriageState {
  if (prOpened) return "fixProposed";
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
 * The agent's label choices that the factory applies: labels the repository already has
 * (spelled as the repository spells them), never a `triage:`, `plan:` or `implement:` label,
 * at most `max`. The last two hand the issue to the plan agent, which only a writer does; the
 * comment names the one triage suggests.
 */
export function selectClassificationLabels(
  requested: readonly string[],
  repoLabels: readonly string[],
  max = MAX_CLASSIFICATION_LABELS,
): string[] {
  const byLowerName = new Map(repoLabels.map((name) => [name.toLowerCase(), name]));
  const selected: string[] = [];
  for (const request of requested) {
    const name = byLowerName.get(request.trim().toLowerCase());
    if (!name || isTriageLabel(name) || isPlanLabel(name) || isImplementLabel(name)) continue;
    if (selected.includes(name)) continue;
    selected.push(name);
    if (selected.length === max) break;
  }
  return selected;
}
