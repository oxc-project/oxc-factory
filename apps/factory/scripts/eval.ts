/**
 * Runs the eval's planner cases against one Workers AI model, through the AI Gateway.
 *
 *   vpx apps/factory/scripts/eval.ts --model @cf/zai-org/glm-5.3
 *   vpx apps/factory/scripts/eval.ts --model @cf/zai-org/glm-5.3 --case plan-43 --limit 60
 *   vpx apps/factory/scripts/eval.ts --model @cf/deepseek-ai/deepseek-v4.1-flash-1017 --out eval-report
 *
 * Each case is cloned at its commit into a temporary directory, which the model's tools run
 * against, and driven the way the plan agent's `plan` step drives it (`src/eval/harness.ts`); the
 * model's calls go through `createAI`, the AI Gateway client (`src/eval/gateway.ts`). The run
 * writes `report.json` and `report.md` into `--out`, naming the model, each case and the
 * factory's own commit. `--case` runs one case and every loaded case is run without it.
 *
 * Needs AI_GATEWAY_ACCOUNT_ID and AI_GATEWAY_API_TOKEN in the environment: it reads them from
 * nowhere else, and no file of the repository holds them. It needs `git` and `bash`, and nothing
 * else: no container, no deployed Worker.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type CaseFile, loadCases } from "../src/eval/case.ts";
import { gatewayCredentials, gatewayModel } from "../src/eval/gateway.ts";
import {
  CASES_DIR,
  buildRunReport,
  invalidPolicyScore,
  parseArgs,
  runPlanCase,
  selectCases,
} from "../src/eval/run.ts";
import {
  cloneAt,
  factoryCommit,
  localTools,
  readCaseFiles,
  readPlanSkill,
  readPolicy,
  readRootNames,
  repoUrl,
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
  const scores = [];
  for (const entry of selection.run) {
    const dir = await mkdtemp(join(tmpdir(), "oxc-eval-"));
    try {
      console.log(`${entry.id}: cloning ${entry.input.repo} at ${short(entry.commit)}`);
      await cloneAt(repoUrl(entry.input.repo), entry.commit, dir);
      const policy = await readPolicy(dir);
      const score = policy.ok
        ? await runPlanCase(entry, {
            model: args.model,
            client,
            tools: localTools(dir),
            policy: policy.policy,
            root: await readRootNames(dir),
            skill: await readPlanSkill(dir),
            limit: args.limit ?? undefined,
          })
        : invalidPolicyScore(entry, args.model, policy.error);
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
    skipped: selection.skipped,
    name: `${args.model} on factory ${short(factory)}`,
  });
  const { json, markdown } = await writeRunReport(report, resolve(args.out));
  console.log(`wrote ${json} and ${markdown}`);
  for (const skip of selection.skipped) console.log(`skipped ${skip.case}: ${skip.reason}`);
  return 0;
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
