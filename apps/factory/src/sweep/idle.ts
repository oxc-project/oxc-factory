/**
 * The factory's own pull requests that have gone idle, and the commands nobody answered: the two
 * findings of `t12` (the plan's §10) that need the rules kept apart from the reads that gather
 * them.
 *
 * An idle pull request is one the App opened that has sat a day with no push, review or comment by
 * a person, and that waits on no person. Only a planned task's pull request in review is judged:
 * its review never answered. A task whose pull request is `ready` waits for a person's merge, and
 * a bump-deps pull request that touches a path a person merges waits for a person too, so both are
 * idle by design and never filed.
 *
 * Pure: the sweep reads the pull request's activity and the policy, and passes them in, so this
 * module is unit-tested beside it.
 */
import { isOwnLogin, type OwnLogins } from "../app-logins.ts";
import { bumpKindOf } from "../review/bump.ts";
import type { RepoPolicy } from "../policy.ts";
import {
  autoMergeAllows,
  autoMergeExcept,
  isSandboxRelayPath,
  isTriageForbiddenPath,
} from "../protected.ts";

/**
 * How long one of the factory's own pull requests may sit with no activity by a person before it
 * is idle: a day.
 */
export const IDLE_MS = 24 * 60 * 60_000;

/** One thing done on a pull request: who did it, and when. */
export interface PullActivity {
  /** The login of who did it, as GitHub names it. */
  login: string;
  /** When it was done, in epoch milliseconds. */
  at: number;
}

/**
 * When a person last pushed to, reviewed or commented on the pull request, in epoch milliseconds;
 * null when no person has. The App's own writes never count: the factory's review comments on
 * every head, so counting them would leave no pull request idle. A former App's writes (`own`)
 * are the factory's too. A login the factory could not read counts as no person's, so an
 * unreadable one files nothing on its own.
 */
export function lastHumanActivity(
  activity: readonly PullActivity[],
  own: OwnLogins,
): number | null {
  let last: number | null = null;
  for (const one of activity) {
    if (isOwnLogin(own, one.login)) continue;
    if (last === null || one.at > last) last = one.at;
  }
  return last;
}

/** What the sweep asks of one of the factory's own pull requests. */
export interface IdleAsk {
  /**
   * When the App opened it, in epoch milliseconds: where a pull request no person has touched
   * starts its clock.
   */
  opened: number;
  /** When a person last pushed, reviewed or commented (`lastHumanActivity()`); null when none has. */
  last: number | null;
  /** The tick, in epoch milliseconds. */
  now: number;
}

/** Whether the pull request has gone idle by `now`: a day with no activity by a person. */
export function idlePullRequest(ask: IdleAsk): boolean {
  return ask.now - (ask.last ?? ask.opened) >= IDLE_MS;
}

/**
 * The pull requests of a board's `status.json` that wait for the factory's review: each task in
 * `in-review` that names one, which is the only state the sweep judges an idle pull request in. A
 * file that does not parse, or a task without a pull request number, names none: the sweep files
 * nothing on a guess.
 */
export function reviewPullRequests(text: string | null): { task: string; pr: number }[] {
  const status = jsonObject(text);
  const tasks = status !== null && Array.isArray(status.tasks) ? status.tasks : [];
  const waiting: { task: string; pr: number }[] = [];
  for (const value of tasks) {
    if (value === null || typeof value !== "object") continue;
    const task = value as Record<string, unknown>;
    if (task.state !== "in-review") continue;
    const { id, pr } = task;
    if (typeof id !== "string" || id === "") continue;
    if (typeof pr !== "number" || !Number.isSafeInteger(pr) || pr <= 0) continue;
    waiting.push({ task: id, pr });
  }
  return waiting;
}

/**
 * Whether a bump-deps pull request that changes `paths` waits for a person's merge: one path only a
 * person changes (`.github/`, `.agents/`, `.vite-hooks/`, the sandbox relay), one the policy lists
 * under `auto_merge_except["planned-task"]`, or one it leaves out of `auto_merge["planned-task"]`.
 * The bump checks refuse such a merge with a final reason (`bumpRefusal()` in `../review/bump.ts`),
 * so the pull request is the person's to merge, however long they take: the sweep never files it.
 */
export function bumpPathsForPerson(paths: readonly string[], policy: RepoPolicy): boolean {
  const allows = autoMergeAllows(policy, "planned-task");
  const denies = autoMergeExcept(policy, "planned-task");
  return paths.some((path) => {
    if (bumpKindOf(path) !== "source") return false;
    if (isSandboxRelayPath(path) || isTriageForbiddenPath(path)) return true;
    return denies({ path, link: false }) || !allows({ path, link: false });
  });
}

/** `text` as a JSON object, or null: the sweep reads a few fields, not a schema. */
function jsonObject(text: string | null): Record<string, unknown> | null {
  if (text === null) return null;
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
