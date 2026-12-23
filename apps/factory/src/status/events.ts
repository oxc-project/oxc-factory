/**
 * The status comment's event record: the run boundaries the other agents tell the owner about (a
 * run started, ended, or moved to a phase), folded into one latest state per run and the newest
 * boundaries. Plain data and pure functions, so an event records in the owner's Durable Object
 * with no GitHub client and no step result: the run queue and `enqueue()` record outside any
 * Workflow step (t05, t06). The owner renders this state, and nothing else, into its sections
 * (`render.ts`).
 */

/** Which boundary of a run an event names. */
export type StatusEventKind = "started" | "ended" | "phase";

/** The longest one field of an event may be, so a record cannot grow the owner's storage. */
export const MAX_EVENT_CHARS = 200;

/** The runs the state keeps, newest last: the oldest is dropped first. */
export const MAX_STATUS_RUNS = 40;

/** The boundaries the state keeps, newest last; the comment shows at most five of them. */
export const MAX_STATUS_HISTORY = 20;

/** The phase a review waits in for a free slot, before its run starts (`enqueue()`). */
export const REVIEW_QUEUED = "Review queued";

/** The phase a review run records while it waits for the checks that gate its merge. */
export const WAITING_FOR_CHECKS = "Waiting for checks to merge";

/** The phase a build run records for the fix round it runs: `fix round 1`. */
export function fixRoundPhase(round: number): string {
  return `fix round ${round}`;
}

/** The fix round a phase names, or null: a build run's `fix round 1` (`fixRoundPhase()`). */
export function fixRoundOf(phase: string): number | null {
  const found = /^fix round (\d{1,2})$/.exec(phase);
  return found === null ? null : Number(found[1]);
}

/** A writer's `/fix` comment a fix round answers, as GitHub read it. */
export interface StatusFix {
  /** The pull request the comment is on. */
  pr: number;
  /** The comment's id: its Rebuilds line links it. */
  comment: number;
  /** The comment's author, as GitHub read them live. Shown through `inlineCode()`. */
  by: string;
}

/** One run boundary, as another agent tells the owner about it. */
export interface StatusEvent {
  /** The run it is about: the same run's later event replaces the earlier one. */
  runId: string;
  /** The agent that ran, for its run page: `plan`, `build`, `review`, `triage`, `rebase`. */
  agent: string;
  /** Which boundary this is. */
  kind: StatusEventKind;
  /** The phase the run moved to, for `kind: "phase"`; absent for a start and an end. */
  phase?: string | null;
  /** The task the run works on; absent or null for a pull request's owner, which has none. */
  task?: string | null;
  /**
   * The board revision the run wrote, for a plan, answer or tasks run's Planning line: absent on
   * every other run, and on one that wrote no revision.
   */
  revision?: string | null;
  /**
   * What the run did, in one short line, for a plan, answer or tasks run's Planning line, and for
   * a rebase run's line: the factory's own words, recorded by the run that ended.
   */
  result?: string | null;
  /**
   * The issue a build run works on, beside its `task`: the pull request's Built from line links
   * that task's brief on that board. Absent on every other run, and on one that names no board.
   */
  issue?: number | null;
  /**
   * The verdict a review run posted (`approved`, `changes requested`, ...), which its Reviews line
   * shows. Absent on every other run, and on a review run that posted none.
   */
  verdict?: string | null;
  /**
   * The page a run wrote that its line links, as a URL: the pull request review a review run
   * posted. Absent when the run wrote none.
   */
  review?: string | null;
  /**
   * Why a fix round ran, in one short line: the review's findings, a writer's `/fix`, a conflict
   * or a retry. The Rebuilds line shows it, as the issue's does. Absent on every other run.
   */
  why?: string | null;
  /**
   * The fix round a build run is (`round` of its trigger): its line says so from its first event,
   * and the round stays once the run moves to a stage. Absent on a first build, and on every run
   * that is no build's.
   */
  round?: number | null;
  /**
   * The `/fix` comment a writer's fix round answers: its Rebuilds line links the comment and its
   * author. Absent on every other run, and on a round whose request the run could not read.
   */
  fix?: StatusFix | null;
  /**
   * When the run entered its `phase`, which a turn event keeps: the line's `since` time and the
   * stuck-run limit do not restart on each turn. Absent from a run that names none.
   */
  phaseAt?: string | null;
  /**
   * The turn of the phase a build run is in, 1 for its first: its line shows it with the phase's
   * limit, so a long phase never reads as stuck. Absent on every other run, and on a phase with
   * no turns.
   */
  turn?: number | null;
  /** The turns the phase may run in all, with `turn`. Absent where no turn is named. */
  turns?: number;
  /**
   * When the phase's time limit runs out, as a time: the line names it beside the turn. Absent
   * where no turn is named.
   */
  limitAt?: string | null;
  /**
   * The merge step's result (`merged`, or why it merged nothing), for the Rebase and merge line.
   * Absent until a run decides, and on every run that merges nothing.
   */
  merge?: string | null;
  /** When the boundary happened, an ISO 8601 time. */
  at: string;
}

/** One boundary, as the state keeps it for the history. */
export interface StatusBoundary {
  runId: string;
  agent: string;
  task: string | null;
  kind: StatusEventKind;
  /** `started`, `ended`, or the phase the run moved to. */
  phase: string;
  /** The board revision the run wrote, or null. */
  revision: string | null;
  /** What the run did in one line, or null. */
  result: string | null;
  /** The issue a build run works on, or null. */
  issue: number | null;
  /** The verdict a review run posted, or null. */
  verdict: string | null;
  /** The page a run wrote that its line links, or null. */
  review: string | null;
  /** Why a fix round ran, or null. */
  why: string | null;
  /** The merge step's result, or null. */
  merge: string | null;
  /** The fix round a build run is, or null (`StatusEvent.round`). */
  round?: number | null;
  /** The `/fix` comment a writer's fix round answers, or null (`StatusEvent.fix`). */
  fix?: StatusFix | null;
  /** When the run entered its phase, or null (`StatusEvent.phaseAt`). */
  phaseAt?: string | null;
  /** The turn of the phase, or null (`StatusEvent.turn`). */
  turn?: number | null;
  /** The turns the phase may run in all (`StatusEvent.turns`). */
  turns?: number;
  /** When the phase's time limit runs out, or null (`StatusEvent.limitAt`). */
  limitAt?: string | null;
  at: string;
}

/** One run, as its latest event leaves it. */
export interface StatusRun {
  runId: string;
  agent: string;
  task: string | null;
  /** `started`, `ended`, or the phase the run moved to. */
  phase: string;
  ended: boolean;
  /** The board revision the run wrote, or null. */
  revision: string | null;
  /** What the run did in one line, or null. */
  result: string | null;
  /** The issue a build run works on, or null: the Built from line's board. */
  issue: number | null;
  /** The verdict a review run posted, or null. */
  verdict: string | null;
  /** The page a run wrote that its line links, or null. */
  review: string | null;
  /** Why a fix round ran, or null. */
  why: string | null;
  /** The merge step's result, or null. */
  merge: string | null;
  /**
   * The fix round this build run is, or null: kept once a boundary named it (`round`, or
   * `fixRoundOf()`), so a round is still one after it ended and after its boundaries left the
   * bounded history.
   */
  round: number | null;
  /** The `/fix` comment a writer's fix round answers, or null: its Rebuilds line links it. */
  fix?: StatusFix | null;
  /**
   * When the run entered the phase it shows, when a turn moved the line on since: its `since` time
   * and its limit do not restart on each turn. Absent on a run whose latest boundary began its
   * phase, and on one recorded before turns were kept.
   */
  phaseAt?: string | null;
  /** The turn of the phase the run is in, or null (`StatusEvent.turn`). */
  turn?: number | null;
  /** The turns the phase may run in all, with `turn`. */
  turns?: number;
  /** When the phase's time limit runs out, or null (`StatusEvent.limitAt`). */
  limitAt?: string | null;
  /** When the owner first saw the run, or when it started. */
  startedAt: string;
  /** When its latest boundary happened. */
  at: string;
}

/** The owner's whole state: one entry per run, and the newest boundaries. */
export interface StatusState {
  readonly runs: readonly StatusRun[];
  readonly history: readonly StatusBoundary[];
}

/** The state of an owner that was told nothing yet. */
export const EMPTY_STATUS: StatusState = { runs: [], history: [] };

/** One field of an event, on one line and within `MAX_EVENT_CHARS`; null when it holds nothing. */
function field(value: string | null | undefined): string | null {
  const text = (value ?? "").replaceAll(/\s+/g, " ").trim();
  if (text === "") return null;
  return text.length > MAX_EVENT_CHARS ? text.slice(0, MAX_EVENT_CHARS) : text;
}

/** An issue number the event names, or null when it names none or names no positive integer. */
function issueNumber(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

/** A count an event names (a turn, the turns), or null when it names no positive integer. */
function countOf(value: number | null | undefined): number | null {
  return issueNumber(value);
}

/** The `/fix` comment an event names, or null when it names none or one the factory cannot show. */
function fixOf(fix: StatusFix | null | undefined): StatusFix | null {
  if (fix === null || fix === undefined) return null;
  const pr = issueNumber(fix.pr);
  const comment = issueNumber(fix.comment);
  const by = field(fix.by);
  return pr === null || comment === null || by === null ? null : { pr, comment, by };
}

/**
 * The boundary `event` names, or null when it names none: no run, no agent, or a time that does
 * not parse. A boundary with no time would change a line to say when it happened with nothing, so
 * it is not recorded at all.
 */
function boundaryOf(event: StatusEvent): StatusBoundary | null {
  const runId = field(event.runId);
  const agent = field(event.agent);
  const at = field(event.at);
  if (runId === null || agent === null || at === null) return null;
  if (Number.isNaN(Date.parse(at))) return null;
  const phase = event.kind === "phase" ? (field(event.phase) ?? "phase") : event.kind;
  const turns = countOf(event.turns);
  return {
    runId,
    agent,
    task: field(event.task),
    kind: event.kind,
    phase,
    revision: field(event.revision),
    result: field(event.result),
    issue: issueNumber(event.issue),
    verdict: field(event.verdict),
    review: field(event.review),
    why: field(event.why),
    merge: field(event.merge),
    round: countOf(event.round),
    fix: fixOf(event.fix),
    phaseAt: field(event.phaseAt),
    turn: countOf(event.turn),
    ...(turns === null ? {} : { turns }),
    limitAt: field(event.limitAt),
    at,
  };
}

/**
 * `state` with `event` recorded: the run's latest boundary replaces its earlier one, and the
 * boundary joins the history. Both lists keep their newest entries, so a long-lived owner's
 * storage stays bounded. An event that names no boundary changes nothing, and neither does one that
 * repeats the run's latest boundary (a retried step sends it again) or arrives after the run ended,
 * but the run's own end may update its result and revision, as a run that fails after it published
 * does. What a run recorded once (its verdict, its review, its merge, why it ran, ...) stays when a
 * later boundary names none, so the queue ending the wait of a run that already ended (a redelivered
 * webhook) never empties its line. A wait for a slot (`REVIEW_QUEUED`) comes before everything a run
 * records, so one recorded after any of it changes nothing. A boundary in the phase the run is
 * already in keeps when that phase started (`phaseAt`), so a turn event moves the line on without
 * restarting its `since` time.
 */
export function applyEvent(state: StatusState | null | undefined, event: StatusEvent): StatusState {
  const current = state ?? EMPTY_STATUS;
  const boundary = boundaryOf(event);
  if (boundary === null) return current;
  const index = current.runs.findIndex((run) => run.runId === boundary.runId);
  const previous = current.runs[index] ?? null;
  const ended = boundary.kind === "ended";
  if (previous !== null && boundary.phase === REVIEW_QUEUED) return current;
  if (previous !== null && previous.ended && !ended) return current;
  const again = previous !== null && previous.ended;
  // The phase the run is already in keeps when it started, and the turn it reached, so a turn
  // event never restarts the line's `since` time or its limit.
  // Only a phase boundary moves a run within the phase it is in: a start or an end names none, and
  // a repeated one must change nothing.
  const samePhase =
    previous !== null &&
    boundary.kind === "phase" &&
    previous.phase === boundary.phase &&
    !previous.ended;
  const phaseAt = boundary.phaseAt ?? (samePhase ? (previous.phaseAt ?? previous.at) : boundary.at);
  const turn = boundary.turn ?? (samePhase ? (previous.turn ?? null) : null);
  const turns = boundary.turns ?? (samePhase ? previous.turns : undefined);
  const limitAt = boundary.limitAt ?? (samePhase ? (previous.limitAt ?? null) : null);
  const run: StatusRun = {
    runId: boundary.runId,
    agent: boundary.agent,
    task: boundary.task ?? previous?.task ?? null,
    phase: boundary.phase,
    ended,
    revision: boundary.revision ?? (again ? previous.revision : null),
    result: boundary.result ?? (again ? previous.result : null),
    issue: boundary.issue ?? previous?.issue ?? null,
    verdict: boundary.verdict ?? previous?.verdict ?? null,
    review: boundary.review ?? previous?.review ?? null,
    why: boundary.why ?? previous?.why ?? null,
    merge: boundary.merge ?? previous?.merge ?? null,
    round: boundary.round ?? fixRoundOf(boundary.phase) ?? previous?.round ?? null,
    // Kept only when a boundary names them, so a run that names none keeps its line as it was.
    ...((boundary.fix ?? previous?.fix ?? null) === null
      ? {}
      : { fix: boundary.fix ?? previous?.fix ?? null }),
    // Kept only when a turn moved the line on: a run in its phase's first boundary needs none.
    ...(phaseAt === boundary.at ? {} : { phaseAt }),
    ...(turn === null ? {} : { turn }),
    ...(turns === undefined ? {} : { turns }),
    ...(limitAt === null ? {} : { limitAt }),
    startedAt: previous?.startedAt ?? boundary.at,
    at: boundary.at,
  };
  if (
    previous !== null &&
    previous.ended === run.ended &&
    previous.phase === run.phase &&
    previous.revision === run.revision &&
    previous.result === run.result &&
    (previous.issue ?? null) === run.issue &&
    (previous.verdict ?? null) === run.verdict &&
    (previous.review ?? null) === run.review &&
    (previous.why ?? null) === run.why &&
    (previous.merge ?? null) === run.merge &&
    (previous.round ?? null) === run.round &&
    (previous.fix ?? null) === (run.fix ?? null) &&
    (previous.phaseAt ?? null) === (run.phaseAt ?? null) &&
    (previous.turn ?? null) === (run.turn ?? null) &&
    (previous.turns ?? null) === (run.turns ?? null) &&
    (previous.limitAt ?? null) === (run.limitAt ?? null)
  ) {
    return current;
  }
  const runs =
    index === -1
      ? [...current.runs, run]
      : current.runs.map((old, at) => (at === index ? run : old));
  return {
    runs: runs.slice(-MAX_STATUS_RUNS),
    history: [...current.history, boundary].slice(-MAX_STATUS_HISTORY),
  };
}

/**
 * What the state shows, as a key: a writer renders again when the key it rendered is no longer the
 * owner's, because another agent recorded a boundary while its write was out (`StatusOwner`).
 */
export function stateVersion(state: StatusState): string {
  const last = state.history.at(-1);
  return JSON.stringify([
    state.runs.map((run) => [
      run.runId,
      run.task,
      run.phase,
      run.revision,
      run.result,
      run.issue,
      run.verdict,
      run.review,
      run.why,
      run.merge,
      run.round,
      run.fix ?? null,
      run.phaseAt ?? null,
      run.turn ?? null,
      run.turns ?? null,
      run.limitAt ?? null,
      run.at,
    ]),
    last === undefined
      ? null
      : [
          last.runId,
          last.kind,
          last.phase,
          last.revision,
          last.result,
          last.issue,
          last.verdict,
          last.review,
          last.why,
          last.merge,
          last.round ?? null,
          last.fix ?? null,
          last.phaseAt ?? null,
          last.turn ?? null,
          last.turns ?? null,
          last.limitAt ?? null,
          last.at,
        ],
  ]);
}

/**
 * The run the Now line names: the run that has not ended and whose latest boundary is the newest.
 * Null when every run ended, or the owner was told of none.
 */
export function nowRun(state: StatusState): StatusRun | null {
  let found: StatusRun | null = null;
  for (const run of state.runs) {
    if (run.ended) continue;
    if (found === null || run.at >= found.at) found = run;
  }
  return found;
}

/**
 * The runs the runs section shows, newest first: each task's latest run, and every run that names
 * no task (the owner's own plan or review run). The section shows the first
 * `MAX_SHOWN_SECTION_LINES` of them and counts the rest (`fitSections()` in `render.ts`).
 */
export function latestRuns(state: StatusState): StatusRun[] {
  const seen = new Set<string>();
  const runs: StatusRun[] = [];
  for (const run of state.runs.toReversed()) {
    if (run.task !== null) {
      if (seen.has(run.task)) continue;
      seen.add(run.task);
    }
    runs.push(run);
  }
  return runs;
}

/**
 * The build runs the Building section shows, newest first: each task's latest build run, which is
 * the line the issue's builds comment used to show.
 */
export function buildingRuns(state: StatusState): StatusRun[] {
  const seen = new Set<string>();
  const runs: StatusRun[] = [];
  for (const run of state.runs.toReversed()) {
    if (run.agent !== "build" || run.task === null) continue;
    if (seen.has(run.task)) continue;
    seen.add(run.task);
    runs.push(run);
  }
  return runs;
}

/**
 * Each task's newest run id, by task: the run its status cell links (`plan/workflow.ts`), chosen by
 * its latest boundary (`StatusRun.at`), so a fix round or a newer attempt wins over the run before
 * it. A run that names no task is left out.
 */
export function runIdsByTask(state: StatusState): Map<string, string> {
  const newest = new Map<string, StatusRun>();
  for (const run of state.runs) {
    if (run.task === null) continue;
    const seen = newest.get(run.task);
    if (seen === undefined || run.at >= seen.at) newest.set(run.task, run);
  }
  return new Map([...newest].map(([task, run]) => [task, run.runId]));
}

/**
 * The plan runs the Planning section shows, newest first: every run that recorded what it did
 * (`result`), which only a plan, answer or tasks run does. Each line names its run page, the board
 * revision it wrote and that result.
 */
export function planningRuns(state: StatusState): StatusRun[] {
  return state.runs.toReversed().filter((run) => run.result !== null);
}
