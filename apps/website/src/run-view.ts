/**
 * What the run pages render, built on the server from the Cloudflare API. Every field is
 * plainly serializable (free-form values arrive as JSON strings), as server functions require.
 *
 * # What the pages and `/api` publish
 *
 * The pages and the `/api` routes are public: Void Cloud protects a whole project or nothing, so
 * there is no Access application to hide anything behind (`apps/website/AGENTS.md`). The factory's
 * status comments link these pages, and run logs hold sandbox command output, so this is the
 * written check that nothing private is published. Every field the pages and `/api` render is in
 * the tables below, and none of them is private. A field that is not here is not rendered; a new
 * one gets its row here, and its reason, before it is shown.
 *
 * Two rules make a row hold: the website keeps only the fields below out of the Cloudflare API's
 * answer (`toRunView()` and `toLogEntry()` in `run-log.ts` copy nothing else), and `run-log.ts`
 * puts every text it copies through `redactSecrets()` (`redact.ts`), which replaces credential
 * shapes with `[redacted]`. The factory asks its sandbox to mask the clone token
 * (`SandboxAgent.#exec()`), and the runner backend does; the container backend passes no mask on
 * (`ContainerSandbox.exec()`), so the redaction is what keeps a token out of the page.
 * The `?format=text` answer of `/api` prints the same fields as lines (`run-text.ts`), so these
 * tables cover it too.
 *
 * ## The agent (`/agents/$agent`, and the run page's breadcrumb)
 *
 * | Field | Source | Why it is not private |
 * | --- | --- | --- |
 * | `Agent.id`, `name`, `description`, `workflow`, `schedule` | `src/agents.ts` | the website's own fixed text about an agent |
 *
 * ## The error page (`ErrorPage`, any route)
 *
 * | Field | Source | Why it is not private |
 * | --- | --- | --- |
 * | the error's message | the failed read | the site's own words, or the Cloudflare API's message and request path, without the account id |
 *
 * ## An agent's runs (`/agents/$agent`, `/api/agents/$agent/runs`)
 *
 * | Field | Source | Why it is not private |
 * | --- | --- | --- |
 * | `RunSummary.id` | the Workflows instance id | names a public board's issue, task and attempt (`build-<issue>-<task>-<tag>-a<k>`), or a plan, review or triage run |
 * | `RunSummary.status` | the instance's status | one of the engine's status words |
 * | `RunSummary.createdOn`, `startedOn`, `endedOn` | the instance's times | when the run ran |
 * | `RunSummary.trigger` | `trigger.source` | the kind of trigger (`api`, `cron`), never its payload |
 *
 * ## One run (`/agents/$agent/runs/$runId`, `/api/agents/$agent/runs/$runId`)
 *
 * | Field | Source | Why it is not private |
 * | --- | --- | --- |
 * | `RunView.status`, `queued`, `start`, `end` | the instance | the engine's status word and times |
 * | `RunView.trigger` | `trigger.source` | the kind of trigger only |
 * | `RunView.error` | the instance's `error.message`, trimmed and redacted | the failure's message; a credential shape in it is redacted. The `run-end` event below may hold its stack, which names the public code's files |
 * | `RunView.outputJson` | the instance's `output` as JSON, redacted | what the Workflow returned: a status word, an issue or pull request number, a reason |
 * | `RunStep.name`, `start`, `end`, `success`, `attemptCount` | the instance's steps | the step's name and how it went |
 * | `RunStep.errors` | each failed attempt's `error.message`, trimmed and redacted | the attempt's failure message; a credential shape in it is redacted |
 * | `truncated` | whether the log query hit its page limit | a boolean: the page says later log entries may be missing |
 *
 * ## A run's log (`LogEntry`, the same page and route)
 *
 * | Field | Source | Why it is not private |
 * | --- | --- | --- |
 * | `id`, `time`, `level` | the Workers Logs event | the platform's own metadata |
 * | `kind` | the event's shape | `exec`, `event` or `platform` |
 * | `title` | the command for `exec`, the event's name for `event`, the platform's message for `platform` | redacted |
 * | `summary`, `details`, `fieldsJson` | the fields the factory logged (`log()` in `apps/factory/src/log.ts`) | facts about a run (issue and pull request numbers, paths, counts, statuses, GitHub logins), and free text: the model's reports, rendered triage comments, and error messages with their stacks. All of it is about a public repository, the factory logs no credential, prompt or conversation as a field, and each string is redacted |
 * | `exec.source` | who ran the command | `factory`, `build-cache`, or the agent tool's name |
 * | `exec.command` | the command's `argv` | the token reaches git through `GIT_CONFIG_*` env vars, never a command line; redacted anyway |
 * | `exec.cwd` | the command's directory | the sandbox's own path |
 * | `exec.exitCode`, `durationMs` | the command's result | two numbers |
 * | `exec.stdout`, `stderr` | the command's output, its tail kept | sandbox output; the factory masks the clone token where the backend can, and `redactSecrets()` covers the rest |
 * | `exec.stdinChars` | the stdin's length | a count: the stdin itself is never logged (`SandboxAgent.#exec()`), so a prompt written to a command stays off the page |
 *
 * One platform line is not this run's own invocation: the container's lifecycle message
 * (`cf-container`), which the runtime emits for the account's sandbox container, so the page shows
 * those for the run's time window. It says that a container started or stopped, and carries no
 * repository, issue, command or output text.
 *
 * ## A board (`/plans/$owner/$name/$issue`, the fields of `plan-board.ts`)
 *
 * The page reads a board branch of a public repository without credentials, at one tip, so every
 * field below is already public on GitHub. The factory's status comment shows the same board.
 *
 * | Field | Source | Why it is not private |
 * | --- | --- | --- |
 * | `repo`, `issue`, `branch`, `tip` | the route and `board.json` | a public repository, its issue and the board branch's commit |
 * | `title`, `summary`, `baseSha`, `planRun`, `plannedAt`, `replan` | `board.json` | the direction as the planner wrote it, and the run that planned it |
 * | `phase`, `questionsRound`, `outline`, `outOfScope` | `board.json` | the planner's own words and numbers |
 * | `questions` (`id`, `text`, `options`, `recommended`, `kind`, `tasks`) | `board.json` | the planner's questions for the issue's writers |
 * | `questions[].answer` (`kind`, `option`, `text`, `by`, `at`) | `board.json` | the answer a writer gave in an issue comment, and their GitHub login |
 * | `settled` (`question`, `comment`) | `board.json` | a settled question and the comment id that answered it |
 * | `tasks` (`id`, `title`, `dependsOn`, `files`, `changes`, `brief`, `done`, `size`, `build`, `merge`) | `board.json` | the task as the planner wrote it |
 * | `tasks[].status` (`state`, `attempt`, `fixRounds`, `pr`, `head`, `reason`, `runs`) | `status.json` | the build's progress: a state word, counts, a pull request number, a commit, a reason and build run ids |
 * | `approval` (`approvedSha`, `by`, `at`) | `approval.json` | who approved which revision, and when |
 * | `build` (`boardSha`, `state`, `stopped`, `sandboxMs`, `budgetMs`, `measures`) | `status.json` | the build's state, its sandbox time against its budget, and its counts |
 * | `warnings` | the page's own shape errors | which field of `board.json` or `status.json` the page could not read |
 *
 * ## What the website never reads
 *
 * These hold private data, and no page or route renders them: the instance's `params` (the
 * trigger's payload, which carries an issue or pull request body and the run's inputs), a step's
 * `output` (the engine saves every step's result), a command's `env` and `stdin`, the request's
 * `CLOUDFLARE_READ_TOKEN`, and the account id: a Cloudflare API error reaches `/api` as its
 * message alone (`answer()` in `server/api.ts`), and the error page (`ErrorPage`) as its message
 * with the request path, from which `withoutAccount()` takes the account (`redact.ts`).
 */

import type { InstanceStatus } from "./server/cloudflare.ts";

/** One row of an agent's runs list. */
export interface RunSummary {
  id: string;
  status: InstanceStatus;
  createdOn: string;
  startedOn: string | null;
  endedOn: string | null;
  trigger: string | null;
}

export interface RunStep {
  name: string;
  start: string | null;
  end: string | null;
  /** `null` while the step is running. */
  success: boolean | null;
  attemptCount: number;
  /** Error messages of failed attempts, oldest first, each redacted. */
  errors: string[];
}

export interface RunView {
  status: InstanceStatus;
  queued: string | null;
  start: string | null;
  end: string | null;
  trigger: string | null;
  /** The failure's message, redacted. */
  error: string | null;
  /** The run's return value as JSON, once it has finished, redacted. */
  outputJson: string | null;
  steps: RunStep[];
}

/** A run's log line, normalized from Workers Logs events. */
export interface LogEntry {
  id: string;
  /** Epoch milliseconds. */
  time: number;
  level: "debug" | "info" | "warn" | "error";
  /** `exec`: a sandbox command. `event`: a structured milestone. `platform`: a runtime event. */
  kind: "exec" | "event" | "platform";
  /** Event name (`run-start`, `exec`, ...) or the platform message. */
  title: string;
  /** For events: a one-line preview of the fields, and all of them as pretty JSON. Redacted. */
  summary?: string;
  /**
   * For events the page reads in words (the skills a run got, loaded, left out or fell back
   * to): the facts as lines, one each. They replace `fieldsJson`, or sit above it when the
   * event has more to say than its lines do (a turn's numbers).
   */
  details?: string[];
  fieldsJson?: string;
  exec?: {
    /** `factory` for the workflow's own commands, or the agent tool that ran it. */
    source: string;
    command: string;
    cwd: string | null;
    exitCode: number;
    durationMs: number;
    stdout: string;
    stderr: string;
    stdinChars: number | null;
  };
}
