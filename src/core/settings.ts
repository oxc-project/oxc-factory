/** What an admin sets on the website, per repository. */
import { z } from "zod";
import { BUILD_MODEL, MODELS, REVIEW_MODEL, type ModelId } from "./model.ts";

export const LEVELS = [
  { level: 0, name: "Observe", may: "Run and record. Write nothing to GitHub." },
  { level: 1, name: "Advise", may: "Also comment, label, review, and open and close issues." },
  { level: 2, name: "Propose", may: "Also open pull requests. A person merges." },
  { level: 3, name: "Merge", may: "Also merge its own pull requests, by the rules below." },
] as const;

/** What the factory may merge alone at level 3, for each kind of change. */
export const MERGE_RULES = {
  person: "A person merges",
  "low-risk": "Merge inside the low-risk paths",
  proven: "Merge whatever passes the proof",
} as const;
export const KINDS = { bug: "Bug fixes", feature: "Features", chore: "Chores" } as const;
export type Kind = keyof typeof KINDS;

const rule = z.enum(Object.keys(MERGE_RULES) as (keyof typeof MERGE_RULES)[]).default("low-risk");

const model = z.enum(Object.keys(MODELS) as [ModelId, ...ModelId[]]);

export const settingsSchema = z
  .strictObject({
    level: z.number().int().min(0).max(3).default(0),
    paused: z.boolean().default(false),
    merge: z
      .strictObject({ bug: rule, feature: rule, chore: rule } satisfies Record<Kind, typeof rule>)
      .prefault({}),
    lowRiskPaths: z.array(z.string().max(200)).max(100).default(["docs/**", "**/*.md"]),
    maxRuns: z.number().int().min(1).max(20).default(4),
    dailyBudgetUsd: z.number().min(0).max(10_000).default(25),
    scout: z.boolean().default(true),
    reviewBots: z.boolean().default(false),
    buildModel: model.default(BUILD_MODEL),
    reviewModel: model.default(REVIEW_MODEL),
  })
  .refine((s) => s.buildModel !== s.reviewModel, {
    message: "The reviewer must use another model than the builder",
    path: ["reviewModel"],
  });
export type Settings = z.infer<typeof settingsSchema>;

export const DEFAULT_SETTINGS: Settings = settingsSchema.parse({});

/** Settings as stored. A level 4 from before the merge rules meant level 3 with all of them open. */
export function readSettings(stored: unknown): Settings {
  const old = stored as { level?: number } | undefined;
  const merge = { bug: "proven", feature: "proven", chore: "proven" };
  const now = old?.level === 4 ? { ...old, level: 3, merge } : (old ?? {});
  return settingsSchema.catch(DEFAULT_SETTINGS).parse(now);
}
