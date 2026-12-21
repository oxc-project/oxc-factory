/**
 * One sweep: the hourly run that reads the default branch's own checks, keeps the red-main record
 * the build hold is judged by, and files what only a clock finds — a red main, a broken
 * environment — so a writer sees every problem without watching runs (`q3`; the plan's §14).
 *
 * A Worker cron has no working hours, so the sweep runs every hour of the day: the hold a red
 * main sets lasts until a full sweep sees main green again (q3). Two sweeps in a row must read the
 * head green before the hold is released, and only the sweep's own reads count toward that
 * (`recordMainRead()` in `../filing/main.ts`): a green read an advance makes never releases it,
 * and a read that says nothing (an unknown one, or one of a commit that is not the head) starts
 * the count over or leaves the record as it is. A read carries its tick as its time, so a step
 * that runs again writes nothing and counts one green sweep once (`sweepMainRead()`).
 *
 * No CI or push event reaches the factory for the default branch, so the release is what starts
 * the builds again: it sends an advance to every board in the filing object's registry, and a
 * board whose queue is busy keeps to its own next advance (`enqueueIfIdle()`). A board approved
 * before the registry existed is registered by its next advance (§4). The release also closes the
 * `main:red` issue the red read filed (§6).
 *
 * It also files the runs that sit in one build stage past that stage's limit, and closes their
 * issues once the runs have ended (§6): a run that will not finish is one a writer must see, and
 * no other reader notices it (./stuck.ts).
 *
 * Every GitHub read and write is a step's, as AGENTS.md's Security rule says, and every report
 * goes through the one filing helper (`fileReport()`): the object decides, the step writes. The
 * run reads the repository's config, so with `agents.self_filing` off (the default) nothing is
 * filed. Last, it logs the day's kept-over-cap reports, so the website shows them rather than
 * losing them.
 */
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { buildAgent, filingAgent, planAgent, repositories } from "../agents.ts";
import { websiteUrl } from "../build/progress.ts";
import {
  defaultBranchHead,
  deploymentCaps,
  readRepositoryConfig,
  type BuildFailure,
  type RepositoryConfig,
} from "../environment.ts";
import { readBaseChecks } from "../filing/checks.ts";
import { filingEnabled } from "../filing/decide.ts";
import type { MainRead } from "../filing/main.ts";
import {
  mainRedReport,
  reportKey,
  stuckRunReport,
  type CheckState,
  type Report,
} from "../filing/report.ts";
import { fileReport } from "../filing/step.ts";
import {
  appCredentials,
  connectApp,
  fileAt,
  httpStatus,
  parseRepo,
  type Octokit,
  type RepoRef,
} from "../github.ts";
import { describeError, log } from "../log.ts";
import { BOARD_FILE } from "../plan/board.ts";
import { planBranch } from "../plan/branch.ts";
import { STATUS_FILE } from "../plan/status.ts";
import type { PlanTrigger } from "../plan/webhook.ts";
import { snapshotRegistry } from "../snapshots.ts";
import { GITHUB_RETRY } from "../steps.ts";
import { brokenEnvironmentReport, environmentFailureNames } from "./env.ts";
import { sweepMainRead } from "./record.ts";
import {
  bumpBoard,
  endedStatus,
  isStuck,
  mergeStuck,
  ownStuckIssue,
  runEnded,
  runningTasks,
  stuckKey,
  stuckRecord,
  type StuckRun,
} from "./stuck.ts";

/** The sweep's params: the cron tick it is for, in epoch milliseconds. */
export interface SweepParams {
  /** When the cron fired, as `ScheduledController.scheduledTime` gives it. */
  tick: number;
}

/** What one repository's sweep found, and what its steps did about it. */
export interface SweptRepo {
  /** The repository whose default branch it read. */
  repo: string;
  /** The default branch's head when the sweep read it, or null when the branch could not be read. */
  head: string | null;
  /** What the head's required checks said: red, green, or unknown. */
  state: CheckState;
  /** Whether the read was of the branch's current head: only such a read is recorded or filed. */
  current: boolean;
  /** Whether new builds are held after this read. */
  held: boolean;
  /** Whether this read released the hold: two sweeps in a row read the head green. */
  released: boolean;
  /** The `main:red` issue this sweep filed or commented on, when the head read red. */
  mainIssue: number | null;
  /** The `main:red` issue this sweep closed, when it released the hold. */
  closedIssue: number | null;
  /** The `env:broken` issue this sweep filed or commented on. */
  envIssue: number | null;
  /** The stuck runs this sweep filed an issue for, and those whose issue it closed. */
  stuck: StuckFiling;
  /** The boards the release woke, and those it left to their own next advance. */
  boards: Boards;
  /** How many of the ledger's kept reports this sweep logged. */
  kept: number;
}

/** What the stuck-run steps of one repository did. */
export interface StuckFiling {
  /** The `stuck` issues this sweep filed or commented on, one per stuck run. */
  filed: number[];
  /** The `stuck` issues it closed, because their run has ended. */
  closed: number[];
}

/** A sweep that filed and closed no stuck run, for a repository that files nothing. */
function noStuck(): StuckFiling {
  return { filed: [], closed: [] };
}

/** The filing object's record of the stuck runs the sweep filed and has not closed yet. */
const STUCK_RECORD = "stuck";

/** The release's answer, as `fanOutMerged()`'s is: what each board's queue said. */
export interface Boards {
  started: number[];
  busy: number[];
  failed: number[];
}

/** What the run answers: what every repository it swept found. */
export interface SweepResult {
  /** The cron tick the run is for, in epoch milliseconds. */
  tick: number;
  repos: SweptRepo[];
}

/** What the main step read, recorded and judged, for the steps after it. */
interface MainStep {
  head: string | null;
  sha: string;
  state: CheckState;
  /** Whether the read was of the branch's current head, so it may start the hold or file. */
  current: boolean;
  /** Whether the repository asks the factory to file (`agents.self_filing`). */
  filing: boolean;
  /** Whether new builds are held after this read. */
  held: boolean;
  /** Whether this read released the hold. */
  released: boolean;
}

/** A release that woke no board, for a sweep that did not release the hold. */
function noBoards(): Boards {
  return { started: [], busy: [], failed: [] };
}

/**
 * The tip of direction issue `issue`'s board branch, or null when there is no such branch: the
 * sweep reads the board's `status.json` there, as the scheduler writes it.
 */
async function boardTip(github: Octokit, ref: RepoRef, issue: number): Promise<string | null> {
  try {
    const { data } = await github.rest.git.getRef({ ...ref, ref: `heads/${planBranch(issue)}` });
    return data.object.sha;
  } catch (error) {
    // 404: no such branch.
    if (httpStatus(error) === 404) return null;
    throw error;
  }
}

/** Closes `issue` in `repo` as completed, in the step that calls it: the factory's own write. */
async function closeIssue(env: Env, repo: string, issue: number): Promise<void> {
  const ref = parseRepo(repo);
  const { github } = await connectApp(appCredentials(env), ref);
  await github.rest.issues.update({
    ...ref,
    issue_number: issue,
    state: "closed",
    state_reason: "completed",
  });
}

export class SweepWorkflow extends WorkflowEntrypoint<Env, SweepParams> {
  async run(event: WorkflowEvent<SweepParams>, step: WorkflowStep): Promise<SweepResult> {
    const runId = event.instanceId;
    const tick = event.payload.tick;
    // The repository list and its log are a step's: code outside steps runs again on every
    // replay, so a log there would repeat (AGENTS.md, Workflows).
    const repos = await step.do("sweep-repositories", async () => {
      const listed = repositories(this.env.PLAN_REPO);
      if (listed.length === 0) log("sweep-no-repository", { runId, tick }, "warn");
      return listed;
    });
    const swept: SweptRepo[] = [];
    for (const repo of repos) swept.push(await this.#sweep(repo, runId, tick, step));
    return { tick, repos: swept };
  }

  /**
   * One repository's sweep: the main read and its record, then what that read says to file and to
   * release, the stuck runs of its boards, and the kept reports. Each is a step of its own, so a
   * retry repeats only its own write, and a filing that fails is logged and fails nothing.
   */
  async #sweep(repo: string, runId: string, tick: number, step: WorkflowStep): Promise<SweptRepo> {
    const main = await step.do(`sweep-main:${repo}`, GITHUB_RETRY, () =>
      this.#readMain(repo, runId, tick),
    );
    // A read of a commit that is not the branch's current head says nothing about main now.
    const red = main.filing && main.current && main.state === "red";
    const mainIssue = red ? await this.#fileMainRed(repo, runId, step) : null;
    const envIssue = main.filing ? await this.#fileEnvironment(repo, runId, step) : null;
    const stuck = main.filing ? await this.#stuck(repo, runId, tick, step) : noStuck();
    const closedIssue = main.released ? await this.#closeMainRed(repo, runId, step) : null;
    const boards = main.released ? await this.#release(repo, runId, step) : noBoards();
    const kept = await this.#logKept(repo, runId, step);
    return {
      repo,
      head: main.head,
      state: main.state,
      current: main.current,
      held: main.held,
      released: main.released,
      mainIssue,
      closedIssue,
      envIssue,
      stuck,
      boards,
      kept,
    };
  }

  /**
   * Reads the default branch's current head and what its required checks say, then records the
   * read as the sweep's (`recordMain()`), which is the only reader whose green reads release the
   * hold. The read carries the tick as its time, so a step that runs again writes nothing and
   * counts one green sweep once (`sweepMainRead()`). With `agents.self_filing` off there is no
   * hold to keep, so nothing is recorded, as `holdFact()` reads it. A rate-limited read is
   * thrown, so the step retries it.
   */
  async #readMain(repo: string, runId: string, tick: number): Promise<MainStep> {
    const ref = parseRepo(repo);
    const { github } = await connectApp(appCredentials(this.env), ref);
    const config = await readRepositoryConfig(github, repo, runId);
    const filing = filingEnabled(config);
    const { defaultBranch, commit } = await defaultBranchHead(github, ref);
    const checks = await readBaseChecks(github, ref, defaultBranch, commit);
    let held = false;
    let released = false;
    if (filing) {
      const records = filingAgent(this.env, repo);
      const read: MainRead = {
        head: checks.head,
        sha: checks.sha,
        state: checks.state,
        reader: "sweep",
        now: tick,
      };
      // A step that runs again finds its tick's read already in the record: it writes nothing.
      const decided = sweepMainRead(await records.main(), read);
      if (decided.record) await records.recordMain(read);
      held = decided.held;
      released = decided.released;
    }
    const current = checks.head !== null && checks.head === checks.sha;
    log("sweep-main", {
      runId,
      repo,
      head: checks.head,
      sha: checks.sha,
      state: checks.state,
      current,
      filing,
      held,
      released,
    });
    return {
      head: checks.head,
      sha: checks.sha,
      state: checks.state,
      current,
      filing,
      held,
      released,
    };
  }

  /** Files `main:red` for a head that read red, in a step of its own. */
  async #fileMainRed(repo: string, runId: string, step: WorkflowStep): Promise<number | null> {
    return await this.#file(repo, runId, step, `sweep-main-red:${repo}`, mainRedReport(repo));
  }

  /**
   * Files `env:broken` when one of the repository's stored environment failures says so: two
   * builds in a row failed with the environment's inputs unchanged (t05's rule). The records are
   * the agent classes' for this repository (`environmentFailureNames()`).
   */
  async #fileEnvironment(repo: string, runId: string, step: WorkflowStep): Promise<number | null> {
    const name = `sweep-env:${repo}`;
    return await step
      .do(name, GITHUB_RETRY, async () => {
        const registry = snapshotRegistry(this.env);
        const failures: (BuildFailure | null)[] = [];
        for (const snapshot of environmentFailureNames(repo)) {
          failures.push(await registry.getBuildFailure(snapshot));
        }
        const report = brokenEnvironmentReport(repo, failures);
        if (report === null) {
          log("sweep-env", { runId, repo, broken: false });
          return null;
        }
        return await this.#write(repo, runId, name, report);
      })
      .catch(async (error: unknown) => {
        await this.#failed(step, `${name}-failed`, "filing-failed", {
          runId,
          repo,
          step: name,
          kind: "env",
          ...describeError(error),
        });
        return null;
      });
  }

  /**
   * Closes the `main:red` issue the hold's red read filed (§6): the issue the report's key
   * recorded, closed as completed, so a later red main either reopens it or files anew
   * (`filingDecision()`). A key with no issue closes nothing.
   */
  async #closeMainRed(repo: string, runId: string, step: WorkflowStep): Promise<number | null> {
    const name = `sweep-close-main:${repo}`;
    return await step
      .do(name, GITHUB_RETRY, async () => {
        const recorded = await filingAgent(this.env, repo).keyed(reportKey(mainRedReport(repo)));
        if (recorded === null) {
          log("sweep-close-main", { runId, repo, issue: null });
          return null;
        }
        await closeIssue(this.env, recorded.repo, recorded.issue);
        log("sweep-close-main", { runId, repo, issue: recorded.issue });
        return recorded.issue;
      })
      .catch(async (error: unknown) => {
        await this.#failed(step, `${name}-failed`, "sweep-close-main-failed", {
          runId,
          repo,
          ...describeError(error),
        });
        return null;
      });
  }

  /**
   * The repository's stuck runs: the runs past their stage's limit, the issue each files, and the
   * ones whose run has ended, closed (§6). The read is a step of its own, and so is each issue's
   * write, so a retry repeats only its own read or write. The report's key names the run, so two
   * sweeps that see one run file one issue; the object's record of what it filed is what lets a
   * later sweep close them (`#closeStuck()`).
   */
  async #stuck(
    repo: string,
    runId: string,
    tick: number,
    step: WorkflowStep,
  ): Promise<StuckFiling> {
    const name = `sweep-stuck:${repo}`;
    const found = await step
      .do(name, GITHUB_RETRY, () => this.#readStuck(repo, runId, tick))
      .catch(async (error: unknown) => {
        await this.#failed(step, `${name}-failed`, "sweep-stuck-failed", {
          runId,
          repo,
          ...describeError(error),
        });
        return [] as StuckRun[];
      });
    const filed: number[] = [];
    const recorded: StuckRun[] = [];
    for (const run of found) {
      const issue = await this.#fileStuck(repo, runId, step, run);
      if (issue === null) continue;
      filed.push(issue);
      recorded.push(run);
    }
    await this.#recordStuck(repo, runId, step, recorded);
    const closed = await this.#closeStuck(repo, runId, step);
    return { filed, closed };
  }

  /**
   * The runs of the repository's boards that are stuck: each board in the filing object's
   * registry, its `status.json` at the branch's tip, and every building or fixing task's run, read
   * from the build agent's progress record and the run's Workflow status. The tip's `board.json`
   * says whether the board is a bump board's, whose implement phase may take longer. A board with
   * no branch, or a file that does not name its tasks, is left alone: the sweep reports no run on
   * a guess.
   */
  async #readStuck(repo: string, runId: string, tick: number): Promise<StuckRun[]> {
    const ref = parseRepo(repo);
    const { github } = await connectApp(appCredentials(this.env), ref);
    const config = await readRepositoryConfig(github, repo, runId);
    const stuck: StuckRun[] = [];
    for (const board of await filingAgent(this.env, repo).boards()) {
      const tip = await boardTip(github, ref, board.issue);
      if (tip === null) continue;
      const status = await fileAt(github, ref, STATUS_FILE, tip);
      const bump = bumpBoard(await fileAt(github, ref, BOARD_FILE, tip));
      for (const run of runningTasks(status, board.issue)) {
        const progress = await (
          await buildAgent(this.env, repo, run.issue, run.task)
        ).readProgress();
        const record = progress?.runs.find((one) => one.runId === run.run) ?? null;
        const live = await this.#liveStatus(run.run);
        if (!isStuck({ run: record, live, now: tick, config, bump })) continue;
        stuck.push(run);
      }
    }
    log("sweep-stuck", { runId, repo, found: stuck.length });
    return stuck;
  }

  /**
   * The run's Workflow status, as the Workflows API gives it, or null when no instance answers by
   * that id: the run never started, or its instance is past retention. `queued` is what a run
   * waiting for a slot behind the build Workflow's concurrency limit answers.
   */
  async #liveStatus(runId: string): Promise<string | null> {
    try {
      const instance = await this.env.BUILD_WORKFLOW.get(runId);
      return (await instance.status()).status;
    } catch (error) {
      if (error instanceof Error && /not.?found/i.test(error.message)) return null;
      throw error;
    }
  }

  /** Files one stuck run's issue, in a step of its own (`#file()`). */
  async #fileStuck(
    repo: string,
    runId: string,
    step: WorkflowStep,
    run: StuckRun,
  ): Promise<number | null> {
    return await this.#file(
      repo,
      runId,
      step,
      `sweep-stuck:${repo}:${run.issue}/${run.task}`,
      stuckRunReport({ repo, issue: run.issue, task: run.task, run: run.run, agent: "build" }),
    );
  }

  /**
   * Keeps the runs whose issue this sweep filed in the object's `stuck` record, so a later sweep
   * closes their issues once the runs have ended. One entry per run, so a step that runs again
   * writes the same record.
   */
  async #recordStuck(
    repo: string,
    runId: string,
    step: WorkflowStep,
    runs: readonly StuckRun[],
  ): Promise<number> {
    if (runs.length === 0) return 0;
    const name = `sweep-stuck-record:${repo}`;
    return await step
      .do(name, async () => {
        const filing = filingAgent(this.env, repo);
        const current = stuckRecord(await filing.getRecord(STUCK_RECORD));
        const next = mergeStuck(current, runs);
        if (next.length !== current.length) await filing.putRecord(STUCK_RECORD, next);
        return next.length;
      })
      .catch(async (error: unknown) => {
        await this.#failed(step, `${name}-failed`, "sweep-stuck-record-failed", {
          runId,
          repo,
          ...describeError(error),
        });
        return 0;
      });
  }

  /**
   * Closes the stuck-run issues whose run has ended (§6): each entry of the object's record, read
   * against the task's progress and the run's Workflow status, closed as completed where the key
   * recorded an issue, and dropped from the record. A run still mid-stage stays for the next
   * sweep. An issue that is the board's own direction issue is left open and dropped: the
   * no-chains rule put the report there as a comment (a bump board's direction issue is the
   * weekly upgrade issue the App filed itself), and closing it would close the board
   * (`ownStuckIssue()`).
   */
  async #closeStuck(repo: string, runId: string, step: WorkflowStep): Promise<number[]> {
    const name = `sweep-stuck-close:${repo}`;
    return await step
      .do(name, GITHUB_RETRY, async () => {
        const filing = filingAgent(this.env, repo);
        const recorded = stuckRecord(await filing.getRecord(STUCK_RECORD));
        const closed: number[] = [];
        const kept: StuckRun[] = [];
        for (const run of recorded) {
          const progress = await (
            await buildAgent(this.env, repo, run.issue, run.task)
          ).readProgress();
          const live = await this.#liveStatus(run.run);
          if (!runEnded(progress, run.run) && !endedStatus(live)) {
            kept.push(run);
            continue;
          }
          const keyed = await filing.keyed(stuckKey(repo, run));
          if (keyed === null) continue;
          if (!ownStuckIssue(keyed, repo, run)) {
            log("sweep-stuck-close-skipped", {
              runId,
              repo,
              issue: keyed.issue,
              task: run.task,
              run: run.run,
            });
            continue;
          }
          await closeIssue(this.env, keyed.repo, keyed.issue);
          closed.push(keyed.issue);
        }
        if (recorded.length > 0) await filing.putRecord(STUCK_RECORD, kept);
        log("sweep-stuck-close", { runId, repo, closed });
        return closed;
      })
      .catch(async (error: unknown) => {
        await this.#failed(step, `${name}-failed`, "sweep-stuck-close-failed", {
          runId,
          repo,
          ...describeError(error),
        });
        return [] as number[];
      });
  }

  /**
   * The release: an advance to every board in the registry, since no CI or push event reaches the
   * factory for the default branch. A board whose queue is not idle is left to its own next
   * advance (`enqueueIfIdle()` never takes or displaces the pending slot), and one whose start
   * fails is logged and left to the same. Each advance carries the sweep's run id, so a retried
   * release starts no second advance of the same tick.
   */
  async #release(repo: string, runId: string, step: WorkflowStep): Promise<Boards> {
    const name = `sweep-release:${repo}`;
    return await step
      .do(name, async () => {
        const boards = await filingAgent(this.env, repo).boards();
        const woken: Boards = { started: [], busy: [], failed: [] };
        for (const board of boards) {
          const trigger: PlanTrigger = { issue: board.issue, kind: "advance", deliveryId: runId };
          try {
            const disposition = await (
              await planAgent(this.env, repo, board.issue)
            ).enqueueIfIdle(trigger);
            if (disposition === "busy") woken.busy.push(board.issue);
            else woken.started.push(board.issue);
          } catch (error) {
            woken.failed.push(board.issue);
            log(
              "sweep-release-failed",
              { runId, repo, issue: board.issue, ...describeError(error) },
              "warn",
            );
          }
        }
        log("sweep-release", { runId, repo, ...woken });
        return woken;
      })
      .catch(async (error: unknown) => {
        await this.#failed(step, `${name}-failed`, "sweep-release-failed", {
          runId,
          repo,
          ...describeError(error),
        });
        return noBoards();
      });
  }

  /**
   * Logs the day's kept-over-cap reports, the ones the day's budget turned away: the ledger keeps
   * them (`budget.ts`), and a run's log is what the website shows, so they are seen rather than
   * lost.
   */
  async #logKept(repo: string, runId: string, step: WorkflowStep): Promise<number> {
    const name = `sweep-kept:${repo}`;
    return await step
      .do(name, async () => {
        const kept = (await filingAgent(this.env, repo).ledger()).kept;
        if (kept.length > 0) log("sweep-kept", { runId, repo, reports: kept });
        return kept.length;
      })
      .catch(async (error: unknown) => {
        await this.#failed(step, `${name}-failed`, "sweep-kept-failed", {
          runId,
          repo,
          ...describeError(error),
        });
        return 0;
      });
  }

  /**
   * Logs a best-effort step's failure in a step of its own, so the log is kept once: code outside
   * `step.do` runs again on every replay, and would log it again (AGENTS.md, Workflows). A log
   * that cannot be kept fails nothing, so the sweep goes on either way.
   */
  async #failed(
    step: WorkflowStep,
    name: string,
    event: string,
    fields: Record<string, unknown>,
  ): Promise<void> {
    await step
      .do(name, async () => {
        log(event, fields, "warn");
      })
      .catch(() => {
        // Best effort: the failure is logged when it can be, and the sweep goes on.
      });
  }

  /**
   * Files `report` through the one filing helper (`fileReport()`), in a step of its own: the
   * object decides, the step reads the live state and writes, and a failure is logged and fails
   * nothing, as every filing step of the factory's runs does. Returns the issue it is on, or null
   * when the repository files nothing or the write failed.
   */
  async #file(
    repo: string,
    runId: string,
    step: WorkflowStep,
    name: string,
    report: Report,
  ): Promise<number | null> {
    return await step
      .do(name, GITHUB_RETRY, () => this.#write(repo, runId, name, report))
      .catch(async (error: unknown) => {
        await this.#failed(step, `${name}-failed`, "filing-failed", {
          runId,
          repo,
          step: name,
          kind: report.kind,
          ...describeError(error),
        });
        return null;
      });
  }

  /**
   * `fileReport()` with this run's env, caps and website: the App's client and the repository's
   * config are the step's own, and the object decides what to write.
   */
  async #write(
    repo: string,
    runId: string,
    stepName: string,
    report: Report,
  ): Promise<number | null> {
    const ref: RepoRef = parseRepo(repo);
    const { github, botLogin } = await connectApp(appCredentials(this.env), ref);
    const config: RepositoryConfig = await readRepositoryConfig(github, repo, runId);
    const filed = await fileReport({
      env: this.env,
      github,
      botLogin,
      report,
      config,
      caps: deploymentCaps(this.env),
      caller: { run: runId, step: stepName },
      website: websiteUrl(this.env.WEBSITE_URL),
    });
    log("sweep-filed", {
      runId,
      repo,
      kind: report.kind,
      action: filed.decision?.action ?? null,
      issue: filed.issue,
    });
    return filed.issue;
  }
}
