/** The factory's shared vocabulary: work items, their states, runs, and what agents report. */
import { z } from "zod";

export const AGENTS = [
  "environment",
  "triage",
  "plan",
  "verify",
  "build",
  "review",
  "rebase",
  "scout",
  "captain",
] as const;
export type AgentName = (typeof AGENTS)[number];

export type State =
  | "new"
  | "waiting"
  | "planning"
  | "tracking"
  | "ready"
  | "building"
  | "verifying"
  | "reviewing"
  | "merging"
  | "watching"
  | "done"
  | "needs-human";

const short = (max: number) => z.string().min(1).max(max);

export const taskSchema = z.object({
  title: short(100).describe("Imperative title, as a pull request title"),
  kind: z
    .enum(["bug", "feature", "chore"])
    .describe(
      "bug: it does something wrong. feature: it does something new or different. chore: docs, tests, dependencies or cleanup, and nothing a user sees changes. In doubt, not chore",
    ),
  brief: short(6000).describe(
    "What to change and why, enough for someone who has not seen the issue",
  ),
  paths: z.array(short(200)).min(1).max(30).describe("Globs of the files this task may change"),
  dependsOn: z.array(z.number().int().min(0)).max(8).describe("Indexes of earlier tasks it needs"),
  acceptance: z
    .array(short(500))
    .min(1)
    .max(10)
    .describe("Observable behavior that shows it works"),
});
export type Task = z.infer<typeof taskSchema>;

export const triageSchema = z.object({
  kind: z.enum(["bug", "feature", "chore", "question", "invalid"]),
  summary: short(800),
  reproduced: z.boolean().describe("True only if you ran it and saw the reported behavior"),
  evidence: z.string().max(3000).describe("Commands you ran and what they printed; empty if none"),
  cause: z.string().max(3000).describe("Root cause with file and line; empty if unknown"),
  confidence: z.enum(["low", "medium", "high"]),
  labels: z.array(z.string().max(60)).max(5).describe("Only labels from the allowed list"),
  duplicateOf: z.number().int().positive().nullable(),
  goal: z
    .string()
    .max(500)
    .describe("For a feature or chore: the exact line of goals.md that asks for it; else empty"),
  questions: z.array(short(500)).max(4).describe("What only the reporter can answer"),
  size: z.enum(["one-task", "several-tasks"]),
  task: taskSchema.nullable().describe("The whole job as one task, when size is one-task"),
});
export type TriageReport = z.infer<typeof triageSchema>;

export const planSchema = z.object({
  summary: short(1500),
  questions: z.array(short(500)).max(5).describe("Blocking questions; if any, leave tasks empty"),
  tasks: z.array(taskSchema).max(8),
});
export type PlanReport = z.infer<typeof planSchema>;

export const checkSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]{1,40}$/),
  behavior: short(300).describe("The behavior in one sentence, without how the script tests it"),
  script: short(6000).describe(
    "Bash, run at the repository root; exits 0 only if it behaves right",
  ),
});
export type Check = z.infer<typeof checkSchema>;

export const verifySchema = z.object({
  checks: z.array(checkSchema).max(8),
  verdicts: z
    .array(
      z.object({
        id: z.string().max(40),
        fault: z.enum(["change", "check"]).describe("Whether the change or the check is wrong"),
        evidence: short(1000),
      }),
    )
    .max(8),
});
export type VerifyReport = z.infer<typeof verifySchema>;

export const buildSchema = z.object({
  title: short(100),
  summary: short(3000).describe("What changed and why, for a reviewer"),
  testCommand: z.string().max(500).describe("Runs only the tests you added; empty if none fit"),
  testFiles: z.array(short(200)).max(20).describe("Test and snapshot files you added or changed"),
  blocked: z.string().max(1500).describe("Why the task cannot be done as written; else empty"),
});
export type BuildReport = z.infer<typeof buildSchema>;

// The limits are far above the length asked for: a thorough review must not fail on its length.
export const findingSchema = z.object({
  path: short(300),
  line: z.number().int().positive().nullable(),
  severity: z.enum(["critical", "warning", "nit"]),
  title: short(400).describe("One line, under 100 characters"),
  body: short(6000).describe("What goes wrong, on which input, and the fix. Under 1000 characters"),
});
export type Finding = z.infer<typeof findingSchema>;

export const reviewSchema = z.object({
  assessment: short(8000).describe(
    "What the change does and how you checked it. Under 1500 characters",
  ),
  findings: z.array(findingSchema).max(20),
});
export type ReviewReport = z.infer<typeof reviewSchema>;

export const rebaseSchema = z.object({ summary: short(1500) });

export const scoutSchema = z.object({
  issues: z
    .array(
      z.object({
        title: short(120),
        body: short(4000).describe("The problem, the evidence, and what done looks like"),
      }),
    )
    .max(5),
});

/**
 * What the captain may do, and only in the thread it was asked in. It reads text from strangers, so
 * what starts or merges work is missing here: a maintainer writes `/approve` and `/merge` alone.
 */
export const ACTIONS = ["triage", "stop", "retry", "review", "fix", "open-issue"] as const;
export const captainSchema = z.object({
  reply: short(5000),
  actions: z
    .array(
      z.object({
        action: z.enum(ACTIONS),
        title: z.string().max(120).describe("For open-issue; else empty"),
        text: z.string().max(4000).describe("The fix request or the issue body; else empty"),
      }),
    )
    .max(5),
});

/** Whether the tests on a pull request's exact commit passed. */
export type Ci = "none" | "pending" | "passed" | "failed";

/** What the factory knows about one item beyond its columns. Stored as JSON. */
export interface ItemData {
  body?: string;
  /** The issue is the factory's own (scout or a revert), so no stranger wrote it. */
  own?: boolean;
  triage?: TriageReport;
  plan?: PlanReport;
  /** A maintainer said `/approve`. */
  approvedBy?: string;
  /** Comments since the last run that a rerun must read. `writer`: the author can push. */
  comments?: { author: string; writer: boolean; text: string }[];
  retriages?: number;
  task?: Task;
  dependsOn?: string[];
  checks?: Check[];
  branch?: string;
  pr?: number;
  /** The commit the factory last pushed or accepted on the pull request. */
  head?: string;
  /** When the factory first saw `head`, and the head before its own last push. */
  headAt?: number;
  previous?: string;
  /** Its pull request was closed without merging. */
  closed?: boolean;
  /** It broke the default branch after its merge. */
  broke?: boolean;
  /** Someone else pushed to the factory's pull request, so a person merges it. */
  foreign?: boolean;
  round?: number;
  feedback?: string[];
  /** Commits that passed each gate. A gate holds only while its commit is the head. */
  proven?: string;
  verified?: string;
  reviewed?: string;
  approved?: string;
  review?: ReviewReport;
  files?: string[];
  lines?: number;
  /** A person with write access asked for `/merge` at this commit. */
  mergeRequest?: { by: string; head: string };
  queued?: boolean;
  /** The factory merged it on its own, without `/merge`. */
  autoMerged?: boolean;
  mergeSha?: string;
  mergedAt?: number;
  /** For a revert: the item it undoes. */
  reverts?: string;
  fork?: boolean;
  since?: number;
}

export interface Item {
  id: string;
  kind: "issue" | "task" | "pr";
  number: number;
  title: string;
  author: string;
  state: State;
  parent: string | null;
  note: string;
  attempts: number;
  createdAt: number;
  updatedAt: number;
  data: ItemData;
}

export type RunStatus = "running" | "done" | "failed" | "cancelled";
export interface Run {
  id: string;
  agent: AgentName;
  item: string | null;
  status: RunStatus;
  mode: string;
  startedAt: number;
  endedAt: number | null;
  costUsd: number;
  tokens: number;
  outcome: string;
}
