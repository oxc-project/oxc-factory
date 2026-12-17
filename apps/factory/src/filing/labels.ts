/**
 * The labels on the issues the factory files for itself. A filed issue carries
 * `factory: self-filed`, so a person tells it from one they wrote, and the filing step never
 * chains: a report about an issue that carries the label comments there instead of filing
 * another. Every label the factory owns starts with `factory:`, which no agent may choose.
 */
import type { LabelSpec } from "../github.ts";

/** The prefix of every label the factory owns, so the filing step can find its own. */
export const FACTORY_LABEL_PREFIX = "factory:";

/**
 * The label a filed issue carries. It is the factory's own record that it filed the issue, and
 * the no-chains rule reads it: a report about such an issue comments there, never files again.
 */
export const SELF_FILED_LABEL = `${FACTORY_LABEL_PREFIX} self-filed`;

/** `SELF_FILED_LABEL` as `ensureLabels()` creates it. */
export const SELF_FILED: LabelSpec = {
  name: SELF_FILED_LABEL,
  color: "5319e7",
  description: "The factory filed this issue itself; a person decides what to do",
};

/** Whether `labels` hold the self-filed label, whatever case the repository spells it in. */
export function hasSelfFiledLabel(labels: readonly string[]): boolean {
  return labels.some((label) => label.trim().toLowerCase() === SELF_FILED_LABEL.toLowerCase());
}
