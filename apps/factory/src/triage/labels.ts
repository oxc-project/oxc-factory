import { isImplementLabel } from "../implement/labels.ts";
import { isPlanLabel } from "../plan/webhook.ts";
/**
 * The triage state labels. An issue carries at most one; the factory sets it at the start
 * and end of every run, re-reading the issue first, so a maintainer can change it any time.
 */
import type { LabelSpec } from "../github.ts";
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

/** An issue classification can never add a factory-owned label. */
export function isFactoryLabel(name: string): boolean {
  return isTriageLabel(name) || isPlanLabel(name) || isImplementLabel(name);
}

/** Removes old triage state without touching the maintainer's skip. */
export function staleStateLabels(current: readonly string[], state: TriageState): string[] {
  const keep = STATE_LABELS[state].name.toLowerCase();
  return current.filter(
    (label) => isTriageLabel(label) && ![keep, SKIP_LABEL].includes(label.toLowerCase()),
  );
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
 * (spelled as the repository spells them), never a factory-owned label, at most `max`.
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
    if (!name || isFactoryLabel(name) || selected.includes(name)) continue;
    selected.push(name);
    if (selected.length === max) break;
  }
  return selected;
}
