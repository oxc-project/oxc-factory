/**
 * Runs the eval's cases against one Workers AI model, through the AI Gateway: the planner's turn
 * of a plan case, or the implement turn of a build case or of a triage case's bug board, and, for
 * a change, the review agent's verdict on it.
 *
 *   vpx apps/factory/scripts/eval.ts --model @cf/zai-org/glm-5.3
 *   vpx apps/factory/scripts/eval.ts --model @cf/zai-org/glm-5.3 --case plan-43 --limit 60
 *   vpx apps/factory/scripts/eval.ts --model @cf/deepseek-ai/deepseek-v4.1-flash-1017 --out eval-report
 *
 * Each case is cloned at its commit into a temporary directory, which the model's tools run
 * against, and driven the way its agent's step drives it (`src/eval/harness.ts`); the model's
 * calls go through `createAI`, the AI Gateway client (`src/eval/gateway.ts`). A build case also
 * needs the board revision it names, read from the clone, and its dependencies installed, as the
 * sandbox's prepare does; a triage case builds the board its bug's hand-off would write
 * (`caseBugBoard()`), and needs its dependencies too. After a change is built,
 * `vp run ready` runs in the clone — the command CI runs — and the review agent is asked for its
 * verdict on the change's diff, in one more model call.
 *
 * The run writes `report.json` and `report.md` into `--out`, naming the model, each case and the
 * factory's own commit. `--case` runs one case; every loaded case is run without it, whichever
 * agent's case it is. `--limit` overrides the case's step budget.
 *
 * Needs AI_GATEWAY_ACCOUNT_ID and AI_GATEWAY_API_TOKEN in the environment: it reads them from
 * nowhere else, and no file of the repository holds them. It needs `git`, `bash` and `vp`, and
 * nothing else: no container, no deployed Worker.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SKILL_PATH as BUILD_SKILL_PATH } from "../src/build/prompt.ts";
import { type CaseFile, type ChangeCase, loadCases, type PlanCase } from "../src/eval/case.ts";
import { caseBugBoard } from "../src/eval/change.ts";
import { gatewayCredentials, gatewayModel } from "../src/eval/gateway.ts";
import type { EvalModel } from "../src/eval/harness.ts";
import {
  CASES_DIR,
  buildRunReport,
  invalidPolicyScore,
  parseArgs,
  runChangeCase,
  runPlanCase,
  selectCases,
  unrunnableScore,
} from "../src/eval/run.ts";
import type { CaseScore } from "../src/eval/score.ts";
import { type Board, checkBoard } from "../src/plan/board.ts";
import { SKILL_PATH as PLAN_SKILL_PATH } from "../src/plan/prompt.ts";
import { SKILL_PATH as REVIEW_SKILL_PATH } from "../src/review/prompt.ts";
import {
  checkoutCommit,
  cloneAt,
  commitChange,
  factoryCommit,
  installDependencies,
  localTools,
  readBoard,
  readCaseFiles,
  readExtraSkills,
  readPolicy,
  readRootNames,
  readSkill,
  repoUrl,
  reviewTools,
  runReady,
  writeRunReport,
} from "./local.ts";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(SCRIPT_DIR, "..", "..", "..");

function short(sha: string): string {
  return sha.slice(0, 12);
}

async function main(): Promise<number> {
  const parsed = parseArgs(process.argv.slice(2));
  if (!parsed.ok) {
    console.error(parsed.error);
    return 2;
  }
  const { args } = parsed;
  const credentials = gatewayCredentials(process.env);
  if (!credentials.ok) {
    console.error(credentials.error);
    return 2;
  }
  const casesDir = join(REPO_ROOT, CASES_DIR);
  let files: CaseFile[];
  try {
    files = await readCaseFiles(casesDir);
  } catch (error) {
    if ((error as { code?: string }).code !== "ENOENT") throw error;
    console.error(`there is no cases directory at ${casesDir}`);
    return 2;
  }
  const loaded = loadCases(files);
  if (loaded.errors.length > 0) {
    for (const error of loaded.errors) console.error(error);
    return 2;
  }
  const selection = selectCases(loaded.cases, args.case);
  if (!selection.ok) {
    console.error(selection.error);
    return 2;
  }
  const factory = await factoryCommit(REPO_ROOT);
  const client = gatewayModel(args.model, credentials.credentials);
  console.log(
    `${selection.run.length} case(s) on ${args.model}, factory ${short(factory)}${args.limit === null ? "" : `, limit ${args.limit} steps`}`,
  );
  const scores: CaseScore[] = [];
  for (const entry of selection.run) {
    const dir = await mkdtemp(join(tmpdir(), "oxc-eval-"));
    try {
      console.log(`${entry.id}: cloning ${entry.input.repo} at ${short(entry.commit)}`);
      await cloneAt(repoUrl(entry.input.repo), entry.commit, dir);
      const score =
        entry.agent === "plan"
          ? await planScore(entry, dir, args.model, client, args.limit ?? undefined)
          : await changeScore(entry, dir, args.model, client, args.limit ?? undefined);
      scores.push(score);
      const failed = score.criteria.filter((criterion) => !criterion.passed);
      console.log(
        `${entry.id}: ${score.passed ? "pass" : `fail (${failed.map((criterion) => criterion.criterion).join(", ")})`}`,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  const report = buildRunReport({
    factory,
    scores,
    name: `${args.model} on factory ${short(factory)}`,
  });
  const { json, markdown } = await writeRunReport(report, resolve(args.out));
  console.log(`wrote ${json} and ${markdown}`);
  return 0;
}

/** Runs one plan case: the planner's turn on the clone, scored on its board. */
async function planScore(
  entry: PlanCase,
  dir: string,
  model: string,
  client: EvalModel,
  limit: number | undefined,
): Promise<CaseScore> {
  const policy = await readPolicy(dir);
  if (!policy.ok) return invalidPolicyScore(entry, model, policy.error);
  return runPlanCase(entry, {
    model,
    client,
    tools: localTools(dir),
    policy: policy.policy,
    root: await readRootNames(dir),
    skill: await readSkill(dir, PLAN_SKILL_PATH),
    cloneSkills: await readExtraSkills(dir, "plan"),
    limit,
  });
}

/**
 * Runs one build or triage case: its turn on the clone, then `vp run ready` and the review's
 * verdict. A build case's board is read from the clone and checked as the build's load-task
 * checks it, and a triage case's is its bug's board (`caseBugBoard()`); a case that records a fix
 * round checks the clone out at the head the review asked to change, as a fix round's sandbox is
 * prepared at the pull request's head. Both cases' turns need the clone's dependencies installed,
 * as the sandbox's prepare installs them before a turn.
 */
async function changeScore(
  entry: ChangeCase,
  dir: string,
  model: string,
  client: EvalModel,
  limit: number | undefined,
): Promise<CaseScore> {
  const policy = await readPolicy(dir);
  if (!policy.ok) {
    return unrunnableScore(
      entry,
      model,
      `the policy at the case's commit is invalid: ${policy.error}`,
    );
  }
  let board: Board | null = entry.agent === "triage" ? caseBugBoard(entry) : null;
  if (entry.agent === "build") {
    const sha = entry.input.board;
    if (sha === undefined) return unrunnableScore(entry, model, "the case names no board");
    const read = await readBoard(dir, sha);
    if (!read.ok) return unrunnableScore(entry, model, read.error);
    const checked = checkBoard(
      read.text,
      { repo: entry.input.repo, issue: entry.input.issue },
      policy.policy,
    );
    if (!checked.ok) {
      return unrunnableScore(entry, model, checked.errors[0] ?? "the board fails its checks");
    }
    board = checked.board;
  }
  // Both skills are read at the case's commit, the base of the change, before a fix round's head
  // is checked out: the review reads its skill at the base so a change cannot instruct its own
  // reviewer, and a round builds under the skill its board was built under.
  const skill = await readSkill(dir, BUILD_SKILL_PATH);
  const reviewSkill = await readSkill(dir, REVIEW_SKILL_PATH);
  // The turn's extras are the clone's at the case's commit too, for the same reason: the round
  // builds under the skills its board was built under, not under the ones its own change adds.
  const cloneSkills = await readExtraSkills(dir, "build");
  if (entry.agent === "build" && entry.fix !== undefined) {
    const checked = await checkoutCommit(dir, entry.fix.head);
    if (!checked.passed) {
      return unrunnableScore(
        entry,
        model,
        `the fix round's head is not in the clone: ${checked.log}`,
      );
    }
  }
  const installed = await installDependencies(dir);
  if (!installed.passed) {
    return unrunnableScore(entry, model, `vp install failed in the clone: ${installed.log}`);
  }
  return runChangeCase(entry, {
    model,
    client,
    tools: localTools(dir),
    reviewTools: reviewTools(dir),
    skill,
    reviewSkill,
    cloneSkills,
    board,
    diff: () => commitChange(dir, entry.commit),
    ready: async () => {
      const run = await runReady(dir);
      if (!run.passed) console.log(`${entry.id}: vp run ready failed`);
      return run;
    },
    limit,
  });
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  },
);
