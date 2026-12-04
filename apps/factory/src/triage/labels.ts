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
  featureProposed: {
    name: "triage: feature proposed",
    color: "0e8a16",
    description: "The factory opened a pull request implementing this approved feature",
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

/**
 * Added by an assignee who can push, to approve a feature request for implementation. The
 * factory removes it when the implement run ends, so adding it again retries.
 */
export const IMPLEMENT_LABEL: LabelSpec = {
  name: "triage: implement",
  color: "5319e7",
  description: "An assignee approved this feature; the factory implements it",
};

/** Labels starting with this belong to the factory; the agent may not choose them. */
const TRIAGE_PREFIX = "triage:";

/** Most classification labels one run adds. */
export const MAX_CLASSIFICATION_LABELS = 5;

export function isTriageLabel(name: string): boolean {
  return name.trim().toLowerCase().startsWith(TRIAGE_PREFIX);
}

/** Factory labels that maintainers set, which are not states. */
const MAINTAINER_LABELS = [SKIP_LABEL, IMPLEMENT_LABEL.name].map((name) => name.toLowerCase());

/**
 * The state labels to remove so that only `state` remains. `triage: skip` and
 * `triage: implement` are kept.
 */
export function staleStateLabels(current: readonly string[], state: TriageState): string[] {
  const keep = STATE_LABELS[state].name.toLowerCase();
  return current.filter(
    (label) =>
      isTriageLabel(label) &&
      label.toLowerCase() !== keep &&
      !MAINTAINER_LABELS.includes(label.toLowerCase()),
  );
}

/** The issue's state label now, if it has one, ignoring `triage: in progress`. */
export function currentState(labels: readonly string[]): TriageState | null {
  for (const [state, spec] of Object.entries(STATE_LABELS)) {
    if (state !== "inProgress" && labels.some((l) => l.toLowerCase() === spec.name)) {
      return state as TriageState;
    }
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
 * (spelled as the repository spells them), never a `triage:` label, at most `max`.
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
    if (!name || isTriageLabel(name) || selected.includes(name)) continue;
    selected.push(name);
    if (selected.length === max) break;
  }
  return selected;
}
