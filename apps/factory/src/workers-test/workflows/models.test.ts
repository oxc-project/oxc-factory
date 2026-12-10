/**
 * Per-agent models in workerd: a run's models come from configuration, not from the code. The plan
 * Workflow's prepare step reads the repository's `.agents/models.json` at the default branch's head
 * through the GitHub API (`prepareSandbox()`, `src/steps.ts`), `SandboxAgent.prepare()` resolves the
 * agent's pair from it and the factory's `FACTORY_MODELS` (`chooseModels()`, `src/model.ts`) and
 * logs `models-chosen` with where it came from, and the planner's turns (the questions round, then
 * the plan) call that pair: the fake model records the model id each request went to.
 *
 * A pair the factory's allowlist does not name is refused like an invalid file: the run calls the
 * factory's choice, and `models-invalid` is logged.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { MODELS_PATH } from "../../model.ts";
import { planRunId, type PlanTrigger } from "../../plan/webhook.ts";
import { fakeSandbox } from "../fakes/container.ts";
import { fakeGitHub } from "../fakes/github.ts";
import { fakeModel } from "../fakes/model.ts";
import { reset, setupFakes, startRun, teardownFakes, type RunHandle } from "../fakes/runs.ts";

const REPO = "oxc-project/oxc-factory";

/** The two models `FACTORY_MODELS` names, as the Worker's bindings do. */
const GLM = "@cf/zai-org/glm-5.3";
const DEEPSEEK = "@cf/deepseek-ai/deepseek-v4.1-flash-1017";
/** A model the factory's allowlist does not name, which a repository may not pick. */
const OTHER = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

/** A plan `checkPlan()` accepts: one small task, no questions, under the status comment's caps. */
const PLAN = {
  summary: "Add a page to the website.",
  tasks: [
    {
      id: "t01",
      title: "Add the page",
      depends_on: [],
      files: ["apps/website/src/"],
      brief: "Add the page.",
      done: ["the page is served"],
      size: "S" as const,
    },
  ],
  questions: [],
  out_of_scope: [],
};

/** A phrase of the questions round's prompt, which comes before the planner's turn. */
const DESIGN_TEST = "decide whether the plan depends on a design decision";

/** The questions round the planner returns: no design decision, so the run goes on to the plan. */
const NO_QUESTIONS = { summary: "Add a page to the website.", questions: [], outline: [] };

function trigger(issue: number): PlanTrigger {
  return { issue, kind: "plan", deliveryId: `delivery-${issue}`, labeler: "maintainer" };
}

/** The entries `console.log` and `console.warn` got, as the factory logs them. */
function captureLogs() {
  const info: Record<string, unknown>[] = [];
  const warn: Record<string, unknown>[] = [];
  vi.spyOn(console, "log").mockImplementation((entry?: unknown) => {
    info.push(entry as Record<string, unknown>);
  });
  vi.spyOn(console, "warn").mockImplementation((entry?: unknown) => {
    warn.push(entry as Record<string, unknown>);
  });
  return { info, warn };
}

/** Seeds the repository with `modelsFile` at `MODELS_PATH`, and starts issue `issue`'s plan run. */
async function startPlan(issue: number, modelsFile: string | null): Promise<RunHandle> {
  const github = fakeGitHub().seedRepository({ owner: "oxc-project", repo: "oxc-factory" });
  github.seedPermission("maintainer", "admin");
  const head = await github.seedCommit({
    message: "Seed the repository",
    files: {
      "AGENTS.md": "# Agents\n",
      ".agents/skills/plan/SKILL.md": "---\nname: plan\ndescription: plan\n---\nPlan it.\n",
      ...(modelsFile === null ? {} : { [MODELS_PATH]: modelsFile }),
    },
  });
  github.seedBranch("main", head);
  fakeSandbox().scriptPrepare({ headSha: head });
  fakeGitHub().seedIssue({
    number: issue,
    title: "A direction",
    body: "Plan this.",
    labels: ["plan: run"],
    events: [{ event: "labeled", label: "plan: run", actor: "maintainer" }],
  });
  fakeModel().answer(
    { when: DESIGN_TEST, toolCalls: [{ name: "think_final_answer", args: NO_QUESTIONS }] },
    { toolCalls: [{ name: "think_final_answer", args: PLAN }] },
  );
  return startRun({
    workflow: "PLAN_WORKFLOW",
    agent: { binding: "PLAN_AGENT", name: `${REPO}#${issue}` },
    id: planRunId(trigger(issue)),
    params: trigger(issue),
  });
}

describe("the models a run calls", () => {
  beforeAll(setupFakes);
  afterAll(teardownFakes);
  beforeEach(reset);
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("runs the pair the repository's file chose, and logs models-chosen with its source", async () => {
    const logs = captureLogs();
    const run = await startPlan(7, JSON.stringify({ plan: { primary: DEEPSEEK, fallback: GLM } }));
    try {
      expect(await run.step("prepare")).toMatchObject({ headSha: expect.any(String) });
      expect(await run.step("validate-plan")).toMatchObject({ ok: true });
      await run.waitForStatus("complete");
    } finally {
      await run.dispose();
    }

    // The planner's turns called the repository's primary, not the code default.
    expect(fakeModel().models).toEqual([DEEPSEEK, DEEPSEEK]);
    // The file was read at the default branch's head, through the API.
    expect(logs.info.find((entry) => entry.event === "models-read")).toMatchObject({
      runId: run.id,
      path: MODELS_PATH,
      found: true,
      ok: true,
    });
    expect(logs.info.find((entry) => entry.event === "models-chosen")).toMatchObject({
      runId: run.id,
      agent: "plan",
      primary: DEEPSEEK,
      fallback: GLM,
      source: "repository",
    });
    expect(logs.warn).toEqual([]);
  });

  it("runs the factory's pair for a model it does not allow, and logs models-invalid", async () => {
    const logs = captureLogs();
    const run = await startPlan(8, JSON.stringify({ plan: { primary: OTHER, fallback: GLM } }));
    try {
      expect(await run.step("prepare")).toMatchObject({ headSha: expect.any(String) });
      expect(await run.step("validate-plan")).toMatchObject({ ok: true });
      await run.waitForStatus("complete");
    } finally {
      await run.dispose();
    }

    // The factory's default pair answered, and the run went on as if the file named none.
    expect(fakeModel().models).toEqual([GLM, GLM]);
    expect(logs.info.find((entry) => entry.event === "models-chosen")).toMatchObject({
      runId: run.id,
      agent: "plan",
      primary: GLM,
      fallback: DEEPSEEK,
      source: "factory-default",
    });
    expect(logs.warn.find((entry) => entry.event === "models-invalid")).toMatchObject({
      runId: run.id,
      path: MODELS_PATH,
      error: expect.stringContaining(OTHER),
    });
  });
});
