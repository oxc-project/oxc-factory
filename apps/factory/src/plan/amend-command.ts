/**
 * The `/plan` commands, which change one task of an approved board without a re-plan: a writer's
 * `/plan add <text>`, `/plan edit tNN <text>`, `/plan drop tNN` or `/plan confirm tNN` on the
 * direction's issue. The route (`routeAnswer()` in `plan/webhook.ts`) starts an `amend` run that
 * carries only the comment's id and the sha256 of the body it was delivered with
 * (`planCommandSha256()`); the run re-reads the comment live, checks that hash, parses the body
 * again here, and checks the command against the board with the phrases below. Never the
 * webhook payload: a comment can be deleted or edited between the delivery and the run.
 *
 * Modeled on `src/fix-command.ts`: every refusal is a fixed phrase, so a note the run posts never
 * carries the comment's words. A bot, or someone who cannot push, has no phrase at all: the run
 * gives them no reply. Pure, so it is unit-tested.
 */
import { FIX_COMMAND } from "../fix-command.ts";
import { isBot } from "../webhook.ts";
import { MAX_TASKS } from "./board.ts";
import type { TaskState } from "./status.ts";

/**
 * The command a writer comments on a direction's issue to change one task of its approved board:
 * the first word of the comment's first line, case-insensitive, followed by one of
 * `PLAN_SUBCOMMANDS`. `plan/webhook.ts` re-exports it, so `relay.test.ts` and the command
 * reference (`src/commands.ts`) collect it with the plan agent's other texts.
 */
export const PLAN_COMMAND = "/plan";

/**
 * What a `/plan` command asks, its second word: `add` a task, `edit` one, `drop` one, or
 * `confirm` one an amend added or edited, so it may start building.
 */
export const PLAN_SUBCOMMANDS = ["add", "edit", "drop", "confirm"] as const;

export type PlanSubcommand = (typeof PLAN_SUBCOMMANDS)[number];

/**
 * A parsed `/plan` command. `text` is the writer's instruction for the planner: untrusted, the
 * rest of the comment after the command's words, never shown back in a refusal. `task` is a
 * board task id, lower-cased.
 */
export type PlanCommand =
  | { command: "add"; text: string }
  | { command: "edit"; task: string; text: string }
  | { command: "drop"; task: string }
  | { command: "confirm"; task: string };

/**
 * Each command's shape as a person writes it, for the command reference: `/plan add <text>`,
 * `/plan edit tNN <text>`, `/plan drop tNN`, `/plan confirm tNN`.
 */
export function planCommandText(command: PlanSubcommand): string {
  const task = command === "add" ? "" : " tNN";
  const text = command === "add" || command === "edit" ? " <text>" : "";
  return `${PLAN_COMMAND} ${command}${task}${text}`;
}

/**
 * The first line's command: `/plan`, the subcommand and, but for `add`, a task id, each word
 * case-insensitive and ended by whitespace or the line's end.
 */
const COMMAND_LINE = /^\/plan[ \t]+(add|edit|drop|confirm)(?:[ \t]+(t\d{2}))?(?=[ \t]|$)(.*)$/i;

/**
 * The `/plan` command a comment holds, or null. The comment's first line, trimmed of leading
 * whitespace (blank lines included, as the relay's match and `/fix` allow), must be exactly one of
 * the four shapes:
 * - `/plan add <text>` and `/plan edit tNN <text>` need text on that line after the command; the
 *   instruction is that text with every line after it, trimmed;
 * - `/plan drop tNN` and `/plan confirm tNN` name one task and nothing else on that line; the
 *   lines after it are a person's own explanation, which the command does not read.
 * Anything else is no command: a mention of `/plan` later in a comment, a quote, a second task id,
 * an `add` that names one, or a subcommand the factory does not know.
 */
export function parsePlanCommand(body: string | null | undefined): PlanCommand | null {
  const text = (body ?? "").replace(/^\s+/, "");
  const lineEnd = text.search(/\r?\n/);
  const first = lineEnd < 0 ? text : text.slice(0, lineEnd);
  const match = COMMAND_LINE.exec(first);
  if (!match) return null;
  const command = match[1]!.toLowerCase() as PlanSubcommand;
  const task = match[2]?.toLowerCase();
  const rest = match[3]!.trim();
  if (command === "add") {
    // `add` names no task: the planner gives the new one its id.
    if (task !== undefined || rest === "") return null;
    return { command, text: instruction(rest, text, lineEnd) };
  }
  if (task === undefined) return null;
  if (command === "edit") {
    if (rest === "") return null;
    return { command, task, text: instruction(rest, text, lineEnd) };
  }
  return rest === "" ? { command, task } : null;
}

/** An `add`'s or `edit`'s instruction: the first line's text, then every line after it. */
function instruction(rest: string, text: string, lineEnd: number): string {
  return lineEnd < 0 ? rest : `${rest}\n${text.slice(lineEnd).replace(/^\r?\n/, "")}`.trim();
}

/** Whether a comment is a `/plan` command (`parsePlanCommand()`). */
export function isPlanCommand(body: string | null | undefined): boolean {
  return parsePlanCommand(body) !== null;
}

/**
 * The sha256 of a comment's body, as lowercase hex over its UTF-8 bytes: the same digest
 * `crypto.subtle.digest("SHA-256", ...)` gives. The route records the delivered body's, and the
 * run compares it with the body it re-reads, so a comment edited after the delivery is refused
 * (`edited`) rather than run as words the writer never sent. Computed here, synchronously,
 * because the routes are pure and synchronous, and the Worker's Web Crypto digest is async.
 */
export function planCommandSha256(body: string): string {
  return sha256Hex(new TextEncoder().encode(body));
}

/**
 * SHA-256's round constants: the first 32 bits of the fractional parts of the cube roots of the
 * first 64 primes.
 */
const K = Uint32Array.from([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** SHA-256's eight working words. */
type Words = [number, number, number, number, number, number, number, number];

/** The digest of `bytes` (FIPS 180-4), as lowercase hex. */
function sha256Hex(bytes: Uint8Array): string {
  // The message, a 1 bit, zeros, and its length in bits as a 64-bit big-endian number, padded to
  // whole 64-byte blocks.
  const length = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(length);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(length - 8, Math.floor(bytes.length / 0x20000000));
  view.setUint32(length - 4, (bytes.length * 8) >>> 0);
  const hash = Uint32Array.from([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  for (let block = 0; block < length; block += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(block + i * 4);
    for (let i = 16; i < 64; i++) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3);
      const s1 = rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = [...hash] as Words;
    for (let i = 0; i < 64; i++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const t1 = (h + s1 + ((e & f) ^ (~e & g)) + K[i]! + w[i]!) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const t2 = (s0 + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      [h, g, f, e, d, c, b, a] = [g, f, e, (d + t1) >>> 0, c, b, a, (t1 + t2) >>> 0];
    }
    for (const [i, value] of [a, b, c, d, e, f, g, h].entries()) {
      hash[i] = (hash[i]! + value) >>> 0;
    }
  }
  return [...hash].map((word) => word.toString(16).padStart(8, "0")).join("");
}

/**
 * The task states each command may act on. A task that started building is no longer the plan's
 * to change: it is waited for, fixed on its pull request with `/fix`, or followed by a new issue.
 * - `edit`: a task that has not started (`waiting`), whose attempts failed (`failed`), or that
 *   waits for its brief to be confirmed (`needs-confirm`), which has started nothing either. A
 *   task a person builds or applies the diff of (`person-builds`, `drafted`) is not edited: a
 *   board fix asks the writer to drop it and add a new one.
 * - `drop`: those, and a person's or a draft task's, which no run holds.
 * - `confirm`: a task waiting for its brief to be confirmed (`needs-confirm`), which an amend gave
 *   every task it added or changed. Any other state is refused (`not-confirmable`).
 */
export const EDIT_STATES: readonly TaskState[] = ["waiting", "failed", "needs-confirm"];
export const DROP_STATES: readonly TaskState[] = [
  "waiting",
  "failed",
  "needs-confirm",
  "person-builds",
  "drafted",
];
export const CONFIRM_STATES: readonly TaskState[] = ["needs-confirm"];

/**
 * Why the factory does not run a writer's `/plan` command: a fixed phrase each, never the
 * comment's words. There is deliberately no refusal for a bot or for someone who cannot push:
 * they get no reply at all (`amendCommentProblem()` answers `silent`, and the run's live
 * `hasWriteAccess()` check ends the same way).
 */
export type AmendRefusalKind =
  /** The issue has no board, or a board no writer approved. */
  | "no-board"
  /** The board is stopped: a writer's `plan: stop`, or its budget ran out. */
  | "stopped"
  /** The board is on hold: it no longer passes the factory's checks. */
  | "on-hold"
  /**
   * The issue's title or body no longer matches the board's direction pin: the board was planned
   * and approved for other words, and an amend keeps the pin (`amendBoardErrors()`).
   */
  | "direction-moved"
  /** The comment is gone: GitHub answers 404. */
  | "deleted"
  /** The comment changed after its delivery, or no longer holds a command. */
  | "edited"
  /** The board has no task with the id the command names. */
  | "not-on-board"
  /** The task is `building` or `fixing`: a run holds it. */
  | "running"
  /** The task has a pull request (`in-review`, `ready`) or needs a person (`needs-person`). */
  | "in-review"
  /** The task is `merged`. */
  | "merged"
  /** An `edit` of a task a person builds or applies (`person-builds`, `drafted`). */
  | "not-editable"
  /** A `confirm` of a task that does not wait for one. */
  | "not-confirmable"
  /** A `drop` of a task other tasks depend on; the refusal names them. */
  | "depended-on"
  /** A `drop` of the board's only task: a board holds at least one. */
  | "last-task"
  /** An `add` on a board that holds `MAX_TASKS` tasks. */
  | "full"
  /** An `add` whose new id names an existing `factory/build-<issue>-<id>` branch or pull. */
  | "id-taken";

/** A refusal; only `depended-on` carries more: the ids of the tasks that depend on the task. */
export type AmendRefusal =
  | { kind: Exclude<AmendRefusalKind, "depended-on"> }
  | { kind: "depended-on"; tasks: readonly string[] };

/** Each refusal as the factory says it in a log line or a run's reason, never echoing a comment. */
const REASONS: Readonly<Record<Exclude<AmendRefusalKind, "depended-on">, string>> = {
  "no-board": "the issue has no approved board",
  stopped: "the board is stopped",
  "on-hold": "the board is on hold",
  "direction-moved": "the issue's title or body changed since the board was planned",
  deleted: `the ${PLAN_COMMAND} comment was deleted`,
  edited: `the ${PLAN_COMMAND} comment was edited after its delivery`,
  "not-on-board": "the board has no such task",
  running: "the task is building or fixing",
  "in-review": "the task has a pull request or needs a person",
  merged: "the task is merged",
  "not-editable": "a person builds the task or applies its diff",
  "not-confirmable": "the task does not wait for a confirm",
  "last-task": "the task is the board's only task",
  full: `the board holds ${MAX_TASKS} tasks`,
  "id-taken": "the new task's id names an existing build branch or pull request",
};

/** Each refusal as the short answer the factory posts on the issue. */
const ANSWERS: Readonly<Record<Exclude<AmendRefusalKind, "depended-on">, string>> = {
  "no-board": `the issue has no approved board, and a ${PLAN_COMMAND} command changes one task of an approved board`,
  stopped:
    "the board is stopped, by a writer or because its budget ran out; resume it before changing a task",
  "on-hold":
    "the board is on hold, since it no longer passes the factory's checks; the status comment says why",
  "direction-moved":
    "the issue's title or body changed since the board was planned, and an amend keeps the direction the board was approved for; add `plan: run` to plan again",
  deleted: "the comment it was asked for is gone",
  edited: "the comment was edited after the factory received it; comment the command again",
  "not-on-board": "the board has no task with that id",
  running: "the task is building or fixing; comment again once its run ends",
  "in-review": `the task has a pull request or needs a person; use ${FIX_COMMAND} on its pull request instead`,
  merged: "the task is merged; open a new issue for further work",
  "not-editable":
    "a person builds the task or applies its diff, so it is not edited; drop it and add a new one",
  "not-confirmable": "the task does not wait for a confirm",
  "last-task":
    "the task is the board's only task, and a board keeps at least one; close the issue, or add `plan: run` to plan again",
  full: `the board already holds ${MAX_TASKS} tasks, the most a board may hold`,
  "id-taken": "the new task's id names an existing build branch or pull request",
};

/** A task id as the refusal names it: only an id the board could hold, so no other text passes. */
const TASK_ID = /^t\d{2}$/;

/** The dependents a `depended-on` refusal names, each a task id, in code spans. */
function namedTasks(tasks: readonly string[]): string {
  const ids = tasks.filter((task) => TASK_ID.test(task)).map((task) => `\`${task}\``);
  return ids.length > 0 ? ids.join(", ") : "other tasks";
}

/** Why `refusal` refused a `/plan` command, as one fixed phrase. */
export function amendRefusalReason(refusal: AmendRefusal): string {
  if (refusal.kind === "depended-on") {
    return `other tasks depend on the task: ${namedTasks(refusal.tasks)}`;
  }
  return REASONS[refusal.kind];
}

/**
 * What an amend run posts on the issue when it does not run a writer's `/plan` command: fixed
 * phrases and the board's own task ids only, so nothing a commenter wrote is echoed, and no login,
 * so it pings no one.
 */
export function amendRefusalBody(refusal: AmendRefusal): string {
  const one = refusal.kind === "depended-on" && refusal.tasks.length === 1;
  const answer =
    refusal.kind === "depended-on"
      ? `${namedTasks(refusal.tasks)} ${one ? "depends" : "depend"} on the task; drop or edit ${one ? "it" : "them"} first`
      : ANSWERS[refusal.kind];
  return `The factory did not change the board for this ${PLAN_COMMAND} command: ${answer}.`;
}

/** The comment as the run re-reads it, reduced to what `amendCommentProblem()` reads. */
export interface AmendComment {
  body?: string | null;
  user?: { login: string; type?: string } | null;
}

/**
 * Why `comment`, as GitHub has it now, does not stand for the `/plan` command delivered with the
 * body whose sha256 is `delivered`, or null if it does:
 * - `silent` for a comment with no person as its author (a bot, or none GitHub names): no reply;
 * - `deleted` when it is gone (null);
 * - `edited` when its body's sha256 is not `delivered`, or it no longer parses as a command.
 * `delivered` is absent for a comment whose own delivery the queue dropped, which the run finds
 * and reads live; it is then checked only for still being a command. Whether the author can push
 * is checked live separately, and someone who cannot gets no reply either.
 */
export function amendCommentProblem(
  comment: AmendComment | null,
  delivered: string | undefined,
): AmendRefusal | "silent" | null {
  if (!comment) return { kind: "deleted" };
  const user = comment.user;
  if (!user || isBot(user)) return "silent";
  const body = comment.body ?? "";
  if (delivered !== undefined && planCommandSha256(body) !== delivered) return { kind: "edited" };
  if (!isPlanCommand(body)) return { kind: "edited" };
  return null;
}

/** Why a task in `state` refuses `command`, or null when the command may act on it. */
export function stateRefusal(
  command: Exclude<PlanSubcommand, "add">,
  state: TaskState,
): AmendRefusal | null {
  const allowed =
    command === "edit" ? EDIT_STATES : command === "drop" ? DROP_STATES : CONFIRM_STATES;
  if (allowed.includes(state)) return null;
  if (command === "confirm") return { kind: "not-confirmable" };
  switch (state) {
    case "building":
    case "fixing":
      return { kind: "running" };
    case "in-review":
    case "ready":
    case "needs-person":
      return { kind: "in-review" };
    case "merged":
      return { kind: "merged" };
    default:
      // `person-builds` and `drafted` on an `edit`; `drop` allows both, and every other state.
      return { kind: "not-editable" };
  }
}

/** A board task as the command check reads it. */
export interface AmendTask {
  id: string;
  depends_on: readonly string[];
}

/** The ids of the tasks on the board that depend on `task`, in the board's order. */
export function dependentsOf(tasks: readonly AmendTask[], task: string): string[] {
  return tasks.filter((other) => other.depends_on.includes(task)).map((other) => other.id);
}

/**
 * Why `command` does not fit the approved board `tasks` whose `status.json` gives each task's
 * state in `states`, or null when it does:
 * - `add`: `full` on a board that holds `MAX_TASKS` tasks;
 * - `edit`, `drop`, `confirm`: `not-on-board` for an id the board (or its status) does not hold,
 *   then the task's state (`stateRefusal()`), then, for a `drop`, the tasks that depend on it
 *   (`depended-on`, naming them), and the board's only task (`last-task`).
 * The checks the run makes live are its own: the board approved, not stopped and not on hold, the
 * comment re-read, and an `add`'s new id against the existing build branches and pull requests.
 */
export function commandRefusal(
  command: PlanCommand,
  tasks: readonly AmendTask[],
  states: ReadonlyMap<string, TaskState>,
): AmendRefusal | null {
  if (command.command === "add") return tasks.length >= MAX_TASKS ? { kind: "full" } : null;
  const state = states.get(command.task);
  if (state === undefined || !tasks.some((task) => task.id === command.task)) {
    return { kind: "not-on-board" };
  }
  const refused = stateRefusal(command.command, state);
  if (refused) return refused;
  if (command.command === "drop") {
    const dependents = dependentsOf(tasks, command.task);
    if (dependents.length > 0) return { kind: "depended-on", tasks: dependents };
    if (tasks.length === 1) return { kind: "last-task" };
  }
  return null;
}
