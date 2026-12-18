/**
 * The repository's runner coordinator: one plain Durable Object per repository, keyed by the
 * repository's numeric id, so the record it writes at dispatch and the one the sandbox route
 * fetches through the verified `repository_id` are the same object. It holds no sandbox and speaks
 * no agent protocol; it holds the repository's runner slots, the runs dispatched and not yet
 * released, the tokens connections spent, the App bot's numeric id, and the connection budget.
 *
 * It is where the relay's socket ends: the route t06 builds forwards a verified upgrade here, and
 * this task records the connection and closes it. t07 fills the real protocol.
 *
 * GitHub is read here for three things, through the App's installation client: the bot's account
 * (its numeric id, which the token's claim is checked against), a run's state (a run GitHub
 * reports completed frees its slot), and cancelling a run the factory recorded as its own. The
 * object is keyed by the repository's numeric id, which names no owner, and one deployment serves
 * several repositories, so every GitHub call is made on the full name `owner/repo` that the
 * pending record, or the caller with the verified token's claims, names: never on a fixed one.
 */
import { DurableObject } from "cloudflare:workers";
import { appCredentials, connectApp, type Octokit, parseRepo } from "../github.ts";
import { describeError, log } from "../log.ts";
import {
  claimDecision,
  dueSlots,
  emptyState,
  LEASE_MS,
  liveTokens,
  nextCheck,
  pendingDecision,
  recordDecision,
  reserveDecision,
  runStateOf,
  slotEnd,
  type CoordinatorState,
  type PendingRun,
  type PendingRunInput,
  type RunState,
} from "./coordinator-state.ts";

/** Where the relay dials back, and where the route forwards its verified upgrade. */
export const RELAY_PATH = "/sandbox";

/** The header the route names the run id of the token it verified with. */
export const RELAY_RUN_HEADER = "x-factory-run-id";

/** The header the route names the verified token's `jti` with. */
export const RELAY_JTI_HEADER = "x-factory-jti";

/** The one storage key: the whole state, written under `blockConcurrencyWhile`. */
const STATE_KEY = "coordinator";

/** What taking a slot answers. */
export type ReserveAnswer =
  | { ok: true; slot: string; reserved_until: number }
  | { ok: false; reason: string };

/** What recording a dispatched run, or claiming one, answers. */
export type Answer = { ok: true } | { ok: false; reason: string };

/** What claiming a run answers: the pending record the connection now holds. */
export type ClaimAnswer = { ok: true; run: PendingRun } | { ok: false; reason: string };

/** What reading a pending record answers. */
export type PendingAnswer = { ok: true; run: PendingRun } | { ok: false; reason: string };

export class RunnerCoordinator extends DurableObject<Env> {
  /** The repository this object serves: its numeric id, the name it is keyed by. */
  #repositoryId(): string {
    return this.ctx.id.name ?? "";
  }

  /**
   * Takes one of the repository's runner slots, under the `max_jobs` cap for all agents together,
   * before anything is dispatched. The dispatcher records the run with `record()`, or releases the
   * slot with `release()` at once when the dispatch fails. A slot reserved here and never recorded
   * lapses on its own, so a crashed dispatch cannot hold one.
   */
  async reserve(maxJobs: number): Promise<ReserveAnswer> {
    return await this.ctx.blockConcurrencyWhile(async () => {
      const now = Date.now();
      const state = await this.#state();
      const decision = reserveDecision(state, maxJobs, crypto.randomUUID(), now);
      if (decision.action === "refuse") {
        log("runner-coordinator-refused", {
          repositoryId: this.#repositoryId(),
          slots: state.slots.length,
          reason: decision.reason,
        });
        return { ok: false, reason: decision.reason };
      }
      state.slots.push(decision.slot);
      await this.#put(state);
      await this.#arm(state, now);
      log("runner-coordinator-reserved", {
        repositoryId: this.#repositoryId(),
        slot: decision.slot.id,
        slots: state.slots.length,
      });
      return {
        ok: true,
        slot: decision.slot.id,
        reserved_until: decision.slot.reserved_until,
      };
    });
  }

  /**
   * Records the run a dispatch started against its reserved slot: the pending record t04's claim
   * check and t06's route read, and the slot the run holds until it ends.
   */
  async record(slotId: string, run: PendingRunInput): Promise<Answer> {
    return await this.ctx.blockConcurrencyWhile(async () => {
      const now = Date.now();
      const state = await this.#state();
      const decision = recordDecision(state, this.#repositoryId(), slotId, run, now);
      if (decision.action === "refuse") {
        log("runner-coordinator-refused", {
          repositoryId: this.#repositoryId(),
          slot: slotId,
          runId: run.run_id,
          reason: decision.reason,
        });
        return { ok: false, reason: decision.reason };
      }
      decision.slot.run_id = run.run_id;
      decision.slot.reserved_until = 0;
      decision.slot.lease_until = decision.lease_until;
      state.pending.push({ ...run, claimed_at: null });
      await this.#put(state);
      await this.#arm(state, now);
      log("runner-coordinator-recorded", {
        repositoryId: this.#repositoryId(),
        slot: slotId,
        runId: run.run_id,
        attempt: run.attempt,
        expiresAt: run.expires_at,
      });
      return { ok: true };
    });
  }

  /** Frees a slot whose dispatch failed: taken before the dispatch, released at once after it. */
  async release(slotId: string): Promise<boolean> {
    return await this.ctx.blockConcurrencyWhile(async () => {
      const state = await this.#state();
      const before = state.slots.length;
      state.slots = state.slots.filter((slot) => slot.id !== slotId);
      if (state.slots.length === before) return false;
      await this.#put(state);
      await this.#arm(state, Date.now());
      log("runner-coordinator-released", {
        repositoryId: this.#repositoryId(),
        slot: slotId,
        slots: state.slots.length,
      });
      return true;
    });
  }

  /**
   * The pending record for a run id, which the route reads between t04's two passes. The route
   * reads it from the coordinator the verified `repository_id` names; a record another repository
   * dispatched is refused, so a token can never reach a run that is not its repository's.
   */
  async pending(runId: string): Promise<PendingAnswer> {
    const decision = pendingDecision(await this.#state(), runId, this.#repositoryId());
    if (decision.action === "refuse") {
      log("runner-coordinator-refused", {
        repositoryId: this.#repositoryId(),
        runId,
        reason: decision.reason,
      });
      return { ok: false, reason: decision.reason };
    }
    return { ok: true, run: decision.run };
  }

  /**
   * The App bot's numeric `actor_id`, which the token's `actor_id` claim is checked against. It is
   * fetched once, through the installation client, from the login `connectApp()` reports, and
   * cached in storage, so neither the claim check nor the route ever reads it from the token.
   *
   * `repository` is the full name `owner/repo` the caller verified the token for: the installation
   * client is asked about it. The bot's id is the App's own and is the same for every repository
   * the App is installed on, so it is cached once for the object.
   */
  async botActorId(repository: string): Promise<string> {
    return await this.ctx.blockConcurrencyWhile(async () => {
      const state = await this.#state();
      if (state.actor_id !== null) return state.actor_id;
      const { github, botLogin } = await this.#app(repository);
      const { data } = await github.rest.users.getByUsername({ username: botLogin });
      const actorId = String(data.id);
      state.actor_id = actorId;
      await this.#put(state);
      log("runner-coordinator-actor", {
        repositoryId: this.#repositoryId(),
        repository,
        botLogin,
        actorId,
      });
      return actorId;
    });
  }

  /**
   * The one atomic call a verified token makes: it records the token's `jti` once and claims the
   * run id once, so the first valid connection wins. A run id that is not pending, a run already
   * claimed, a `jti` already spent, or a spent connection budget claims nothing.
   */
  async claim(runId: string, jti: string): Promise<ClaimAnswer> {
    return await this.ctx.blockConcurrencyWhile(async () => {
      const now = Date.now();
      const state = await this.#state();
      const decision = claimDecision(state, runId, jti, this.#repositoryId(), now);
      if (decision.action === "refuse") {
        log("runner-coordinator-refused", {
          repositoryId: this.#repositoryId(),
          runId,
          reason: decision.reason,
        });
        return { ok: false, reason: decision.reason };
      }
      const run = state.pending.find((pending) => pending.run_id === runId);
      if (run) run.claimed_at = now;
      state.used = [...liveTokens(state.used, now), decision.token];
      state.connections.push(runId);
      const slot = state.slots.find((held) => held.run_id === runId);
      if (slot) {
        slot.connected = true;
        slot.lease_until = decision.lease_until;
      }
      await this.#put(state);
      await this.#arm(state, now);
      log("runner-coordinator-claimed", {
        repositoryId: this.#repositoryId(),
        runId,
        connections: state.connections.length,
      });
      return { ok: true, run: decision.run };
    });
  }

  /**
   * Renews the lease of a connected run's slot. The relay's protocol calls it while its socket
   * stays open, so a run that keeps talking keeps its slot without the alarm asking GitHub.
   */
  async renew(runId: string): Promise<boolean> {
    return await this.ctx.blockConcurrencyWhile(async () => {
      const now = Date.now();
      const state = await this.#state();
      const slot = state.slots.find((held) => held.run_id === runId);
      if (!slot) return false;
      slot.connected = true;
      slot.lease_until = now + LEASE_MS;
      await this.#put(state);
      await this.#arm(state, now);
      return true;
    });
  }

  /**
   * Settles the slots that are due: a reservation that lapsed is freed, and for a slot whose lease
   * ran out GitHub is asked about the run. Only a run GitHub reports completed frees its slot; one
   * cancelled while still queued keeps it, and one past the hard cap is freed whatever GitHub says.
   * The alarm calls this, and arms the next look.
   */
  async settle(now = Date.now()): Promise<{ released: string[]; kept: string[] }> {
    return await this.ctx.blockConcurrencyWhile(async () => {
      const state = await this.#state();
      const released: string[] = [];
      const kept: string[] = [];
      // One installation client per repository named, since one deployment serves several.
      const clients = new Map<string, Octokit | null>();
      const clientFor = async (repository: string): Promise<Octokit | null> => {
        if (!clients.has(repository)) {
          try {
            clients.set(repository, await this.#github(repository));
          } catch (error) {
            // A GitHub outage keeps the slot: the next look asks again.
            log(
              "runner-coordinator-client-failed",
              { repository, ...describeError(error) },
              "warn",
            );
            clients.set(repository, null);
          }
        }
        return clients.get(repository) ?? null;
      };
      for (const slot of dueSlots(state, now)) {
        if (slot.run_id === null) {
          // A dispatch that took the slot and never recorded a run: it crashed.
          state.slots = state.slots.filter((held) => held.id !== slot.id);
          released.push(slot.id);
          log("runner-coordinator-reservation-lapsed", {
            repositoryId: this.#repositoryId(),
            slot: slot.id,
          });
          continue;
        }
        const runId = slot.run_id;
        // The run's own repository, as the dispatcher recorded it: never a fixed one.
        const pending = state.pending.find((record) => record.run_id === runId);
        let run: RunState = "unknown";
        if (pending !== undefined) {
          const github = await clientFor(pending.repository);
          if (github !== null) run = await this.#runState(github, pending.repository, runId);
        }
        const end = slotEnd(slot, run, now);
        if (end.action === "release") {
          this.#releaseRun(state, runId);
          released.push(runId);
          log("runner-coordinator-slot-freed", {
            repositoryId: this.#repositoryId(),
            repository: pending?.repository,
            runId,
            run,
            reason: end.reason,
          });
          continue;
        }
        slot.lease_until = end.lease_until;
        kept.push(runId);
        log("runner-coordinator-slot-kept", {
          repositoryId: this.#repositoryId(),
          repository: pending?.repository,
          runId,
          run,
          leaseUntil: end.lease_until,
        });
      }
      await this.#put(state);
      await this.#arm(state, now);
      return { released, kept };
    });
  }

  /**
   * Cancels the runs the factory recorded as its own, and nothing else: a run id the coordinator
   * never dispatched is not cancelled, so a caller cannot use this to stop someone else's run. A
   * cancelled job keeps its slot, since it may still be queued on the runner.
   */
  async cancel(runIds: readonly string[]): Promise<string[]> {
    const state = await this.#state();
    const own = [...new Set(runIds)].flatMap((runId) => {
      const pending = state.pending.find((record) => record.run_id === runId);
      // Each run is cancelled on the repository the factory recorded it for, and no other.
      return pending === undefined ? [] : [{ runId, repository: pending.repository }];
    });
    if (own.length === 0) return [];
    const clients = new Map<string, Octokit>();
    const cancelled: string[] = [];
    for (const { runId, repository } of own) {
      const id = Number(runId);
      if (!Number.isSafeInteger(id) || id <= 0) continue;
      try {
        let github = clients.get(repository);
        if (github === undefined) {
          github = await this.#github(repository);
          clients.set(repository, github);
        }
        await github.rest.actions.cancelWorkflowRun({ ...parseRepo(repository), run_id: id });
        cancelled.push(runId);
      } catch (error) {
        log(
          "runner-coordinator-cancel-failed",
          { repository, runId, ...describeError(error) },
          "warn",
        );
      }
    }
    log("runner-coordinator-cancelled", {
      repositoryId: this.#repositoryId(),
      cancelled,
      asked: [...runIds],
    });
    return cancelled;
  }

  /** The alarm settles the slots whose lease ran out, as `RebaseQueueAgent`'s settles its run. */
  override async alarm(): Promise<void> {
    await this.settle();
  }

  /**
   * Where the relay's socket ends. The route forwards the upgrade only after the token verified,
   * naming the run id and the token's `jti` in headers; the atomic claim decides whether this
   * connection is the run's. This task records the connection and closes it; t07 fills the real
   * protocol.
   */
  override async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname !== RELAY_PATH) return new Response("Not found", { status: 404 });
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected a WebSocket upgrade", { status: 426 });
    }
    const runId = request.headers.get(RELAY_RUN_HEADER) ?? "";
    const jti = request.headers.get(RELAY_JTI_HEADER) ?? "";
    if (runId === "" || jti === "") {
      return new Response("Missing the run id or the token id", { status: 400 });
    }
    const claimed = await this.claim(runId, jti);
    if (!claimed.ok) return new Response(claimed.reason, { status: 403 });
    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    server.close(1000, "the relay protocol is not built yet");
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Frees a run's slot: its slot, its pending record and its connection, all at once. */
  #releaseRun(state: CoordinatorState, runId: string): void {
    state.slots = state.slots.filter((slot) => slot.run_id !== runId);
    state.pending = state.pending.filter((pending) => pending.run_id !== runId);
    state.connections = state.connections.filter((connected) => connected !== runId);
  }

  /**
   * What GitHub says about a run of `repository`, as the slot's check reads it; a failure keeps
   * the slot.
   */
  async #runState(github: Octokit, repository: string, runId: string): Promise<RunState> {
    const id = Number(runId);
    if (!Number.isSafeInteger(id) || id <= 0) return "unknown";
    try {
      const { data } = await github.rest.actions.getWorkflowRun({
        ...parseRepo(repository),
        run_id: id,
      });
      return runStateOf(data.status ?? "", data.conclusion ?? null);
    } catch (error) {
      log(
        "runner-coordinator-status-failed",
        { repository, runId, ...describeError(error) },
        "warn",
      );
      return "unknown";
    }
  }

  /** The App's installation client on `repository`, and the login it writes as. */
  async #app(repository: string): Promise<{ github: Octokit; botLogin: string }> {
    return await connectApp(appCredentials(this.env), parseRepo(repository));
  }

  async #github(repository: string): Promise<Octokit> {
    return (await this.#app(repository)).github;
  }

  async #state(): Promise<CoordinatorState> {
    return (await this.ctx.storage.get<CoordinatorState>(STATE_KEY)) ?? emptyState();
  }

  async #put(state: CoordinatorState): Promise<void> {
    await this.ctx.storage.put(STATE_KEY, state);
  }

  /** Arms the alarm for the next slot that needs looking at, or clears it when none does. */
  async #arm(state: CoordinatorState, now: number): Promise<void> {
    const at = nextCheck(state, now);
    try {
      if (at === null) await this.ctx.storage.deleteAlarm();
      else await this.ctx.storage.setAlarm(at);
    } catch (error) {
      // Logged, not thrown: the next call or the next alarm arms it again.
      log("runner-coordinator-alarm-failed", { ...describeError(error) }, "error");
    }
  }
}
