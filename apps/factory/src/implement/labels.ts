import type { LabelSpec } from "../github.ts";

/** The only implementation label a maintainer adds. It is consumed on acceptance. */
export const RUN_LABEL = "implement: run";

export const STATES = {
  running: {
    name: "implement: in progress",
    color: "fbca04",
    description: "The factory is implementing this feature",
  },
  ready: {
    name: "implement: ready for review",
    color: "0e8a16",
    description: "A verified implementation pull request is open",
  },
  attention: {
    name: "implement: needs attention",
    color: "b60205",
    description: "Implementation needs a maintainer's attention",
  },
} as const satisfies Record<string, LabelSpec>;

export type State = keyof typeof STATES;

export function isImplementLabel(name: string): boolean {
  return name.trim().toLowerCase().startsWith("implement:");
}

export function staleStates(labels: readonly string[], state: State | null): string[] {
  return labels.filter(
    (name) =>
      Object.values(STATES).some((spec) => spec.name === name.toLowerCase()) &&
      (state === null || STATES[state].name !== name.toLowerCase()),
  );
}

/** Only an open PR is ready for review; a merged PR needs no issue status label. */
export function stateAfterPullRequest(pull: { state: string; merged: boolean }): State | null {
  return pull.merged ? null : pull.state === "open" ? "ready" : "attention";
}
