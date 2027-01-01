/** `.agents/factory.json`: what a repository says about itself. Read only from its default branch. */
import { z } from "zod";

export const configSchema = z.strictObject({
  /** Installs tools and dependencies. Its result is the snapshot every run starts from. */
  setup: z.string().max(8000),
  /** Runs after each checkout, to catch up with changed lockfiles. */
  refresh: z.string().max(2000).default(""),
  /** The repository's own full check. The factory runs it before it opens a pull request. */
  check: z.string().min(1).max(2000),
  checkMinutes: z.number().int().min(1).max(90).default(30),
  instance: z.enum(["standard-1", "standard-2", "standard-3", "standard-4"]).default("standard-2"),
  /** A change to one of these rebuilds the snapshot. */
  cacheKeyFiles: z.array(z.string().max(200)).max(20).default([]),
  /** The only labels the factory may add. */
  labels: z.array(z.string().max(60)).max(100).default([]),
  /** Paths only a person may merge, besides the ones `policy.ts` always protects. */
  protected: z.array(z.string().max(200)).max(50).default([]),
  /** Paths that make a change high risk, which adds a security review. */
  sensitive: z.array(z.string().max(200)).max(50).default([]),
});
export type RepoConfig = z.infer<typeof configSchema>;

export const CONFIG_PATH = ".agents/factory.json";
export const GOALS_PATH = ".agents/goals.md";

export function parseConfig(text: string): RepoConfig {
  return configSchema.parse(JSON.parse(text));
}
