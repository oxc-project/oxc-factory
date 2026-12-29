/** What an admin sets on the website, per repository. */
import { z } from "zod";
import { BUILD_MODEL, MODELS, REVIEW_MODEL, type ModelId } from "./model.ts";

export const LEVELS = [
  { level: 0, name: "Observe", may: "Run and record. Write nothing to GitHub." },
  { level: 1, name: "Advise", may: "Also comment, label and review." },
  { level: 2, name: "Propose", may: "Also open pull requests. A person merges." },
  { level: 3, name: "Merge low risk", may: "Also merge changes inside the low-risk paths." },
  { level: 4, name: "Autonomous", may: "Also merge everything it wrote that passes the proof." },
] as const;

const model = z.enum(Object.keys(MODELS) as [ModelId, ...ModelId[]]);

export const settingsSchema = z
  .strictObject({
    level: z.number().int().min(0).max(4).default(0),
    paused: z.boolean().default(false),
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
