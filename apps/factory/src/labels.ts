/**
 * Every label the factory routes on or sets, with the color and description it creates each one
 * with. A label people add to start or stop something (`plan: run`, `merge: run`, the `skip`
 * labels) must exist before anyone can add it, so the agents that run most often, triage and
 * review, create every missing one (`ensureFactoryLabels()`), not only their own.
 * `labels.test.ts` checks that every label a route module exports is here.
 */
import { ensureLabels, type LabelSpec, type Octokit, type RepoRef } from "./github.ts";
import { IMPLEMENT_LABEL, PLAN_LABELS } from "./plan/webhook.ts";
import { MERGE_LABEL, REBASE_SKIP_LABEL } from "./rebase/webhook.ts";
import { SKIP_LABEL as REVIEW_SKIP_LABEL } from "./review/webhook.ts";
import { STATE_LABELS, SKIP_LABEL as TRIAGE_SKIP_LABEL } from "./triage/labels.ts";

/** The labels people add, which no agent's own label set covers. */
export const COMMAND_LABELS = {
  merge: {
    name: MERGE_LABEL,
    color: "0e8a16",
    description: "A writer asks the factory to rebase this pull request and merge it",
  },
  rebaseSkip: {
    name: REBASE_SKIP_LABEL,
    color: "cfd3d7",
    description: "The factory's rebase queue leaves this pull request alone",
  },
  reviewSkip: {
    name: REVIEW_SKIP_LABEL,
    color: "cfd3d7",
    description: "The factory does not review or merge this pull request",
  },
  triageSkip: {
    name: TRIAGE_SKIP_LABEL,
    color: "cfd3d7",
    description: "The factory does not triage this issue",
  },
} as const satisfies Record<string, LabelSpec>;

export const FACTORY_LABELS: readonly LabelSpec[] = [
  ...Object.values(PLAN_LABELS),
  IMPLEMENT_LABEL,
  ...Object.values(STATE_LABELS),
  ...Object.values(COMMAND_LABELS),
];

/** Creates every label in `FACTORY_LABELS` that the repository lacks. */
export async function ensureFactoryLabels(github: Octokit, ref: RepoRef): Promise<void> {
  const repoLabels = await github.paginate(github.rest.issues.listLabelsForRepo, {
    ...ref,
    per_page: 100,
  });
  await ensureLabels(
    github,
    ref,
    repoLabels.map((label) => label.name),
    FACTORY_LABELS,
  );
}
