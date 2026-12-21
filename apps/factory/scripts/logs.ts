/**
 * Prints a factory run's logs like a CI log.
 *
 *   vpx apps/factory/scripts/logs.ts              # list recent runs of every workflow
 *   vpx apps/factory/scripts/logs.ts <run-id>     # one run's log
 *   vpx apps/factory/scripts/logs.ts <run-id> -v  # full command output
 *
 * The workflow is taken from the run id's prefix (`RUN_ID_PREFIXES`); pass `--workflow <name>`
 * for any other id. Uses the local `cf` login (`vpx cf auth login`). Set
 * CLOUDFLARE_ACCOUNT_ID if the login can reach more than one account.
 */
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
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
/** Margin around the run's start and end when querying logs. */
const MARGIN_MS = 60_000;
const QUERY_LIMIT = 2000;

function cf(args: string[]): unknown {
  const out = execFileSync(join(APP_DIR, "node_modules/.bin/cf"), args, {
    cwd: APP_DIR,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "inherit"],
  });
  // List commands print a `result_info: {...}` line before the JSON.
  return JSON.parse(out.slice(out.search(/^[[{]/m)));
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
  $workers?: { instanceId?: string };
  $metadata: { level?: string; message?: string; type?: string; trigger?: string };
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

function listRuns(): void {
  for (const workflow of WORKFLOWS) {
    const runs = cf(["workflows", "instances", "list", "--workflow-name", workflow]) as {
      id: string;
      status: string;
      created_on?: string;
      modified_on?: string;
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
    // Platform events: show container exits, skip bare invocation records.
    const message = event.$metadata.message;
    return event.$metadata.type === "cf-container" && message
      ? `${head} container  ${message}`
      : null;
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

function showRun(runId: string, workflow: string, verbose: boolean): void {
  const instance = cf([
    "workflows",
    "instances",
    "get",
    runId,
    "--workflow-name",
    workflow,
  ]) as Instance;
  const start = Date.parse(instance.start ?? new Date().toISOString());
  const end = instance.end ? Date.parse(instance.end) : Date.now();

  console.log(`Run ${runId}: ${instance.status}`);
  for (const step of instance.steps ?? []) {
    if (step.type !== "step") continue;
    const mark = step.success === true ? "ok" : step.success === false ? "FAILED" : "running";
    console.log(`  ${step.name.padEnd(20)} ${mark}`);
  }
  if (instance.error) console.log(`  error: ${instance.error.message.trim()}`);
  if (instance.output) console.log(`  output: ${JSON.stringify(instance.output)}`);
  console.log("");

  // Filtering by our fields server-side does not match, so query the window and filter here.
  const body = {
    queryId: `factory-logs-${runId}`,
    timeframe: { from: start - MARGIN_MS, to: end + MARGIN_MS },
    view: "events",
    limit: QUERY_LIMIT,
    parameters: {},
  };
  const result = cf(["o11y", "telemetry", "query", "--body", JSON.stringify(body)]) as {
    events?: { events?: LogEvent[] };
  };
  const all = result.events?.events ?? [];
  const events = all
    .filter((event) => {
      const source = event.source;
      const tagged = typeof source === "object" && source !== null && source.runId === runId;
      return (
        tagged || event.$workers?.instanceId === runId || event.$metadata.type === "cf-container"
      );
    })
    .sort((a, b) => a.timestamp - b.timestamp);

  for (const event of events) {
    const line = render(event, verbose);
    if (line) console.log(line);
  }
  if (all.length >= QUERY_LIMIT) {
    console.log(`\n(Hit the ${QUERY_LIMIT}-event query limit; later entries may be missing.)`);
  }
  if (events.length === 0) {
    console.log("No log entries yet. Logs can take a minute to arrive after a run.");
  }
}

const args = process.argv.slice(2);
const verbose = args.includes("-v") || args.includes("--verbose");
const workflowFlag = args.indexOf("--workflow");
const workflow = workflowFlag === -1 ? undefined : args[workflowFlag + 1];
const runId = args.find(
  (arg, i) => !arg.startsWith("-") && (workflowFlag === -1 || i !== workflowFlag + 1),
);
if (runId) showRun(runId, workflow ?? workflowFor(runId), verbose);
else listRuns();
