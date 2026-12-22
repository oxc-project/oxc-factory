/**
 * Prints a factory run's logs like a CI log.
 *
 *   vpx apps/factory/scripts/logs.ts              # list recent runs of every workflow
 *   vpx apps/factory/scripts/logs.ts <run-id>     # one run's log
 *   vpx apps/factory/scripts/logs.ts <run-id> -v  # full command output
 *
 * The workflow is taken from the run id's prefix (`RUN_ID_PREFIXES`); pass `--workflow <name>`
 * for any other id. Reads the agents app's public `/api/runs` (`apps/agents`), so it needs no
 * login; set FACTORY_AGENTS_URL to read another deployment.
 */
const AGENTS_URL = process.env.FACTORY_AGENTS_URL || "https://oxc-factory-agents.void.app";
const WORKFLOWS = ["weekly", "triage", "captain", "review", "rebase", "plan", "build"] as const;
/**
 * The prefixes of each workflow's run ids: a plan run's id starts with its trigger's kind
 * (`planRunId()`), so the weekly upgrade's plan run is `bump-<issue>-…` and its `weekly` run, which
 * files the issue, is `weekly-<repo>-…`. A tasks run's id is its answer run's with `-tasks` after it.
 */
const RUN_ID_PREFIXES: Record<(typeof WORKFLOWS)[number], string[]> = {
  weekly: ["weekly-"],
  triage: ["triage-"],
  captain: ["captain-"],
  review: ["review-"],
  rebase: ["rebase-"],
  plan: ["plan-", "approve-", "implement-", "answer-", "advance-", "bug-", "amend-", "bump-"],
  build: ["build-"],
};

async function api(path: string): Promise<unknown> {
  const response = await fetch(`${AGENTS_URL}/api/runs/${path}`);
  const body = (await response.json().catch(() => null)) as { error?: string } | null;
  if (!response.ok || body === null) {
    throw new Error(`GET ${AGENTS_URL}/api/runs/${path}: ${body?.error ?? response.status}`);
  }
  return body;
}

interface Step {
  name: string;
  type: string;
  success: boolean | null;
  start: string;
  end?: string;
}

interface Instance {
  status: string;
  start?: string;
  end?: string;
  error?: { message: string } | null;
  output?: unknown;
  steps?: Step[];
}

interface LogEvent {
  timestamp: number;
  source?: Record<string, unknown> | string;
  $metadata: { level?: string };
}

/** The workflow a run id belongs to: run ids start with the agent's name. */
function workflowFor(runId: string): string {
  const workflow = WORKFLOWS.find((name) =>
    RUN_ID_PREFIXES[name].some((prefix) => runId.startsWith(prefix)),
  );
  if (!workflow) {
    throw new Error(`Cannot tell the workflow of ${runId}; pass --workflow <name>.`);
  }
  return workflow;
}

async function listRuns(): Promise<void> {
  for (const workflow of WORKFLOWS) {
    const runs = (await api(workflow)) as {
      id: string;
      status: string;
      created_on?: string;
    }[];
    console.log(`${workflow}:`);
    for (const run of runs.slice(0, 20)) {
      console.log(`  ${run.created_on ?? ""}  ${run.status.padEnd(10)}  ${run.id}`);
    }
  }
}

function time(ms: number): string {
  return new Date(ms).toISOString().slice(11, 19);
}

function indent(text: string, max: number): string {
  const clipped = text.length > max ? `…${text.slice(-max)}` : text;
  return clipped.trimEnd().replaceAll("\n", "\n            ");
}

function render(event: LogEvent, verbose: boolean): string | null {
  const level = (event.$metadata.level ?? "info").toUpperCase().padEnd(5);
  const head = `${time(event.timestamp)} ${level}`;
  const source = event.source;
  if (typeof source !== "object" || source === null || !("event" in source)) {
    return null;
  }
  const { event: name, runId: _runId, ...fields } = source;
  if (name !== "exec") return `${head} ${String(name)}  ${JSON.stringify(fields)}`;

  const max = verbose ? Number.POSITIVE_INFINITY : 600;
  const argv = (fields.argv as string[]).join(" ").replaceAll("\n", "; ");
  const command = argv.length > 200 && !verbose ? `${argv.slice(0, 200)}…` : argv;
  const lines = [
    `${head} [${String(fields.source)}] ${command} → exit ${String(fields.exitCode)} (${String(fields.durationMs)}ms)`,
  ];
  for (const stream of ["stdout", "stderr"] as const) {
    const value = fields[stream];
    const text = typeof value === "string" ? value : "";
    if (text.trim()) lines.push(`    ${stream}: ${indent(text, max)}`);
  }
  return lines.join("\n");
}

async function showRun(runId: string, workflow: string, verbose: boolean): Promise<void> {
  const { instance, events, truncated } = (await api(
    `${workflow}/${encodeURIComponent(runId)}`,
  )) as { instance: Instance; events: LogEvent[]; truncated: boolean };

  console.log(`Run ${runId}: ${instance.status}`);
  for (const step of instance.steps ?? []) {
    if (step.type !== "step") continue;
    const mark = step.success === true ? "ok" : step.success === false ? "FAILED" : "running";
    console.log(`  ${step.name.padEnd(20)} ${mark}`);
  }
  if (instance.error) console.log(`  error: ${instance.error.message.trim()}`);
  if (instance.output) console.log(`  output: ${JSON.stringify(instance.output)}`);
  console.log("");

  for (const event of events) {
    const line = render(event, verbose);
    if (line) console.log(line);
  }
  if (truncated) console.log("\n(The run logged more events than the API returns.)");
  if (events.length === 0) console.log("No log entries yet.");
}

const args = process.argv.slice(2);
const verbose = args.includes("-v") || args.includes("--verbose");
const workflowFlag = args.indexOf("--workflow");
const workflow = workflowFlag === -1 ? undefined : args[workflowFlag + 1];
const runId = args.find(
  (arg, i) => !arg.startsWith("-") && (workflowFlag === -1 || i !== workflowFlag + 1),
);
await(runId ? showRun(runId, workflow ?? workflowFor(runId), verbose) : listRuns());
