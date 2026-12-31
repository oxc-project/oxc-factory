/** Values the unit tests build on. */
import { parseConfig } from "./config.ts";
import type { Facts, Pull } from "./reconcile.ts";
import { settingsSchema, type Settings } from "./settings.ts";
import type { Item, ItemData, Task, TriageReport } from "./types.ts";

export const config = parseConfig(
  JSON.stringify({ setup: "", check: "true", protected: ["secret/**"], sensitive: ["core/**"] }),
);
const everything = { bug: "proven", feature: "proven", chore: "proven" } as const;
export const settings = (change: Partial<Settings> = {}): Settings =>
  settingsSchema.parse({ level: 3, merge: everything, ...change });

export const task: Task = {
  title: "Fix the crash",
  kind: "bug",
  brief: "It crashes on empty input.",
  paths: ["src/**"],
  dependsOn: [],
  acceptance: ["Empty input prints nothing"],
};
export const report: TriageReport = {
  kind: "bug",
  summary: "It crashes on empty input.",
  reproduced: true,
  evidence: "$ tool\npanic",
  cause: "src/a.ts:1",
  confidence: "high",
  labels: [],
  duplicateOf: null,
  goal: "",
  questions: [],
  size: "one-task",
  task,
};

export function item(change: Partial<Omit<Item, "data">> & { data?: ItemData } = {}): Item {
  return {
    id: "task-1-1",
    kind: "task",
    number: 1,
    title: "Fix the crash",
    author: "ann",
    state: "ready",
    parent: "issue-1",
    note: "",
    attempts: 0,
    createdAt: 0,
    updatedAt: 0,
    ...change,
    data: { task, ...change.data },
  };
}

/** A task whose commit `h1` has passed everything. */
export const proven: ItemData = {
  pr: 7,
  head: "h1",
  proven: "h1",
  verified: "h1",
  reviewed: "h1",
  approved: "h1",
  files: ["src/a.ts"],
  lines: 10,
  checks: [],
};
export const pull = (change: Partial<Pull> = {}): Pull => ({
  state: "open",
  head: "h1",
  base: "main",
  draft: false,
  mergeable: true,
  ci: "passed",
  ciLog: "",
  mergeSha: null,
  ...change,
});
export const facts = (change: Partial<Facts> = {}): Facts => ({
  now: 1_000,
  settings: settings(),
  config,
  pull: null,
  children: [],
  dependencies: [],
  branch: "main",
  mainCi: "none",
  ...change,
});
