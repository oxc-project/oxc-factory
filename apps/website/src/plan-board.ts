/**
 * The board page's pure logic: where a plan board lives, finding its tip in GitHub's ref
 * advertisement, and turning `board.json`, `status.json` and `approval.json` into the
 * serializable view the page renders. Pure, so it is unit-tested.
 *
 * The page only shows a board; it decides nothing. It reads the files without credentials, so
 * the repository must be public, and it refuses a board whose files do not have the shape the
 * factory writes (`apps/factory/src/plan/board.ts` and `status.ts`) rather than guess.
 */

/**
 * The factory's own repository: the factory's `FACTORY_REPO` binding. The board page serves a
 * board of any repository its owner owns, since the factory serves every repository of that owner
 * with the App installed and a valid config (`apps/factory/src/served.ts`), and the page reads
 * public files without credentials: a repository with no board branch has no page. A board link
 * that names no repository lands on this one. Keep it equal to that binding.
 */
export const FACTORY_REPO = "oxc-project/oxc-factory";

/** Whether two `owner/repository` full names name the same repository: GitHub ignores their case. */
export function sameRepository(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** A repository's name, as GitHub allows one: letters, digits, `-`, `_` and `.`, but not `.` or `..`. */
const REPOSITORY_NAME = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

/**
 * The repository `owner`/`name` names, when the factory's owner owns it: the factory's own in
 * `FACTORY_REPO`'s spelling, another in the owner's spelling with `name` as given. Null for
 * another owner's repository, or a name GitHub would not give a repository.
 */
export function planRepo(owner: string, name: string): string | null {
  const wanted = `${owner}/${name}`;
  if (sameRepository(FACTORY_REPO, wanted)) return FACTORY_REPO;
  const [factoryOwner = ""] = FACTORY_REPO.split("/");
  if (owner.toLowerCase() !== factoryOwner.toLowerCase()) return null;
  return REPOSITORY_NAME.test(name) ? `${factoryOwner}/${name}` : null;
}

/**
 * The factory's own repository, split into the board page's two route segments: where a board
 * link that names no repository lands.
 */
export function defaultPlanRepo(): { owner: string; name: string } {
  const [owner = "", name = ""] = FACTORY_REPO.split("/");
  return { owner, name };
}

/** The orphan branch holding issue `issue`'s board (`boardBranch()` in the factory). */
export function boardBranch(issue: number): string {
  return `factory/plan-${issue}`;
}

/** An issue number from a URL segment, or null: digits only, no leading zero. */
export function parseIssue(text: string): number | null {
  if (!/^[1-9]\d{0,8}$/.test(text)) return null;
  return Number(text);
}

/**
 * The commit `ref` points at in a smart HTTP ref advertisement (`info/refs?service=git-upload-pack`,
 * protocol v0), or null when the advertisement does not list it. Throws when the text is not a
 * well-formed advertisement, so a broken response never reads as a missing branch.
 */
export function findRef(advertisement: string, ref: string): string | null {
  let rest = advertisement;
  let found: string | null = null;
  let sawService = false;
  let refs = 0;
  while (rest.length > 0) {
    const size = rest.slice(0, 4);
    if (!/^[0-9a-f]{4}$/.test(size)) throw new Error("malformed ref advertisement");
    const length = Number.parseInt(size, 16);
    if (length === 0) {
      rest = rest.slice(4);
      continue;
    }
    if (length < 4 || length > rest.length) throw new Error("malformed ref advertisement");
    let line = rest.slice(4, length);
    rest = rest.slice(length);
    if (line.endsWith("\n")) line = line.slice(0, -1);
    if (!sawService) {
      if (line !== "# service=git-upload-pack")
        throw new Error("not a git-upload-pack advertisement");
      sawService = true;
      continue;
    }
    // The first ref carries the capabilities after a NUL.
    const nul = line.indexOf("\0");
    if (nul !== -1) line = line.slice(0, nul);
    const match = /^([0-9a-f]{40}) (\S+)$/.exec(line);
    if (!match) throw new Error("malformed ref advertisement");
    refs += 1;
    if (match[2] === ref) {
      if (found !== null) throw new Error(`${ref} is advertised twice`);
      found = match[1]!;
    }
  }
  if (!sawService || refs === 0) throw new Error("empty ref advertisement");
  return found;
}

// --- The view -------------------------------------------------------------------------------

export interface TaskView {
  id: string;
  title: string;
  dependsOn: string[];
  files: string[];
  /**
   * The paths the task's build creates or edits, as the planner named them in its `changes` list;
   * empty on every board planned before the planner named them, which the page still reads.
   */
  changes: string[];
  brief: string;
  done: string[];
  size: string;
  build: string;
  merge: string;
  /** From `status.json`; null before the board is approved or when it has no entry. */
  status: {
    state: string;
    attempt: number;
    fixRounds: number;
    pr: number | null;
    head: string | null;
    reason: string | null;
    /** Build run ids: every attempt's, oldest first, then the current fix round's when fixing. */
    runs: string[];
  } | null;
}

export interface QuestionView {
  id: string;
  text: string;
  options: { letter: string; text: string }[];
  recommended: string;
  /**
   * `design` when a different option would give a different task list, `detail` when its answer
   * only changes how its tasks do their work; null when the board does not carry it, which is
   * every board planned before questions had kinds (the factory reads it as `detail`).
   */
  kind: "design" | "detail" | null;
  /** A detail question's tasks, by id: the tasks its answer changes; empty for a design question. */
  tasks: string[];
  answer: {
    kind: string;
    option: string | null;
    text: string | null;
    by: string | null;
    at: string | null;
  } | null;
}

/**
 * One question a direction settled, as `board.json`'s `settled` list holds it (`SettledEntry`
 * in `apps/factory/src/plan/board.ts`): the question as it was asked, with the answer a writer
 * gave it, and the comment that gave it. A settled question is asked before any task it would
 * change, so it names no task. A box tick gave its answer with no comment to link.
 */
export interface SettledView {
  /** The question as it was asked, with its answer; its `tasks` are always empty. */
  question: QuestionView;
  /** The issue comment that gave the answer (`answer.comment`); null when a box tick gave it. */
  comment: number | null;
}

/**
 * The board's measures, as the factory writes them in `status.json` (`BoardMeasures` in
 * `apps/factory/src/plan/status.ts`): each pair is a numerator and the count it is a share of, so
 * the page divides them, and a board with nothing to divide shows why it has no number yet. Null
 * when the status does not carry them, as every status written before the board kept them does.
 */
export interface MeasuresView {
  /** The fix rounds its merged tasks spent (`fix_rounds`, never a conflict's), and those tasks. */
  mergedFixRounds: { rounds: number; tasks: number };
  /** The tasks a person must act on (`needs-person`), and how many tasks the board has. */
  needsPerson: { tasks: number; total: number };
  /**
   * The findings the counted reviews posted, by severity, how many reviews carry counts
   * (`reviews`), and how many were recorded before the factory kept them (`unknown`).
   */
  findings: {
    blocking: number;
    suggestion: number;
    question: number;
    reviews: number;
    unknown: number;
  };
}

export interface BoardView {
  repo: string;
  issue: number;
  branch: string;
  /** The branch's tip, which every file was read at. */
  tip: string;
  title: string;
  summary: string;
  baseSha: string;
  planRun: string;
  plannedAt: string;
  replan: boolean;
  /**
   * `questions` on a questions revision, which asks its design questions and plans no tasks yet;
   * null on a tasks revision, as on every board planned before questions had a phase.
   */
  phase: "questions" | null;
  /**
   * On a questions revision, which round of questions this is (`questions_round`); on a tasks
   * revision, the rounds its direction has had, or null.
   */
  questionsRound: number | null;
  /** On a questions revision, the planner's outline of the work the questions decide; empty otherwise. */
  outline: string[];
  outOfScope: string[];
  questions: QuestionView[];
  /** The questions this direction settled, with their answers; empty on a board that settled none. */
  settled: SettledView[];
  tasks: TaskView[];
  approval: { approvedSha: string; by: string; at: string } | null;
  build: {
    boardSha: string;
    state: string;
    stopped: string | null;
    sandboxMs: number;
    budgetMs: number;
    /** The board's measures; null on a status written before the board kept them. */
    measures: MeasuresView | null;
  } | null;
  /** Problems with `status.json` or `approval.json`; the board itself read fine. */
  warnings: string[];
}

type Json = Record<string, unknown>;

const SHA = /^[0-9a-f]{40}$/;

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

class ShapeError extends Error {}

function str(record: Json, key: string): string {
  const value = record[key];
  if (typeof value !== "string") throw new ShapeError(`${key} is not a string`);
  return value;
}

function nullableStr(record: Json, key: string): string | null {
  return record[key] === null ? null : str(record, key);
}

function int(record: Json, key: string, at = key): number {
  const value = record[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new ShapeError(`${at} is not a non-negative integer`);
  }
  return value;
}

/** The object at `key` of `record`, refused when it is not one; `at` names it in the error. */
function block(record: Json, key: string, at = key): Json {
  const value = record[key];
  if (!isRecord(value)) throw new ShapeError(`${at} is not an object`);
  return value;
}

/**
 * The measures `status.json` carries, in the shape `parseStatus()` accepts; null when it carries
 * none, as every status written before the board kept them does. That is not malformed: an old
 * status renders with no measures, and no warning.
 */
function readMeasures(record: Json): MeasuresView | null {
  if (record.measures === undefined) return null;
  const measures = block(record, "measures");
  const mergedFixRounds = block(measures, "merged_fix_rounds", "measures.merged_fix_rounds");
  const needsPerson = block(measures, "needs_person", "measures.needs_person");
  const findings = block(measures, "findings", "measures.findings");
  return {
    mergedFixRounds: {
      rounds: int(mergedFixRounds, "rounds", "measures.merged_fix_rounds.rounds"),
      tasks: int(mergedFixRounds, "tasks", "measures.merged_fix_rounds.tasks"),
    },
    needsPerson: {
      tasks: int(needsPerson, "tasks", "measures.needs_person.tasks"),
      total: int(needsPerson, "total", "measures.needs_person.total"),
    },
    findings: {
      blocking: int(findings, "blocking", "measures.findings.blocking"),
      suggestion: int(findings, "suggestion", "measures.findings.suggestion"),
      question: int(findings, "question", "measures.findings.question"),
      reviews: int(findings, "reviews", "measures.findings.reviews"),
      unknown: int(findings, "unknown", "measures.findings.unknown"),
    },
  };
}

function nullableInt(record: Json, key: string): number | null {
  return record[key] === null ? null : int(record, key);
}

function sha(record: Json, key: string): string {
  const value = str(record, key);
  if (!SHA.test(value)) throw new ShapeError(`${key} is not a commit SHA`);
  return value;
}

function strings(record: Json, key: string): string[] {
  const value = record[key];
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new ShapeError(`${key} is not a list of strings`);
  }
  return value;
}

function records(record: Json, key: string): Json[] {
  const value = record[key];
  if (!Array.isArray(value) || !value.every(isRecord)) {
    throw new ShapeError(`${key} is not a list of objects`);
  }
  return value;
}

/** The board's `phase`: `questions` on a questions revision, null when it plans tasks (absent). */
function boardPhase(record: Json): "questions" | null {
  if (record.phase === undefined) return null;
  const value = str(record, "phase");
  if (value !== "questions") {
    throw new ShapeError(`phase is ${JSON.stringify(value)}, not "questions"`);
  }
  return value;
}

/**
 * The question `record` holds, with `answer` when someone answered it, as the page shows it. A
 * board's `questions` entries and its `settled` entries read the same way: a settled entry is a
 * question whole, with its answer.
 */
function questionView(record: Json, answer: Json | null): QuestionView {
  const id = str(record, "id");
  const options = record.options;
  if (!isRecord(options)) throw new ShapeError(`question ${id}'s options are not an object`);
  return {
    id,
    text: str(record, "text"),
    options: ["a", "b", "c", "d"].flatMap((letter) =>
      options[letter] === undefined ? [] : [{ letter, text: str(options, letter) }],
    ),
    recommended: str(record, "recommended"),
    kind: questionKind(record, id),
    tasks: record.tasks === undefined ? [] : strings(record, "tasks"),
    answer:
      answer === null
        ? null
        : {
            kind: str(answer, "kind"),
            option: nullableStr(answer, "option"),
            text: nullableStr(answer, "text"),
            by: nullableStr(answer, "by"),
            at: nullableStr(answer, "at"),
          },
  };
}

/** A question's `kind`, or null when the board does not carry it (planned before kinds). */
function questionKind(question: Json, id: string): "design" | "detail" | null {
  if (question.kind === undefined) return null;
  const value = str(question, "kind");
  if (value !== "design" && value !== "detail") {
    throw new ShapeError(
      `question ${id}'s kind is ${JSON.stringify(value)}, not "design" or "detail"`,
    );
  }
  return value;
}

function parseJson(text: string, file: string): Json {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new ShapeError(`${file} is not JSON`);
  }
  if (!isRecord(value)) throw new ShapeError(`${file} is not an object`);
  if (value.version !== 1) throw new ShapeError(`${file} is not version 1`);
  return value;
}

const TASK_ID = /^t\d{2}$/;

/**
 * The build run ids of a task's status entry, as the factory's `buildRunId()` names them:
 * `build-<issue>-<task>-<tag>-a<k>` for every attempt dispatched, then `-f<round>` on the
 * current attempt while it is `fixing`. `<tag>` is the first 12 characters of the revision the
 * task's runs are keyed by — the task's own `run_key` (`TaskStatus.run_key`), which an amend
 * writes, else the approved board revision's sha (`boardSha`) — shortened as the factory shortens
 * it, so a re-plan's or an amended task's runs are named apart from the ones before. Earlier fix
 * rounds are not listed, since the status does not say which attempt they ran in.
 */
export function taskRuns(
  issue: number,
  boardSha: string,
  task: { id: string; state: string; attempt: number; fixRounds: number; runKey?: string },
): string[] {
  if (!TASK_ID.test(task.id)) return [];
  const tag = (task.runKey ?? boardSha).slice(0, 12);
  const runs: string[] = [];
  for (let attempt = 1; attempt <= task.attempt; attempt++) {
    runs.push(`build-${issue}-${task.id}-${tag}-a${attempt}`);
  }
  if (task.state === "fixing" && task.attempt > 0 && task.fixRounds > 0) {
    runs.push(`build-${issue}-${task.id}-${tag}-a${task.attempt}-f${task.fixRounds}`);
  }
  return runs;
}

/** The files of a board branch at one commit; null for a file the commit does not have. */
export interface BoardFiles {
  tip: string;
  board: string;
  status: string | null;
  approval: string | null;
}

/**
 * The view of issue `issue`'s board of `repository`. Throws when `board.json` is not a board of
 * that repository's issue `issue`; a malformed `status.json` or `approval.json` only drops that
 * part, with a warning.
 */
export function boardView(repository: string, issue: number, files: BoardFiles): BoardView {
  const view = readBoard(repository, issue, files.tip, parseJson(files.board, "board.json"));

  if (files.approval !== null) {
    try {
      view.approval = parseApproval(files.approval);
    } catch (error) {
      view.warnings.push(`approval.json: ${(error as Error).message}`);
    }
  }

  if (files.status !== null) {
    try {
      readStatus(issue, view, parseJson(files.status, "status.json"));
    } catch (error) {
      view.warnings.push(`status.json: ${(error as Error).message}`);
      view.build = null;
      for (const task of view.tasks) task.status = null;
    }
  }
  return view;
}

/**
 * The state the page's badge shows: the build's state once the board has one, else what the
 * board itself waits for. A questions revision waits for answers, and is never approved: the
 * factory plans the tasks once every design question has a writer's answer.
 */
export function boardState(
  view: Pick<BoardView, "build" | "phase" | "approval" | "replan">,
): string {
  if (view.build) return view.build.state;
  if (view.phase === "questions") return "questions";
  if (view.approval) return "approved";
  return view.replan ? "re-plan" : "planned";
}

/** A line of the page's facts panel: a term and what it says. */
export interface MeasureFact {
  label: string;
  value: string;
}

/**
 * The board's measures as the page shows them: the fix rounds its merged tasks spent per merged
 * task, the share of its tasks a person must act on, and the findings its counted reviews posted
 * per review, with the reviews they cover. A measure with nothing to divide says so, so the page
 * never divides by zero and a reader sees why there is no number yet.
 */
export function measureFacts(measures: MeasuresView): MeasureFact[] {
  const { mergedFixRounds, needsPerson, findings } = measures;
  const counted = findings.blocking + findings.suggestion + findings.question;
  const rounds =
    mergedFixRounds.tasks === 0
      ? "no merged task yet"
      : `${share(mergedFixRounds.rounds, mergedFixRounds.tasks)} (${count(
          mergedFixRounds.rounds,
          "round",
        )} in ${count(mergedFixRounds.tasks, "merged task")})`;
  const person =
    needsPerson.total === 0
      ? "no task yet"
      : `${needsPerson.tasks} of ${needsPerson.total} (${percent(
          needsPerson.tasks,
          needsPerson.total,
        )}%)`;
  const severities = `${findings.blocking} blocking, ${findings.suggestion} suggestion, ${findings.question} question`;
  // A review recorded before the factory kept its counts is unknown, never zero findings.
  const withoutCounts =
    findings.unknown === 0 ? "" : `; ${count(findings.unknown, "review")} without counts`;
  const reviews =
    findings.reviews === 0
      ? `no review counted yet${withoutCounts}`
      : `${share(counted, findings.reviews)} (${count(counted, "finding")} in ${count(
          findings.reviews,
          "review",
        )}: ${severities})${withoutCounts}`;
  return [
    { label: "Fix rounds per merged task", value: rounds },
    { label: "Tasks a person must act on", value: person },
    { label: "Findings per review", value: reviews },
  ];
}

/** `n` of a word, singular or plural. */
function count(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** A numerator over its denominator, to one decimal. */
function share(part: number, whole: number): string {
  return (part / whole).toFixed(1);
}

/** A share of a whole, in whole percent. */
function percent(part: number, whole: number): number {
  return Math.round((part / whole) * 100);
}

function readBoard(repository: string, issue: number, tip: string, board: Json): BoardView {
  try {
    const repo = str(board, "repo");
    if (!sameRepository(repo, repository)) {
      throw new ShapeError(`board.json is for ${repo}, not ${repository}`);
    }
    if (board.issue !== issue) throw new ShapeError(`board.json is not for issue #${issue}`);
    const direction = board.direction;
    if (!isRecord(direction)) throw new ShapeError("direction is not an object");
    if (typeof board.replan !== "boolean") throw new ShapeError("replan is not a boolean");

    const answers = new Map(
      records(board, "answers").map((answer) => [str(answer, "question"), answer] as const),
    );
    const questions = records(board, "questions").map((question) =>
      questionView(question, answers.get(str(question, "id")) ?? null),
    );
    // A settled question is not asked again, so it is off `questions` and out of `answers`: the
    // page reads its answer from this list, which is absent on a board that has settled none.
    const settled = (board.settled === undefined ? [] : records(board, "settled")).map(
      (entry): SettledView => {
        const id = str(entry, "id");
        const answer = block(entry, "answer", `settled ${id}'s answer`);
        return { question: questionView(entry, answer), comment: nullableInt(answer, "comment") };
      },
    );

    const phase = boardPhase(board);
    const questionsRound =
      board.questions_round === undefined ? null : int(board, "questions_round");
    const outline = board.outline === undefined ? [] : strings(board, "outline");

    const ids = new Set<string>();
    const tasks = records(board, "tasks").map((task): TaskView => {
      const id = str(task, "id");
      if (!TASK_ID.test(id) || ids.has(id)) throw new ShapeError(`task id ${id} is not valid`);
      ids.add(id);
      return {
        id,
        title: str(task, "title"),
        dependsOn: strings(task, "depends_on"),
        files: strings(task, "files"),
        changes: task.changes === undefined ? [] : strings(task, "changes"),
        brief: str(task, "brief"),
        done: strings(task, "done"),
        size: str(task, "size"),
        build: str(task, "build"),
        merge: str(task, "merge"),
        status: null,
      };
    });

    return {
      repo: repository,
      issue,
      branch: boardBranch(issue),
      tip,
      title: str(direction, "title"),
      summary: str(board, "summary"),
      baseSha: sha(board, "base_sha"),
      planRun: str(board, "plan_run"),
      plannedAt: str(board, "planned_at"),
      replan: board.replan,
      phase,
      questionsRound,
      outline,
      outOfScope: strings(board, "out_of_scope"),
      questions,
      settled,
      tasks,
      approval: null,
      build: null,
      warnings: [],
    };
  } catch (error) {
    if (error instanceof ShapeError) throw new Error(`board.json: ${error.message}`);
    throw error;
  }
}

function parseApproval(text: string): BoardView["approval"] {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new ShapeError("not JSON");
  }
  if (!isRecord(value)) throw new ShapeError("not an object");
  return { approvedSha: sha(value, "approved_sha"), by: str(value, "by"), at: str(value, "at") };
}

function readStatus(issue: number, view: BoardView, status: Json): void {
  const boardSha = sha(status, "board_sha");
  view.build = {
    boardSha,
    state: str(status, "state"),
    stopped: nullableStr(status, "stopped"),
    sandboxMs: int(status, "sandbox_ms"),
    budgetMs: int(status, "budget_ms"),
    measures: readMeasures(status),
  };
  const byId = new Map(view.tasks.map((task) => [task.id, task] as const));
  for (const entry of records(status, "tasks")) {
    const task = byId.get(str(entry, "id"));
    if (!task) throw new ShapeError(`task ${str(entry, "id")} is not on the board`);
    if (task.status) throw new ShapeError(`task ${task.id} is listed twice`);
    const head = entry.head === null ? null : sha(entry, "head");
    const state = str(entry, "state");
    const attempt = int(entry, "attempt");
    const fixRounds = int(entry, "fix_rounds");
    // The revision the task's runs are keyed by, which an amend writes; absent on a task the
    // approved board itself started.
    const runKey = entry.run_key === undefined ? undefined : sha(entry, "run_key");
    task.status = {
      state,
      attempt,
      fixRounds,
      pr: nullableInt(entry, "pr"),
      head,
      reason: nullableStr(entry, "reason"),
      runs: taskRuns(issue, boardSha, { id: task.id, state, attempt, fixRounds, runKey }),
    };
  }
}
