/**
 * The captain's Durable Object: one per issue or pull request (`owner/repo#N`), holding the
 * thread's record of earlier requests, its queued runs and, for one turn at a time, the read-only
 * token the turn's GitHub reads run on (`docs/design/captain-agent.md` §1, §5).
 *
 * The token is the third credential the factory keeps outside a Workflow step, beside the clone
 * token and the queue's access check: it is made by the Durable Object when the turn first reads,
 * never returned by a step, never handed to the sandbox, and revoked when the turn ends.
 */
import type { TurnConfig, TurnContext } from "@cloudflare/think";
import type { ToolSet } from "ai";
import { tool } from "ai";
import type { z } from "zod";
import { repositoryOf } from "../agents.ts";
import {
  Octokit,
  appCredentials,
  createInstallationReadTokens,
  createScopedToken,
  parseRepo,
  type InstallationReadToken,
  type ReadPermissions,
} from "../github.ts";
import { describeError, log } from "../log.ts";
import type { Authority } from "../run-queue-decision.ts";
import { type Disposition, QueuedSandboxAgent } from "../run-queue.ts";
import type { CommandResult } from "../sandbox-agent.ts";
import { withGuides } from "../guides.ts";
import { LOAD_SKILL_TOOL } from "../skills.ts";
import { WORKSPACE, truncateTail } from "../tools.ts";
import { mayAskCaptain } from "./command.ts";
import { CAPTAIN_STEP_BUDGET, MAX_NOT_TAKEN } from "./limits.ts";
import { SYSTEM_PROMPT } from "./prompt.ts";
import {
  appendRecord,
  appendWrite as appendToWrites,
  parseProofRecord,
  parseRecord,
  parseWrites,
  type CaptainProofRecord,
  type CaptainRecordEntry,
  type CaptainWrite,
} from "./record.ts";
import type { CaptainReadTool } from "./tools.ts";
import { createTurnReads, READ_TOOL_NAMES, type TurnClient } from "./turn.ts";
import { captainRunId, type Trigger } from "./webhook.ts";

/**
 * The reads a turn's token asks for: everything the captain's tools read, and nothing more. Each
 * token asks only for those its installation holds, and a tool whose permission is missing says so.
 */
const READ_PERMISSIONS: ReadPermissions = {
  issues: "read",
  pull_requests: "read",
  contents: "read",
  checks: "read",
  actions: "read",
};

/** The sandbox tools: in the turn's tool set, but active only once a sandbox exists (`docs/…` §5). */
const SANDBOX_TOOLS = ["run_command", "write_file", "fetch_url"] as const;

/**
 * The git a deepen's fetch runs as, and its environment: the same settings `prepare()`'s fetch
 * gets in `sandbox-agent.ts` (`TOKEN_GIT`, `TOKEN_GIT_ENV`), written again here because only the
 * captain deepens a clone from a step of its own. The system git by absolute path, hooks off, a
 * system-only PATH and no global or system config, so nothing a setup left in `$HOME` or `/etc`
 * runs with the clone token, and the repository's `env` never applies.
 */
const DEEPEN_GIT = ["/usr/bin/git", "-c", "core.hooksPath=/dev/null"];
const DEEPEN_GIT_ENV: Record<string, string> = {
  PATH: "/usr/bin:/bin",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
};
/** Time limit of one git command a deepen runs, in seconds. */
const DEEPEN_GIT_TIMEOUT_S = 900;

/** The repositories the allowlist allows, as the run's read-config step stored them. */
const REPOSITORIES_KEY = "captainRepositories";
/** The record of earlier requests on this thread (`record.ts`). */
const RECORD_KEY = "captainRecord";
/** One captain run's proof record, by the run's id: what its approving write stands on. */
const PROOF_KEY_PREFIX = "captainProof:";
/** One captain run's writes, by the run's id: what each write step recorded. */
const WRITES_KEY_PREFIX = "captainWrites:";
/** The requests the queue could not take, whose fixed note the next reply step posts. */
const NOT_TAKEN_KEY = "captainNotTaken";

/** The storage key of run `id`'s proof record. */
function proofKey(id: string): string {
  return `${PROOF_KEY_PREFIX}${id}`;
}

/** The storage key of the writes run `id` recorded. */
function writesKey(id: string): string {
  return `${WRITES_KEY_PREFIX}${id}`;
}
/**
 * `run-queue.ts` keeps the one trigger waiting behind the active run under this key. The captain
 * reads it to know which request its queue turned away when a newer one replaced it.
 */
const QUEUE_PENDING_KEY = "pendingTrigger";

/**
 * The longest a captain run may take before a mention it answers is overdue: its first turn
 * (`CAPTAIN_STEP_MS`, 30 minutes) and the continuations a request may get.
 */
const CAPTAIN_RUN_MS = 3 * 30 * 60_000;

/** The longest a mention waits in the thread's queue behind the request it answers. */
const CAPTAIN_QUEUE_WAIT_MS = 60 * 60_000;

/** What a deepen left the clone holding, as its step hands it back to the run. */
export interface Deepened {
  /** The commits the clone now reaches back from its head, as `git rev-list --count HEAD` counts. */
  commits: number;
  /** The commit the history reaches back from: the workspace's `HEAD`. */
  headSha: string;
}

/** The strings `value` holds, for a value read back from storage. */
function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((one): one is string => typeof one === "string") : [];
}

/**
 * The captain agent. Its runs queue as every queued agent's do, with the captain's own live check:
 * `maintain` or `admin`, or a member of the repository's organization (`mayAskCaptain()`), never
 * the push access the other commands take.
 */
export class CaptainAgent extends QueuedSandboxAgent<Trigger> {
  protected readonly snapshotName = "captain";
  protected readonly workflow = "CAPTAIN_WORKFLOW";
  protected readonly agentName = "captain";
  /** A maintainer's mention is recorded, so the sweep files one whose run never answered it. */
  protected readonly commandLimitMs = CAPTAIN_RUN_MS + CAPTAIN_QUEUE_WAIT_MS;

  /** The turn's read clients and the tokens they run on, while the turn runs. */
  #tokens: InstallationReadToken[] | undefined;
  #clients: TurnClient[] | undefined;
  /** The turn's read tools; they hold no credential and load the clients on their first read. */
  #reads: ReturnType<typeof createTurnReads> | undefined;

  override getSystemPrompt() {
    return SYSTEM_PROMPT;
  }

  /**
   * The repository this thread's runs answer on: its instance's own, since the agent is named
   * `${repository}#${issue}` (`captainAgent()`). Public, so the run it started reads it from
   * the agent, which is the only place a deployment of several repositories keeps it.
   */
  override repository(): string {
    return repositoryOf(this.name);
  }

  protected runId(trigger: Trigger): string {
    return captainRunId(trigger);
  }

  protected authority(trigger: Trigger): Authority {
    return { kind: "maintainer", login: trigger.sender };
  }

  protected describeTrigger(trigger: Trigger): Record<string, unknown> {
    return { issue: trigger.issue, kind: trigger.kind, comment: trigger.comment };
  }

  /**
   * The command this queue records: the maintainer's `@oxc-captain` mention, which is the only
   * trigger the captain takes.
   */
  protected override commandOf(trigger: Trigger): { issue: number; comment: number | null } {
    return { issue: trigger.issue, comment: trigger.comment };
  }

  /**
   * The queue's live check, as `run-queue.ts` makes it for the other commands, with the captain's
   * own rule (`mayAskCaptain()`), read live, on a token the queue makes and revokes here. The token
   * asks for the organization's Members permission, which it gets only if the App holds it, so a
   * private member counts once it does.
   */
  protected override async canPush(login: string, id: string): Promise<boolean> {
    try {
      const ref = parseRepo(this.repository());
      const token = await createScopedToken(appCredentials(this.env), ref, {
        metadata: "read",
        members: "read",
      });
      try {
        return await mayAskCaptain(new Octokit({ auth: token.token }), ref, login);
      } finally {
        await token.revoke().catch((error: unknown) => {
          log(
            `${this.agentName}-token-revoke-failed`,
            { queued: id, ...describeError(error) },
            "warn",
          );
        });
      }
    } catch (error) {
      log(
        `${this.agentName}-access-check-failed`,
        { queued: id, login, ...describeError(error) },
        "error",
      );
      throw error;
    }
  }

  /**
   * A request the queue replaced while it waited is recorded, so the next reply step posts its one
   * fixed note (`renderNotTaken()`). Only a request that was waiting is noted: it is one the
   * queue had taken, and a request it turned away may be someone the captain does not answer, who gets no
   * reply at all. Nothing is posted here: the webhook only enqueues.
   */
  override async enqueue(trigger: Trigger): Promise<{ disposition: Disposition; id: string }> {
    const waiting = await this.#pendingRunId();
    const result = await super.enqueue(trigger);
    if (waiting === null || waiting === result.id) return result;
    // The trigger that waited is gone: either it started (the queue's `start-pending`) or a newer
    // request replaced it. Only the second leaves it unanswered.
    if ((await this.#pendingRunId()) === waiting) return result;
    if (!(await this.#started(waiting))) await this.noteNotTaken(waiting);
    return result;
  }

  // ---------------------------------------------------------------------------
  // The turn: the read tools, their token, and the sandbox's tools once it exists.

  /**
   * The turn's tool list: the read tools, and the sandbox's own. `beforeTurn()` names the tools the
   * model may call, so the sandbox's are here but inactive until a sandbox exists: a turn that
   * needs code asks for a sandbox instead of answering (`docs/…` §5).
   */
  override getTools() {
    const reads = this.#readTools();
    const tools: ToolSet = {};
    for (const name of READ_TOOL_NAMES) {
      const read: CaptainReadTool<z.ZodType> = reads[name];
      tools[name] = tool({
        description: read.description,
        inputSchema: read.parameters,
        execute: async (input: unknown) => {
          const answer = await read.run(input);
          if (name !== "read_file") return answer;
          const path = this.#ownPath(input);
          return path === null ? answer : withGuides(answer, await this.guidesFor([path]));
        },
      });
    }
    return { ...tools, ...super.getTools() };
  }

  /**
   * The path a `read_file` call names in this repository, for the guides that cover it: null for
   * another repository's file, whose guides this run does not hold.
   */
  #ownPath(input: unknown): string | null {
    const { path, repo } = input as { path: string; repo?: string };
    const own = this.repository().toLowerCase();
    if (repo !== undefined && repo.trim().toLowerCase() !== own) return null;
    return path.trim().replace(/^\/+/, "");
  }

  /** Each turn's step cap, and the tools it may call (`docs/…` §5). */
  override async beforeTurn(ctx?: TurnContext): Promise<TurnConfig> {
    const base = await super.beforeTurn(ctx);
    return {
      ...base,
      maxSteps: CAPTAIN_STEP_BUDGET,
      // `load_skill` is active on every turn, before a sandbox exists: the index the answer
      // prompt lists is what a turn loads from, and the load answers from the agent's own store.
      activeTools: [
        ...READ_TOOL_NAMES,
        LOAD_SKILL_TOOL.name,
        ...(this.sandbox.running ? SANDBOX_TOOLS : []),
      ],
    };
  }

  // ---------------------------------------------------------------------------
  // The clone's history, deepened in a step of the run's own (`docs/…` §5, decision D).

  /**
   * Fetches more of the clone's history into the sandbox `prepare()` started, so `git log`,
   * `git blame` and `git bisect` reach back further. `cloneToken` is the deepen step's own
   * read-only token: it reaches only the fetch, through git's environment config, and never argv,
   * a file or a tool. `commits` is what the step already bounded.
   *
   * Reads only the sandbox `prepare()` started: it never starts one, so a sandbox that is gone
   * fails here, and the run does not go on with an empty workspace.
   */
  async deepenHistory(
    cloneToken: string,
    commits: number,
    options: { pullRequest?: number } = {},
  ): Promise<Deepened> {
    if (!Number.isInteger(commits) || commits < 1) throw new Error(`Invalid depth ${commits}`);
    const container = this.container;
    if (container === undefined || !container.running) {
      throw new Error(
        "The sandbox stopped since prepare(); its workspace is gone. Rerun the workflow.",
      );
    }
    const shallow = await this.#deepenGit(container, ["rev-parse", "--is-shallow-repository"]);
    // A clone `prepare()` made with full history has nothing to deepen.
    if (shallow.stdout.trim() === "false") return await this.#deepened(container);
    // GitHub keeps every pull request's head under refs/pull/, forks included: the same ref
    // `prepare()` fetched, deepened here.
    const refspec =
      options.pullRequest === undefined
        ? []
        : [
            `+refs/pull/${options.pullRequest}/head:refs/remotes/origin/pull/${options.pullRequest}`,
          ];
    const auth: Record<string, string> = {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${btoa(`x-access-token:${cloneToken}`)}`,
    };
    const fetched = await this.#deepenGit(
      container,
      ["fetch", `--deepen=${commits}`, "--no-tags", "origin", ...refspec],
      { ...DEEPEN_GIT_ENV, ...auth },
    );
    if (fetched.exitCode !== 0) {
      const output = truncateTail(`${fetched.stdout}${fetched.stderr}`, 4000);
      throw new Error(
        `git fetch --deepen=${commits} failed with exit code ${fetched.exitCode}\n${output}`,
      );
    }
    return await this.#deepened(container);
  }

  /** What the clone now holds: the commits its head reaches back, and the head itself. */
  async #deepened(container: Container): Promise<Deepened> {
    const count = await this.#deepenGit(container, ["rev-list", "--count", "HEAD"]);
    if (count.exitCode !== 0) {
      throw new Error(`git rev-list failed with exit code ${count.exitCode}`);
    }
    const commits = Number.parseInt(count.stdout.trim(), 10);
    if (!Number.isInteger(commits)) {
      throw new Error(`git rev-list printed no count: ${JSON.stringify(count.stdout)}`);
    }
    const head = await this.#deepenGit(container, ["rev-parse", "--verify", "HEAD^{commit}"]);
    if (head.exitCode !== 0) {
      throw new Error(`git rev-parse failed with exit code ${head.exitCode}`);
    }
    return { commits, headSha: head.stdout.trim() };
  }

  /**
   * Runs one git command for a deepen, in `/workspace`, bounded by the factory's `timeout`
   * wrapper. The fetch that carries the clone token runs `DEEPEN_GIT` with its locked `env`;
   * the commands that only read the clone need neither, and run as `prepare()`'s do.
   */
  async #deepenGit(
    container: Container,
    args: string[],
    env?: Record<string, string>,
  ): Promise<CommandResult> {
    const git = env === undefined ? ["git"] : DEEPEN_GIT;
    const process = await container.exec(
      ["timeout", "--kill-after=5", String(DEEPEN_GIT_TIMEOUT_S), ...git, ...args],
      { cwd: WORKSPACE, ...(env === undefined ? {} : { env }) },
    );
    const output = await process.output();
    const decoder = new TextDecoder();
    return {
      exitCode: output.exitCode,
      stdout: decoder.decode(output.stdout),
      stderr: decoder.decode(output.stderr),
    };
  }

  /**
   * Ends the turn: revokes every read token it made and forgets its clients. The run calls it in a
   * step right after each turn, and again in its cleanup step, so a token outlives neither; it is
   * idempotent, and the tokens are taken off this object before the first await, so two calls never
   * revoke one twice.
   */
  async endTurn(): Promise<void> {
    const tokens = this.#tokens ?? [];
    this.#tokens = undefined;
    this.#clients = undefined;
    for (const token of tokens) {
      await token.revoke().catch((error: unknown) => {
        log("captain-read-token-revoke-failed", { ...describeError(error) }, "warn");
      });
    }
  }

  /** The turn's read tools, built once: they hold no credential, only the loader that makes one. */
  #readTools(): ReturnType<typeof createTurnReads> {
    return (this.#reads ??= createTurnReads(() => this.#turnClients()));
  }

  /**
   * The turn's read clients, one per installation its repositories reach, each on a read-only
   * token made here and dropped by `endTurn()`. Never returned to a caller outside this object.
   */
  async #turnClients(): Promise<TurnClient[]> {
    if (this.#clients !== undefined) return this.#clients;
    const stored = strings(await this.ctx.storage.get(REPOSITORIES_KEY));
    const repositories = [this.repository(), ...stored];
    const tokens = await createInstallationReadTokens(
      appCredentials(this.env),
      repositories.map((repository) => parseRepo(repository)),
      READ_PERMISSIONS,
    ).catch((error: unknown) => {
      // The error names what was asked for and what the installation lists, never a token.
      log("captain-read-tokens-failed", { repositories, ...describeError(error) }, "warn");
      throw error;
    });
    const clients = tokens.map((token) => ({
      github: new Octokit({ auth: token.token }),
      repositories: token.repositories,
      permissions: token.permissions,
    }));
    this.#tokens = tokens;
    this.#clients = clients;
    log("captain-read-tokens", {
      repositories: clients.flatMap((client) => client.repositories),
      tokens: tokens.length,
      // What the App does not grant, so a read that answers "not granted" is explained in the log.
      notGranted: [
        ...new Set(
          tokens.flatMap((token) =>
            Object.keys(READ_PERMISSIONS).filter((name) => !(name in token.permissions)),
          ),
        ),
      ],
    });
    return clients;
  }

  // ---------------------------------------------------------------------------
  // What the run keeps for the thread: the allowlist it may read, its record, and its notes.

  /** Stores the repositories the allowlist allows, which the turn's token then covers. */
  async setRepositories(repositories: readonly string[]): Promise<void> {
    await this.ctx.storage.put(REPOSITORIES_KEY, [...repositories]);
  }

  /** The record of earlier requests on this thread, oldest first. */
  async record(): Promise<CaptainRecordEntry[]> {
    return parseRecord(await this.ctx.storage.get(RECORD_KEY));
  }

  /** Adds `entry` to the record, keeping the newest `MAX_RECORD_ENTRIES`; returns its size. */
  async appendRecordEntry(entry: CaptainRecordEntry): Promise<number> {
    const entries = appendRecord(await this.record(), entry);
    await this.ctx.storage.put(RECORD_KEY, entries);
    return entries.length;
  }

  /** Forgets the thread's record: a thread the factory is asked to start over. */
  async resetRecord(): Promise<void> {
    await this.ctx.storage.delete(RECORD_KEY);
  }

  /**
   * What run `id`'s approving write stands on (`CaptainProofRecord`): the issue, the label and
   * the label's event id. Null when the run recorded none, which refuses a proof that names it.
   * The plan run the captain hands the write to reads it here, through this call, never from a
   * trigger, and the run records it in the step that adds the label.
   */
  async proofRecord(id: string): Promise<CaptainProofRecord | null> {
    return parseProofRecord(await this.ctx.storage.get(proofKey(id)));
  }

  /** Records what run `id`'s approving write stands on, once its label is on the issue. */
  async recordProof(id: string, record: CaptainProofRecord): Promise<void> {
    await this.ctx.storage.put(proofKey(id), record);
    log("captain-proof-recorded", {
      runId: id,
      issue: record.issue,
      label: record.label,
      eventId: record.eventId,
    });
  }

  /**
   * The writes run `id` has recorded, oldest first: what each write step did, in its own fixed
   * line. The reply, the thread's record entry and a failed run's note list them.
   */
  async writes(id: string): Promise<CaptainWrite[]> {
    return parseWrites(await this.ctx.storage.get(writesKey(id)));
  }

  /** Appends what one write step of run `id` did; returns how many writes it has recorded. */
  async appendWrite(id: string, write: CaptainWrite): Promise<number> {
    const writes = appendToWrites(await this.writes(id), write);
    await this.ctx.storage.put(writesKey(id), writes);
    return writes.length;
  }

  /** The run ids whose requests the queue could not take, and whose note is still to post. */
  async notTaken(): Promise<string[]> {
    return strings(await this.ctx.storage.get(NOT_TAKEN_KEY));
  }

  /** Records that the request whose run is `id` was not taken: its fixed note is still to post. */
  async noteNotTaken(id: string): Promise<void> {
    const notes = [...(await this.notTaken()), id].slice(-MAX_NOT_TAKEN);
    await this.ctx.storage.put(NOT_TAKEN_KEY, notes);
    log("captain-not-taken", { runId: id });
  }

  /** Forgets the notes whose fixed comments the reply step posted. */
  async clearNotTaken(): Promise<void> {
    await this.ctx.storage.delete(NOT_TAKEN_KEY);
  }

  /** The run id of the trigger waiting behind the active run, or null when nothing waits. */
  async #pendingRunId(): Promise<string | null> {
    const pending = await this.ctx.storage.get<Trigger>(QUEUE_PENDING_KEY);
    return pending === undefined ? null : this.runId(pending);
  }

  /** Whether run `id` exists and may still report, as the queue's own checks read one. */
  async #started(id: string): Promise<boolean> {
    try {
      const { status } = await this.getWorkflowStatus(this.workflow, id);
      return !["complete", "errored", "terminated"].includes(status);
    } catch {
      return false;
    }
  }
}
