/**
 * The repository's runner coordinator: one plain Durable Object per repository, keyed by the
 * repository's numeric id, so the record it writes at dispatch and the one the sandbox route
 * fetches through the verified `repository_id` are the same object. It holds no sandbox and speaks
 * no agent protocol; it holds the repository's runner slots, the runs dispatched and not yet
 * released, the tokens connections spent, the App bot's numeric id, and the connection budget.
 *
 * It is where the relay's socket ends: the route t06 builds forwards a verified upgrade here, and
 * this object speaks the relay's protocol on it (`RunnerRelay` in `runner/sandbox.ts`). The agent
 * never holds the socket: it asks this object, over RPC, to run a command, to stop the run, or to
 * note an idle deadline, and this object tells the agent when the relay connected or stopped. The
 * socket is tagged (`serializeAttachment`) and is never accepted through the Agents SDK, so no
 * SDK connection list or broadcast ever sees it.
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
  NO_SOCKET_REASON,
  RunnerRelay,
  STOP_TIMEOUT_MS,
  type RelayAnswer,
  type RunnerExecRequest,
} from "./sandbox.ts";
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
  type AgentRef,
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

/**
 * The storage key holding the notifications the agents have not acknowledged yet. They are apart
 * from the coordinator's own state, so a notification that is still owed survives a restart and
 * is retried from the alarm until the agent takes it.
 */
export const NOTIFICATIONS_KEY = "notifications";

/** The storage key holding the runs' idle deadlines, which `setInactivityTimeout` sets. */
const IDLE_KEY = "idle";

/** How long the alarm waits before it retries a notification no agent has acknowledged. */
export const NOTIFY_RETRY_MS = 60_000;

/** How long past a command's own limit the coordinator waits for its answer before closing. */
const EXEC_GRACE_MS = 30_000;

/** A notification the agent has not acknowledged: the run connected, or it stopped. */
interface Notification {
  run_id: string;
  agent: AgentRef;
  connected: boolean;
  /** How many times the alarm tried, for the log. */
  attempts: number;
  /** When the alarm tries again: ms since the epoch. */
  next_at: number;
}

/** A run's idle deadline: past it the coordinator closes the socket. */
interface IdleDeadline {
  run_id: string;
  until: number;
}

/**
 * What the coordinator calls on an agent Durable Object: the notification that a run's relay
 * connected or stopped. `true` acknowledges it; `false` means the run is not that agent's now (a
 * stale `prepare()` attempt), which refuses the relay and cancels its run.
 */
interface AgentNotifications {
  runnerNotify(runId: string, connected: boolean): Promise<boolean>;
}

/** What the coordinator's `env` holds for an agent binding name. */
type AgentNamespace = {
  getByName(name: string): AgentNotifications;
};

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
  /**
   * The relays this object holds now, one per connected run. A Durable Object restart loses every
   * socket with them, so the map is never stored: a run whose socket is gone reads as stopped.
   */
  readonly #relays = new Map<string, RunnerRelay>();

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

  /**
   * The alarm settles the slots whose lease ran out (as `RebaseQueueAgent`'s settles its run),
   * closes the runs past their idle deadline, and retries the notifications no agent has
   * acknowledged yet.
   */
  override async alarm(): Promise<void> {
    await this.settle();
    await this.#expireIdle();
    await this.#retryNotifications();
  }

  /**
   * Where the relay's socket ends. The route forwards the upgrade only after the token verified,
   * naming the run id and the token's `jti` in headers; the atomic claim decides whether this
   * connection is the run's.
   *
   * The socket is tagged with `serializeAttachment`, never accepted through the Agents SDK, so the
   * SDK's connection list never picks it up. Once it is held, the run's agent is told the relay
   * connected: a stale `prepare()` attempt refuses it, and its run is cancelled here.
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
    // A tag, so nothing ever reads this socket as an agent connection.
    server.serializeAttachment({ relay: runId });
    const relay = new RunnerRelay();
    relay.attach({
      send: (data) => server.send(data),
      close: (code, reason) => server.close(code, reason),
    });
    this.#relays.set(runId, relay);
    server.addEventListener("message", (event) => relay.message(String(event.data)));
    server.addEventListener("close", () => this.#relayClosed(runId));
    const verdict = await this.#notify(claimed.run, true);
    if (verdict !== "accepted") {
      this.#relays.delete(runId);
      relay.closed();
      // 1000 for a relay the agent refused (a stale attempt), 1011 for one it could not be told
      // about: either way nothing here can use the socket.
      server.close(verdict === "refused" ? 1000 : 1011, "the run is not this agent's now");
      if (verdict === "refused") await this.cancel([runId]);
      return new Response(null, { status: 101, webSocket: client });
    }
    log("runner-coordinator-relay", {
      repositoryId: this.#repositoryId(),
      runId,
      connections: this.#relays.size,
    });
    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * Runs one command on a run's relay. The socket lives here, so the agent reaches it through this
   * call and never holds it: no socket for the run answers `NO_SOCKET_REASON`, which the agent
   * reads as a stopped sandbox.
   */
  async exec(runId: string, request: RunnerExecRequest): Promise<RelayAnswer> {
    const relay = this.#relays.get(runId);
    if (relay === undefined || !relay.connected) return { ok: false, reason: NO_SOCKET_REASON };
    return await relay.exec(request, Math.max(1, request.timeout_ms) + EXEC_GRACE_MS);
  }

  /** Tells a run's relay to clean up and exit, and answers with what it exited with. */
  async stop(runId: string): Promise<RelayAnswer> {
    const relay = this.#relays.get(runId);
    if (relay === undefined || !relay.connected) return { ok: false, reason: NO_SOCKET_REASON };
    return await relay.stop(STOP_TIMEOUT_MS);
  }

  /**
   * Sets a run's idle deadline. Each command resets it (`Sandbox.setInactivityTimeout`), so a run
   * with no command for `durationMs` is closed here, besides the relay's own 30-minute idle exit.
   */
  async idle(runId: string, durationMs: number): Promise<boolean> {
    return await this.ctx.blockConcurrencyWhile(async () => {
      const state = await this.#state();
      if (!state.pending.some((pending) => pending.run_id === runId)) return false;
      const now = Date.now();
      const idles = (await this.#idles()).filter((idle) => idle.run_id !== runId);
      idles.push({ run_id: runId, until: now + Math.max(0, durationMs) });
      await this.ctx.storage.put(IDLE_KEY, idles);
      await this.#arm(state, now);
      return true;
    });
  }

  /**
   * The socket ended. The run's slot is marked disconnected and the run's agent is told the sandbox
   * stopped, which is what a tool's lost-sandbox retry reads; a notification the agent does not
   * take is kept for the alarm.
   */
  #relayClosed(runId: string): void {
    const relay = this.#relays.get(runId);
    this.#relays.delete(runId);
    relay?.closed();
    this.ctx.waitUntil(this.#markStopped(runId));
  }

  /** Marks a run's slot disconnected, and tells its agent the run stopped. */
  async #markStopped(runId: string): Promise<void> {
    const run = await this.ctx.blockConcurrencyWhile(async () => {
      const state = await this.#state();
      const slot = state.slots.find((held) => held.run_id === runId);
      const changed = slot?.connected === true;
      if (slot !== undefined) slot.connected = false;
      // The connection stays counted until the slot is released (`#releaseRun()`), so a socket
      // that closed cannot free the budget for a run whose job still holds the runner.
      await this.#put(state);
      await this.#arm(state, Date.now());
      if (!changed) return null;
      return state.pending.find((pending) => pending.run_id === runId) ?? null;
    });
    if (run === null) return;
    const verdict = await this.#notify(run, false);
    if (verdict === "failed") await this.#queueNotification(run, false);
  }

  /**
   * Tells a run's agent whether its relay connected or stopped, over RPC. `refused` is the
   * agent's answer that the run is not its own now, which a stale attempt gives; `failed` is a
   * notification that could not be delivered, which the alarm retries.
   */
  async #notify(run: PendingRun, connected: boolean): Promise<"accepted" | "refused" | "failed"> {
    const bindings = this.env as unknown as Record<string, AgentNamespace | undefined>;
    const namespace = bindings[run.agent.binding];
    if (namespace === undefined || typeof namespace.getByName !== "function") {
      log(
        "runner-coordinator-notify-failed",
        { repositoryId: this.#repositoryId(), runId: run.run_id, binding: run.agent.binding },
        "warn",
      );
      return "failed";
    }
    try {
      const taken = await namespace.getByName(run.agent.name).runnerNotify(run.run_id, connected);
      if (!taken) {
        log(
          "runner-coordinator-notify-refused",
          { repositoryId: this.#repositoryId(), runId: run.run_id, agent: run.agent.name },
          "warn",
        );
        return "refused";
      }
      return "accepted";
    } catch (error) {
      log(
        "runner-coordinator-notify-failed",
        { repositoryId: this.#repositoryId(), runId: run.run_id, ...describeError(error) },
        "warn",
      );
      return "failed";
    }
  }

  /** Keeps a notification for the alarm to retry, unless one for the run is already kept. */
  async #queueNotification(run: PendingRun, connected: boolean): Promise<void> {
    const notifications = await this.#notifications();
    if (notifications.some((kept) => kept.run_id === run.run_id)) return;
    const now = Date.now();
    notifications.push({
      run_id: run.run_id,
      agent: run.agent,
      connected,
      attempts: 1,
      next_at: now + NOTIFY_RETRY_MS,
    });
    await this.ctx.storage.put(NOTIFICATIONS_KEY, notifications);
    const state = await this.#state();
    await this.#arm(state, now);
  }

  /**
   * Retries the notifications no agent has acknowledged, from the alarm: each one is dropped once
   * the agent takes it, and kept with a later time when it cannot be delivered.
   */
  async #retryNotifications(): Promise<void> {
    const notifications = await this.#notifications();
    if (notifications.length === 0) return;
    const now = Date.now();
    const kept: Notification[] = [];
    for (const notification of notifications) {
      if (notification.next_at > now) {
        kept.push(notification);
        continue;
      }
      const state = await this.#state();
      const run = state.pending.find((pending) => pending.run_id === notification.run_id);
      // A run the coordinator no longer holds has nothing left to tell the agent.
      if (run === undefined) continue;
      const verdict = await this.#notify(run, notification.connected);
      if (verdict === "failed") {
        kept.push({
          ...notification,
          attempts: notification.attempts + 1,
          next_at: now + NOTIFY_RETRY_MS,
        });
      }
    }
    await this.ctx.storage.put(NOTIFICATIONS_KEY, kept);
    const state = await this.#state();
    await this.#arm(state, now);
  }

  /** Closes the runs past their idle deadline, as a relay that idled out would. */
  async #expireIdle(): Promise<void> {
    const now = Date.now();
    const idles = await this.#idles();
    const due = idles.filter((idle) => idle.until <= now);
    if (due.length === 0) return;
    await this.ctx.storage.put(
      IDLE_KEY,
      idles.filter((idle) => idle.until > now),
    );
    for (const idle of due) {
      const relay = this.#relays.get(idle.run_id);
      this.#relays.delete(idle.run_id);
      relay?.end("the run was idle");
      log("runner-coordinator-idle", {
        repositoryId: this.#repositoryId(),
        runId: idle.run_id,
      });
    }
  }

  async #notifications(): Promise<Notification[]> {
    return (await this.ctx.storage.get<Notification[]>(NOTIFICATIONS_KEY)) ?? [];
  }

  async #idles(): Promise<IdleDeadline[]> {
    return (await this.ctx.storage.get<IdleDeadline[]>(IDLE_KEY)) ?? [];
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

  /**
   * Arms the alarm for the next thing that needs looking at: a slot whose lease ran out, a
   * notification to retry, or an idle deadline, whichever is first. Clears it when none does.
   */
  async #arm(state: CoordinatorState, now: number): Promise<void> {
    const at = Math.min(
      nextCheck(state, now) ?? Number.POSITIVE_INFINITY,
      await this.#nextNotification(now),
      await this.#nextIdle(now),
    );
    try {
      if (at === Number.POSITIVE_INFINITY) await this.ctx.storage.deleteAlarm();
      else await this.ctx.storage.setAlarm(at);
    } catch (error) {
      // Logged, not thrown: the next call or the next alarm arms it again.
      log("runner-coordinator-alarm-failed", { ...describeError(error) }, "error");
    }
  }

  /** When the alarm retries a kept notification next, or `Infinity` when none is kept. */
  async #nextNotification(now: number): Promise<number> {
    const notifications = await this.#notifications();
    if (notifications.length === 0) return Number.POSITIVE_INFINITY;
    return Math.max(Math.min(...notifications.map((notification) => notification.next_at)), now);
  }

  /** When the alarm closes the next idle run, or `Infinity` when no run has a deadline. */
  async #nextIdle(now: number): Promise<number> {
    const idles = await this.#idles();
    if (idles.length === 0) return Number.POSITIVE_INFINITY;
    return Math.max(Math.min(...idles.map((idle) => idle.until)), now);
  }
}
