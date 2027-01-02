/**
 * The state machine. `nextStep()` says what one item needs now, from what is stored and what
 * GitHub shows; `applyReport()` says what a finished run changes. Both are pure: `repo.ts` reads
 * the facts, does what they say, and runs this again a minute later. Nothing here depends on an
 * event arriving, so a lost one only costs a minute.
 */
import type { CaptainAction } from "./agent.ts";
import type { RepoConfig } from "./config.ts";
import { approves, mayWrite, mergeDecision } from "./policy.ts";
import type { Settings } from "./settings.ts";
import type {
  AgentName,
  BuildReport,
  Check,
  Ci,
  Item,
  ItemData,
  PlanReport,
  ReviewReport,
  State,
  Task,
  TriageReport,
} from "./types.ts";

export const MAX_ROUNDS = 2;
export const MAX_ATTEMPTS = 3;
const HOUR = 3_600_000;
/** How long to wait for a CI that never starts, and for the default branch after a merge. */
const CI_WAIT = HOUR;
const WATCH_WAIT = 3 * HOUR;
const LAG = HOUR / 6;

/** What GitHub shows for an item's pull request now. */
export interface Pull {
  state: "open" | "closed" | "merged";
  head: string;
  base: string;
  draft: boolean;
  /** `null` while GitHub works it out. */
  mergeable: boolean | null;
  ci: Ci;
  ciLog: string;
  mergeSha: string | null;
}

export interface Facts {
  now: number;
  settings: Settings;
  config: RepoConfig;
  pull: Pull | null;
  children: readonly Item[];
  /** The tasks this one waits for. */
  dependencies: readonly Item[];
  /** The default branch, the only one the factory merges into. */
  branch: string;
  /** Its checks on this item's merge commit. `unclear`: red, but another change may be why. */
  mainCi: Ci | "unclear";
}

export type Step =
  | { do: "wait"; why: string }
  | { do: "run"; agent: AgentName; mode: string }
  | { do: "set"; state?: State; note?: string; data?: Partial<ItemData> }
  | { do: "merge"; head: string }
  | { do: "revert" }
  | { do: "close-issue" };

const wait = (why: string): Step => ({ do: "wait", why });
const run = (agent: AgentName, mode = ""): Step => ({ do: "run", agent, mode });
const human = (note: string): Step => ({ do: "set", state: "needs-human", note });

export function nextStep(item: Item, facts: Facts): Step {
  if (item.state === "done") return wait("");
  if (item.state === "needs-human") {
    // A person may finish the job by hand: notice the merge or the close.
    return item.kind === "issue" ? wait(item.note) : (settled(item, facts) ?? wait(item.note));
  }
  // Failed runs before a merge say nothing about the default branch after it.
  if (item.attempts >= MAX_ATTEMPTS && item.state !== "watching")
    return human(`${MAX_ATTEMPTS} tries in a row failed. ${item.note}`);
  if (item.kind === "issue") return issueStep(item, facts);
  if (item.kind === "pr") return pullStep(item, facts);
  return taskStep(item, facts);
}

function issueStep(item: Item, { children }: Facts): Step {
  switch (item.state) {
    case "new":
      return run("triage");
    case "planning":
      return run("plan");
    case "tracking": {
      if (children.length === 0) return human("Its tasks are missing.");
      const stuck = children.find((child) => child.state === "needs-human");
      if (stuck) return wait(`"${stuck.title}" needs a person: ${stuck.note}`);
      if (children.every((child) => child.state === "done")) return { do: "close-issue" };
      return wait("Work is under way.");
    }
    default:
      return wait(item.note);
  }
}

/** A pull request someone merged or closed ends the item, whatever state it was in. */
function settled(item: Item, { pull, now }: Facts): Step | null {
  // Once its merge is recorded, an item was watched already: a reverted one must not start over.
  if (pull === null || item.state === "watching" || item.data.mergeSha) return null;
  if (pull.state === "merged") {
    if (item.kind === "pr") return { do: "set", state: "done", note: "Merged." };
    return {
      do: "set",
      state: "watching",
      note: "Merged. Watching the default branch.",
      data: { mergeSha: pull.mergeSha ?? pull.head, mergedAt: now },
    };
  }
  if (pull.state === "closed") {
    const note = "Its pull request was closed without merging.";
    if (item.kind === "pr") return { do: "set", state: "done", note };
    // The work is not done, so its issue must not close and later tasks must not start.
    if (item.state === "needs-human") return null;
    return { do: "set", state: "needs-human", note, data: { closed: true } };
  }
  return null;
}

/** GitHub can show the old head for a while after the factory's own push. */
const lagging = ({ data }: Item, pull: Pull, now: number): boolean =>
  pull.head === data.previous && now - (data.headAt ?? 0) < LAG;

/** An author can point a pull request at another branch at any time. */
const elsewhere = (pull: Pull, branch: string): Step | null =>
  pull.base === branch ? null : wait(`It targets ${pull.base}, so a person merges it.`);

/** Pull requests the factory did not write: review each head, and merge only on `/merge`. */
function pullStep(item: Item, facts: Facts): Step {
  const { pull } = facts;
  if (pull === null) return wait("Reading the pull request.");
  const end = settled(item, facts);
  if (end) return end;
  const other = elsewhere(pull, facts.branch);
  if (other) return other;
  if (pull.draft) return wait("A draft.");
  if (lagging(item, pull, facts.now)) return wait("Waiting for GitHub to show the last push.");
  if (!mayWrite(facts.settings.level, "review") && item.data.reviewed) return wait("Reviewed.");
  if (item.data.head !== pull.head) return { do: "set", data: { head: pull.head } };
  const asked = item.data.mergeRequest?.head === pull.head;
  if (asked && pull.mergeable === false) {
    if (item.data.fork) return wait("It conflicts, and the factory cannot push to a fork.");
    return run("rebase");
  }
  if (item.data.reviewed !== pull.head) return run("review");
  return asked ? merging(item, facts, pull) : wait("Reviewed. A person merges it.");
}

function taskStep(item: Item, facts: Facts): Step {
  const { settings, pull, dependencies, now } = facts;
  const { data } = item;
  const end = settled(item, facts);
  if (end) return end;

  switch (item.state) {
    case "ready": {
      const blocker = dependencies.find((task) => task.state !== "done");
      if (blocker) return wait(`Waiting for "${blocker.title}".`);
      if (!mayWrite(settings.level, "push")) return wait(`Level ${settings.level} does not build.`);
      if (data.checks === undefined) return run("verify", "write");
      return { do: "set", state: "building", note: "" };
    }
    case "building":
      if (!data.task) return human("There is no task to build.");
      if (pull !== null && lagging(item, pull, now)) return wait("Waiting for GitHub.");
      if (pull !== null && data.head !== pull.head) {
        return { do: "set", data: { head: pull.head, foreign: true } };
      }
      return run("build", (data.round ?? 0) === 0 ? "implement" : "repair");
    case "watching": {
      if (facts.mainCi === "passed")
        return { do: "set", state: "done", note: "Merged and healthy." };
      if (facts.mainCi === "failed" && data.reverts) {
        return human("The default branch still fails after the revert.");
      }
      if (facts.mainCi === "failed") return { do: "revert" };
      if (facts.mainCi === "unclear") {
        return human("The default branch fails, and it is unclear whether this change is why.");
      }
      if (now - (data.mergedAt ?? now) < WATCH_WAIT) return wait("Watching the default branch.");
      return { do: "set", state: "done", note: "Merged. The default branch reported no result." };
    }
  }

  if (pull === null) return wait("Reading the pull request.");
  const other = elsewhere(pull, facts.branch);
  if (other) return other;
  if (lagging(item, pull, now)) return wait("Waiting for GitHub to show the last push.");
  if (data.head !== pull.head) {
    // Someone else pushed. Their commit is checked like ours, but a person merges it.
    return {
      do: "set",
      state: "verifying",
      note: "Someone pushed to this pull request.",
      data: { head: pull.head, foreign: true, since: now },
    };
  }
  if (pull.mergeable === false)
    return data.reverts ? human("The revert conflicts.") : run("rebase");

  switch (item.state) {
    case "verifying":
      if (pull.ci === "failed" && data.reverts) return human("The revert fails its own checks.");
      if (pull.ci === "failed")
        return repair(item, [`CI failed on this change:\n${pull.ciLog}`], now);
      if (pull.ci !== "passed") {
        if (pull.ci === "none" && now - (data.since ?? now) > CI_WAIT)
          return human("CI never started.");
        return wait("Waiting for CI.");
      }
      if (data.reverts) return { do: "set", state: "merging", note: "" };
      if (data.verified !== pull.head) return run("verify", "judge");
      return { do: "set", state: "reviewing", note: "" };
    case "reviewing":
      if (data.reviewed !== pull.head) return run("review");
      return { do: "set", state: "merging", note: "" };
    case "merging":
      return merging(item, facts, pull);
    default:
      return human(`Unexpected state ${item.state}.`);
  }
}

function merging(item: Item, { settings, config }: Facts, pull: Pull): Step {
  if (item.data.queued) return wait("In the merge queue.");
  const decision = mergeDecision({ item, head: pull.head, ci: pull.ci, settings, config });
  if (decision.merge)
    return pull.mergeable === null ? wait("Merging.") : { do: "merge", head: pull.head };
  // CI can turn red here, for example on a rerun.
  if (pull.ci === "failed" && item.kind === "task") return { do: "set", state: "verifying" };
  if (item.kind === "task" && !item.data.reverts && item.data.verified !== pull.head) {
    return { do: "set", state: "verifying" };
  }
  return wait(`Ready to merge by a person: ${decision.why}.`);
}

/** Sends a task back to the builder, or to a person after `MAX_ROUNDS`. */
export function repair(item: Item, feedback: string[], now: number): Extract<Step, { do: "set" }> {
  const round = (item.data.round ?? 0) + 1;
  const kept = feedback.map((text) => text.slice(-6000));
  if (round > MAX_ROUNDS) {
    return {
      do: "set",
      state: "needs-human",
      note: `${MAX_ROUNDS} repairs were not enough. Last problem: ${kept[0]?.slice(0, 500) ?? ""}`,
      data: { feedback: kept },
    };
  }
  return {
    do: "set",
    state: "building",
    note: "Repairing.",
    data: { round, feedback: kept, since: now },
  };
}

/** What a run hands back: the agent's report plus what the factory itself measured. */
export type Outcome =
  | { agent: "triage"; report: TriageReport }
  | { agent: "plan"; report: PlanReport }
  | { agent: "verify"; mode: "write"; checks: Check[] }
  | { agent: "verify"; mode: "judge"; head: string; failed: string[]; checks: Check[] }
  | {
      agent: "build";
      report: BuildReport;
      pr: number;
      branch: string;
      head: string;
      proven: boolean;
      files: string[];
      lines: number;
    }
  | { agent: "build"; blocked: string }
  | { agent: "review"; report: ReviewReport; head: string; files: string[]; lines: number }
  | { agent: "rebase"; head: string; files: string[]; lines: number }
  | { agent: "environment"; snapshot: string }
  | { agent: "captain"; actions: CaptainAction[] }
  | { agent: "scout" };

export interface Change {
  state?: State;
  note?: string;
  data?: Partial<ItemData>;
  tasks?: Task[];
  /** Posted as a new comment, because editing the status notifies nobody. */
  ask?: string[];
}

export function applyReport(item: Item, outcome: Outcome, now: number): Change {
  switch (outcome.agent) {
    case "triage":
      return triaged(item, outcome.report);
    case "plan": {
      const { report } = outcome;
      if (report.questions.length > 0 || report.tasks.length === 0) {
        return {
          state: "waiting",
          note: "The plan has questions.",
          data: { plan: report, comments: [] },
          ask: report.questions,
        };
      }
      const data = { plan: report, comments: [] };
      return { state: "tracking", note: report.summary, data, tasks: report.tasks };
    }
    case "verify": {
      // The note said that the checks are being written, and a paused factory would keep it.
      if (outcome.mode === "write") return { note: "", data: { checks: outcome.checks } };
      const data = { checks: outcome.checks };
      if (outcome.failed.length === 0) return { data: { ...data, verified: outcome.head } };
      const step = repair(
        item,
        outcome.failed.map((text) => `This behavior is wrong: ${text}`),
        now,
      );
      return { state: step.state, note: step.note, data: { ...data, ...step.data } };
    }
    case "build": {
      if ("blocked" in outcome) return { state: "needs-human", note: outcome.blocked };
      const { pr, branch, head, files, lines } = outcome;
      return {
        state: "verifying",
        note: "",
        data: {
          pr,
          branch,
          head,
          previous: item.data.head,
          files,
          lines,
          feedback: [],
          since: now,
          foreign: item.data.foreign ?? false,
          ...(outcome.proven ? { proven: head } : {}),
        },
      };
    }
    case "review": {
      const { report, head, files, lines } = outcome;
      const good = approves(report.findings);
      const data: Partial<ItemData> = {
        review: report,
        reviewed: head,
        files,
        lines,
        ...(good ? { approved: head } : {}),
      };
      if (item.kind !== "task" || good) return { note: "", data };
      const blocking = report.findings.filter((finding) => finding.severity !== "nit");
      const step = repair(
        item,
        blocking.map(
          (f) => `Review, ${f.path}${f.line ? `:${f.line}` : ""}: ${f.title}\n${f.body}`,
        ),
        now,
      );
      return { state: step.state, note: step.note, data: { ...data, ...step.data } };
    }
    case "rebase": {
      const { head, files, lines } = outcome;
      // The merged result is a new commit, so every gate runs again on it. The proof carries over:
      // the fix and its test are unchanged, and the acceptance checks run again.
      const { mergeRequest, proven, head: before } = item.data;
      return {
        ...(item.kind === "task" ? { state: "verifying" as const } : {}),
        note: "",
        data: {
          head,
          previous: before,
          files,
          lines,
          since: now,
          ...(proven && proven === before ? { proven: head } : {}),
          ...(mergeRequest?.head === before
            ? { mergeRequest: { by: mergeRequest!.by, head } }
            : {}),
        },
      };
    }
    default:
      return {};
  }
}

function triaged(item: Item, report: TriageReport): Change {
  const data: Partial<ItemData> = { triage: report, comments: [] };
  if (report.kind === "question" || report.kind === "invalid") {
    return { state: "done", note: report.summary, data };
  }
  if (report.duplicateOf !== null && report.duplicateOf !== item.number) {
    return { state: "done", note: `Looks like a duplicate of #${report.duplicateOf}.`, data };
  }
  if (report.questions.length > 0) {
    return { state: "waiting", note: "Waiting for an answer.", data, ask: report.questions };
  }
  // Anyone can open an issue. What may start work on its own is a bug someone can see, or what
  // the maintainers' goals already ask for. The rest waits for `/approve`.
  const seen = report.kind === "bug" && report.reproduced && report.confidence !== "low";
  const wanted = report.kind !== "bug" && report.goal !== "";
  if (!seen && !wanted && !item.data.approvedBy) {
    const why =
      report.kind === "bug" ? "Not reproduced with confidence." : "Not in the project's goals.";
    return { state: "waiting", note: `${why} A maintainer can start it with \`/approve\`.`, data };
  }
  return start(report, data);
}

/** Starts work on a triaged issue: as its one task, or through the plan agent. */
export function start(report: TriageReport, data: Partial<ItemData> = {}): Change {
  if (report.size === "one-task" && report.task) {
    const task = {
      ...report.task,
      dependsOn: [],
      ...(report.kind === "bug" ? { kind: "bug" as const } : {}),
    };
    return { state: "tracking", note: "", data, tasks: [task] };
  }
  return { state: "planning", note: "", data };
}
