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
import { mayAskCaptain } from "./command.ts";
import { CAPTAIN_STEP_BUDGET, MAX_NOT_TAKEN } from "./limits.ts";
import { SYSTEM_PROMPT } from "./prompt.ts";
import { appendRecord, parseRecord, type CaptainRecordEntry } from "./record.ts";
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

/** The repositories the allowlist allows, as the run's read-config step stored them. */
const REPOSITORIES_KEY = "captainRepositories";
/** The record of earlier requests on this thread (`record.ts`). */
const RECORD_KEY = "captainRecord";
/** The requests the queue could not take, whose fixed note the next reply step posts. */
const NOT_TAKEN_KEY = "captainNotTaken";
/**
 * `run-queue.ts` keeps the one trigger waiting behind the active run under this key. The captain
 * reads it to know which request its queue turned away when a newer one replaced it.
 */
const QUEUE_PENDING_KEY = "pendingTrigger";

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

  /** The turn's read clients and the tokens they run on, while the turn runs. */
  #tokens: InstallationReadToken[] | undefined;
  #clients: TurnClient[] | undefined;
  /** The turn's read tools; they hold no credential and load the clients on their first read. */
  #reads: ReturnType<typeof createTurnReads> | undefined;

  override getSystemPrompt() {
    return SYSTEM_PROMPT;
  }

  protected repository(): string {
    return this.env.CAPTAIN_REPO;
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
        execute: (input: unknown) => read.run(input),
      });
    }
    return { ...tools, ...super.getTools() };
  }

  /** Each turn's step cap, and the tools it may call (`docs/…` §5). */
  override async beforeTurn(ctx?: TurnContext): Promise<TurnConfig> {
    const base = await super.beforeTurn(ctx);
    return {
      ...base,
      maxSteps: CAPTAIN_STEP_BUDGET,
      activeTools: [...READ_TOOL_NAMES, ...(this.container?.running === true ? SANDBOX_TOOLS : [])],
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
