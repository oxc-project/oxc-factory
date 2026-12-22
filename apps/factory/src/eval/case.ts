/**
 * The eval's case format: one recorded input from the factory's own history, the commit it runs
 * against, the known good outcome the history ended with, the outcome a good run ends with (the
 * skills its turn loads included), the skills the case carries, and the caps the run is held to. `loadCases()` validates every case before a run starts, so a case
 * that cannot be scored costs no model call.
 *
 * Pure: the runner reads the cases' directory (the eval's only files) and passes its files here,
 * so this module never touches a filesystem, a model or the network.
 */
import { z } from "zod";
import { MAX_FIX_FINDINGS, MAX_FIX_TEXT, type FixFindings } from "../review/planned.ts";
import type { Verdict } from "../review/report.ts";

/** The most a case states of its skills: the format's own limit, and what one turn needs. */
const MAX_CASE_DESCRIPTION = 1024;
const MAX_CASE_SKILLS = 30;
const MAX_CASE_LOADS = 8;

/** The agents the eval runs a case through. */
export const EVAL_AGENTS = ["plan", "build", "triage"] as const;
export type EvalAgent = (typeof EVAL_AGENTS)[number];

/**
 * The verdicts a review records (`Verdict` in `src/review/report.ts`), listed so a case's file is
 * checked against them and a change to the review's schema breaks this module's typecheck.
 */
export const EVAL_VERDICTS = [
  "approve",
  "request-changes",
  "comment",
] as const satisfies readonly Verdict[];

/** The most characters a case's recorded title and body may have. */
export const MAX_INPUT_TITLE = 500;
export const MAX_INPUT_BODY = 40_000;

/** A case id: lowercase words joined by dashes, the report's row and the run's name. */
const CASE_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** A commit sha, as `git rev-parse` writes it. */
const COMMIT = /^[0-9a-f]{40}$/;
/** A repository, as the factory's triggers name one. */
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
/** A task id on an approved board. */
const TASK_ID = /^t\d{2}$/;
/** A skill's name, as its folder gives it: lowercase words joined by dashes. */
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** The limits a case's run is held to, as the factory holds a real run. */
export interface EvalCaps {
  /**
   * The model calls the case's turn may make, set as the agent's step budget (as
   * `implementStepBudget()` sets a build's). A run that starts its last step has run out of them.
   * The budget the factory gives the case's board takes its place when the board loads: a build
   * case's task's size, or, for a triage case, a bug board's (`changeStepBudget()`), so a triage
   * case's recorded cap applies only when its board does not.
   */
  steps: number;
  /** The fix rounds a build may take after its review; 0 for an agent that has none. */
  fixRounds: number;
}

/**
 * The recorded input: the issue a run started from, and, for a build case, the approved board
 * and task it builds.
 */
export interface EvalInput {
  /** The repository the input was recorded from, `owner/repo`. */
  repo: string;
  /** The issue number the input was recorded from. */
  issue: number;
  /** The issue's title and body, as they were when the case was recorded. */
  title: string;
  body: string;
  /** The revision of the issue's approved board (`factory/plan-<issue>`); build cases only. */
  board?: string;
  /** The task of that board the case builds; build cases only. */
  task?: string;
}

/**
 * The known good outcome a case records from the factory's history: the board a maintainer
 * approved for a direction, or the change a build or a triage fix landed. It is recorded data,
 * never something a run produces, and the report shows it beside the case's score.
 */
export type EvalKnown =
  /** A plan case: the revision of the board a maintainer approved. */
  | { kind: "board"; board: string }
  /** A build or triage case: the pull request whose change merged, and its merge commit. */
  | { kind: "merge"; pullRequest: number; mergeCommit: string };

/**
 * The fix round a build case records: the head a review asked to change, and the findings it
 * recorded on it (`fixFindings()` in `src/review/planned.ts`, with the suggestions it keeps).
 * The case's `commit` is where the change starts, so the change the round works on is
 * `commit..head`, and the round's re-review judges `review.findings` against it.
 */
export interface CaseFix {
  /** The pull request whose round the case records. */
  pullRequest: number;
  /** The head the review asked to change: the round's workspace, and the re-review's previous head. */
  head: string;
  /** The verdict's findings as `fixFindings()` recorded them. */
  review: FixFindings;
}

/**
 * A skill a case carries, as `.agents/skills/<agent>/<name>/SKILL.md` would state it: the front
 * matter's name and description, and the body. The case's skills stand in for the factory's own
 * at the case's commit, where the skill may not exist yet (`turnSkills()` in `./skills.ts`).
 */
export interface CaseSkill {
  /** The name `activate_skill` takes; it must be the name of the skill's folder. */
  name: string;
  /** What the skill is for, at most `MAX_CASE_DESCRIPTION` characters. */
  description: string;
  /** The skill's text, as `activate_skill` answers it. */
  body: string;
}

/**
 * The skills a turn loaded before the turn's first `write_file` (a plan turn: before its
 * report), as the case records them: the set `skills-loaded` is measured against. Absent means
 * the turn loads none.
 */
export type EvalLoads = readonly string[];

/** What a good run of a case ends with. */
export type EvalExpectation =
  /** A plan case: a board that passes `validatePlan()` the first time it is checked. */
  | { kind: "plan"; loads?: EvalLoads }
  /** A build or triage case: the verdict a review ends the change with. */
  | { kind: "change"; verdict: Verdict; loads?: EvalLoads };

interface CaseBase {
  /** The case's name, unique in the set. */
  id: string;
  /** The commit of `input.repo` the run starts from. */
  commit: string;
  input: EvalInput;
  /** What the factory's history ended with: the approved board, or the merged change. */
  known: EvalKnown;
  caps: EvalCaps;
  /** The skills the case carries, which its turn may load with `activate_skill`. */
  skills?: readonly CaseSkill[];
}

/** A plan case: a direction issue the planner turns into a board. */
export interface PlanCase extends CaseBase {
  agent: "plan";
  expected: { kind: "plan"; loads?: EvalLoads };
}

/** A build case: the implement turn of one task on an approved board. */
export interface BuildCase extends CaseBase {
  agent: "build";
  expected: { kind: "change"; verdict: Verdict; loads?: EvalLoads };
  /**
   * The fix round the case records, for a change whose history took a round that a review's
   * findings started (never a conflict's or a writer's round, which have no findings): the run
   * starts at the reviewed head, the turn is the build's fix round (`FixRequest`), and the review
   * is a re-review of the findings (`FixFindings`). Absent for a case whose turn makes the change.
   */
  fix?: CaseFix;
}

/**
 * A triage case: a bug the triage agent confirmed, built as the factory now builds one, by the
 * build agent's implement turn on the board its hand-off writes (`caseBugBoard()` in `change.ts`).
 */
export interface TriageCase extends CaseBase {
  agent: "triage";
  expected: { kind: "change"; verdict: Verdict; loads?: EvalLoads };
}

/** A build or triage case: a task to build, or an issue to fix, whose change is reviewed. */
export type ChangeCase = BuildCase | TriageCase;

export type EvalCase = PlanCase | ChangeCase;

/** A build case that runs a recorded fix round, and is scored on the re-review's findings too. */
export type FixCase = BuildCase & { fix: CaseFix };

/** Whether the case runs a recorded fix round. */
export function isFixCase(entry: EvalCase): entry is FixCase {
  return entry.agent === "build" && entry.fix !== undefined;
}

const inputSchema = z
  .object({
    repo: z.string().regex(REPO, "must be owner/repo"),
    issue: z.number().int().positive(),
    title: z.string().trim().min(1).max(MAX_INPUT_TITLE),
    body: z.string().max(MAX_INPUT_BODY),
    board: z.string().regex(COMMIT, "must be a 40-character lowercase commit sha").optional(),
    task: z.string().regex(TASK_ID, "must be t followed by two digits").optional(),
  })
  .strict();

const knownSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("board"),
      board: z.string().regex(COMMIT, "must be a 40-character lowercase commit sha"),
    })
    .strict(),
  z
    .object({
      kind: z.literal("merge"),
      pullRequest: z.number().int().positive(),
      mergeCommit: z.string().regex(COMMIT, "must be a 40-character lowercase commit sha"),
    })
    .strict(),
]);

const capsSchema = z
  .object({
    steps: z.number().int().positive(),
    fixRounds: z.number().int().nonnegative(),
  })
  .strict();

/** A recorded finding, as `fixFindings()` keeps it (`RecordedFinding`). */
const recordedFindingSchema = z
  .object({
    path: z.string().trim().min(1),
    line: z.number().int().nonnegative(),
    severity: z.enum(["blocking", "suggestion", "question"]),
    body: z.string().max(MAX_FIX_TEXT),
    comment: z.number().int().positive().optional(),
  })
  .strict();

/** The findings a fix round is shown, as the verdict recorded them (`FixFindings`). */
const fixFindingsSchema = z
  .object({
    summary: z.string().max(MAX_FIX_TEXT),
    findings: z.array(recordedFindingSchema).min(1).max(MAX_FIX_FINDINGS),
    suggestions: z.array(recordedFindingSchema).max(MAX_FIX_FINDINGS).optional(),
  })
  .strict();

/** The recorded fix round a build case runs (`CaseFix`). */
const fixSchema = z
  .object({
    pullRequest: z.number().int().positive(),
    head: z.string().regex(COMMIT, "must be a 40-character lowercase commit sha"),
    review: fixFindingsSchema,
  })
  .strict();

/** The skills a turn may load, by name: the set `skills-loaded` measures the run's loads against. */
const loadsSchema = z
  .array(z.string().regex(SKILL_NAME, "must be lowercase words joined by dashes"))
  .max(MAX_CASE_LOADS);

/** A skill a case carries (`CaseSkill`), with the limits `buildSkills()` would hold it to. */
const caseSkillSchema = z
  .object({
    name: z.string().regex(SKILL_NAME, "must be lowercase words joined by dashes"),
    description: z.string().trim().min(1).max(MAX_CASE_DESCRIPTION),
    body: z.string().trim().min(1),
  })
  .strict();

const skillsSchema = z
  .array(caseSkillSchema)
  .max(MAX_CASE_SKILLS)
  .refine(
    (skills) => new Set(skills.map((skill) => skill.name)).size === skills.length,
    "must not name one skill twice",
  );

const expectedSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("plan"), loads: loadsSchema.optional() }).strict(),
  z
    .object({
      kind: z.literal("change"),
      verdict: z.enum(EVAL_VERDICTS),
      loads: loadsSchema.optional(),
    })
    .strict(),
]);

const caseSchema = z
  .object({
    id: z.string().regex(CASE_ID, "must be lowercase words joined by dashes"),
    agent: z.enum(EVAL_AGENTS),
    commit: z.string().regex(COMMIT, "must be a 40-character lowercase commit sha"),
    input: inputSchema,
    expected: expectedSchema,
    known: knownSchema,
    caps: capsSchema,
    fix: fixSchema.optional(),
    skills: skillsSchema.optional(),
  })
  .strict();

type ParsedCaseValue = z.infer<typeof caseSchema>;

export type CaseCheck = { ok: true; case: EvalCase } | { ok: false; errors: string[] };

/**
 * The order the eval lists ids, models and case names in: by code unit, never by locale, so two
 * runs' reports line up whatever machine wrote them.
 */
export function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * How the report shows a case's known good outcome beside its score: the approved board's
 * revision, or the pull request that merged and the commit it landed on, shortened to the twelve
 * characters the factory's logs use.
 */
export function knownText(known: EvalKnown): string {
  return known.kind === "board"
    ? `board ${known.board.slice(0, 12)}`
    : `#${known.pullRequest} ${known.mergeCommit.slice(0, 12)}`;
}

/**
 * Checks one case file's text: its shape, then that the agent and the expectation agree (a plan
 * case expects a plan, a build or triage case a change and its verdict), that a plan case records
 * the approved board while a build or triage case records the change that merged, that a build
 * case names its board and task while the others name none, and that a fix round is a build
 * case's, with at least one fix round in its caps. A case may carry `skills` and the names
 * `expected.loads` measures its turn's loads against, whichever agent's case it is.
 */
export function parseCase(text: string): CaseCheck {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    return { ok: false, errors: [`not JSON: ${String(error)}`] };
  }
  const parsed = caseSchema.safeParse(json);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map(
        (issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`,
      ),
    };
  }
  const value = parsed.data;
  const errors = caseErrors(value);
  if (errors.length > 0) return { ok: false, errors };
  const base = {
    id: value.id,
    commit: value.commit,
    input: value.input,
    caps: value.caps,
    ...(value.skills === undefined ? {} : { skills: value.skills }),
  };
  if (value.agent === "plan") {
    if (value.known.kind !== "board") {
      return { ok: false, errors: ["known: a plan case records the board a maintainer approved"] };
    }
    return {
      ok: true,
      case: {
        ...base,
        known: value.known,
        agent: "plan",
        expected: {
          kind: "plan",
          ...(value.expected.loads === undefined ? {} : { loads: value.expected.loads }),
        },
      },
    };
  }
  if (value.known.kind !== "merge") {
    return {
      ok: false,
      errors: [`known: a ${value.agent} case records the change that merged`],
    };
  }
  if (value.expected.kind !== "change") {
    return { ok: false, errors: ["expected: a build or triage case expects a change"] };
  }
  if (value.agent === "build") {
    return {
      ok: true,
      case: {
        ...base,
        known: value.known,
        agent: "build",
        expected: value.expected,
        ...(value.fix === undefined ? {} : { fix: value.fix }),
      },
    };
  }
  return {
    ok: true,
    case: { ...base, known: value.known, agent: "triage", expected: value.expected },
  };
}

function caseErrors(value: ParsedCaseValue): string[] {
  const errors: string[] = [];
  const builds = value.agent === "build";
  const namesBoard = value.input.board !== undefined || value.input.task !== undefined;
  if (builds && (value.input.board === undefined || value.input.task === undefined)) {
    errors.push("input: a build case names its board and task");
  }
  if (!builds && namesBoard) {
    errors.push(`input: a ${value.agent} case has no board or task`);
  }
  if (value.agent === "plan" && value.expected.kind !== "plan") {
    errors.push("expected: a plan case expects a plan");
  }
  if (value.agent !== "plan" && value.expected.kind !== "change") {
    errors.push(`expected: a ${value.agent} case expects a change and its verdict`);
  }
  if (!builds && value.caps.fixRounds !== 0) {
    errors.push(`caps: a ${value.agent} case has no fix rounds`);
  }
  if (value.fix !== undefined && !builds) {
    errors.push(`fix: a ${value.agent} case runs no fix round`);
  } else if (value.fix !== undefined && value.caps.fixRounds === 0) {
    errors.push("caps: a fix-round case has at least one fix round");
  }
  if (value.agent === "plan" && value.known.kind !== "board") {
    errors.push("known: a plan case records the board a maintainer approved");
  }
  if (value.agent !== "plan" && value.known.kind !== "merge") {
    errors.push(`known: a ${value.agent} case records the change that merged`);
  }
  return errors;
}

/** One case file, as the runner read it: its name in the cases' directory and its text. */
export interface CaseFile {
  name: string;
  text: string;
}

export interface LoadedCases {
  /** The cases that are well-formed, sorted by id. */
  cases: EvalCase[];
  /** Why a file is not a case, by file name, in the order the files were given. */
  errors: string[];
}

/**
 * Validates every case file: each must parse as a case, and no two may share an id. The cases
 * come back sorted by id, so a run's order never depends on the directory's.
 */
export function loadCases(files: readonly CaseFile[]): LoadedCases {
  const cases: EvalCase[] = [];
  const errors: string[] = [];
  const seen = new Map<string, string>();
  for (const file of files) {
    const parsed = parseCase(file.text);
    if (!parsed.ok) {
      errors.push(...parsed.errors.map((error) => `${file.name}: ${error}`));
      continue;
    }
    const earlier = seen.get(parsed.case.id);
    if (earlier !== undefined) {
      errors.push(
        `${file.name}: the id ${JSON.stringify(parsed.case.id)} is already in ${earlier}`,
      );
      continue;
    }
    seen.set(parsed.case.id, file.name);
    cases.push(parsed.case);
  }
  cases.sort((a, b) => compareText(a.id, b.id));
  return { cases, errors };
}
