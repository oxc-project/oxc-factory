/**
 * One repository. This Durable Object is the only place the factory keeps state, and `tick()` is
 * the whole control loop: read what changed on GitHub, carry out commands, ask `reconcile.ts` what
 * each item needs, and do that. It runs every minute, and again as soon as a run ends.
 */
import { DurableObject } from "cloudflare:workers";
import { agentFor } from "../agents/index.ts";
import type { CaptainAction, Request, RunParams } from "./agent.ts";
import { parseCommand, type Command } from "./commands.ts";
import { CONFIG_PATH, GOALS_PATH, parseConfig, type RepoConfig } from "./config.ts";
import { Hub } from "./github.ts";
import { title as safeTitle } from "./markdown.ts";
import { mayWrite } from "./policy.ts";
import { applyReport, nextStep, start, type Change, type Outcome, type Pull } from "./reconcile.ts";
import { issueStatus, OWN, ownIssue, questions, revertBody } from "./render.ts";
import { readSettings, settingsSchema, type Settings } from "./settings.ts";
import { runnerStub } from "./stubs.ts";
import type { AgentName, Ci, Item, ItemData, Run, State, Task } from "./types.ts";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const SNAPSHOT_AGE = 7 * DAY;
const MAX_FAILURES = 5;
const MAX_SCOUT_ISSUES = 5;
/** How far back each read overlaps the last: GitHub's lists can lag behind its writes. */
const OVERLAP = 2 * MINUTE;
/** States whose pull request is read every minute. The rest are read when they change. */
const BUSY: readonly State[] = ["verifying", "reviewing", "merging", "watching", "building"];

interface Main {
  branch: string;
  sha: string;
  config: RepoConfig | null;
  problem: string;
  goals: string;
  key: string;
}
interface Snapshot {
  id: string;
  key: string;
  at: number;
}

export interface Overview {
  repo: string;
  settings: Settings;
  items: Item[];
  runs: Run[];
  events: { at: number; item: string | null; text: string }[];
  spentToday: number;
  problem: string;
  snapshotAt: number | null;
  score: Score;
}
export interface Score {
  merged: number;
  alone: number;
  reverted: number;
  sent: number;
  costPerMerge: number | null;
}

export class Repo extends DurableObject<Env> {
  #ticking: Promise<void> | null = null;
  readonly #sql = this.ctx.storage.sql;
  readonly #kv = this.ctx.storage.kv;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#sql.exec(`
      CREATE TABLE IF NOT EXISTS items (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, number INTEGER NOT NULL, title TEXT NOT NULL,
        author TEXT NOT NULL, state TEXT NOT NULL, parent TEXT, note TEXT NOT NULL,
        attempts INTEGER NOT NULL, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
        data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS items_state ON items (state);
      CREATE INDEX IF NOT EXISTS items_parent ON items (parent);
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY, agent TEXT NOT NULL, item TEXT, status TEXT NOT NULL,
        mode TEXT NOT NULL, startedAt INTEGER NOT NULL, endedAt INTEGER, costUsd REAL NOT NULL,
        tokens INTEGER NOT NULL, outcome TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS runs_status ON runs (status);
      CREATE INDEX IF NOT EXISTS runs_started ON runs (startedAt);
      CREATE TABLE IF NOT EXISTS events (at INTEGER NOT NULL, item TEXT, text TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS seen (id INTEGER PRIMARY KEY, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT, number INTEGER NOT NULL, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS actions (
        id INTEGER PRIMARY KEY AUTOINCREMENT, action TEXT NOT NULL);
    `);
  }

  // --- What a test replaces ---

  protected github(level: number): Promise<Hub> {
    return Hub.connect(this.env, this.#name, level, (text) => this.#log(null, text));
  }
  protected now(): number {
    return Date.now();
  }

  get #name(): string {
    const name = this.ctx.id.name;
    if (!name) throw new Error("A Repo is addressed by its owner/name.");
    return name;
  }

  // --- The loop ---

  async tick(): Promise<void> {
    this.#ticking ??= this.#tick().finally(() => (this.#ticking = null));
    await this.#ticking;
  }

  /** Runs soon after a run ends, instead of up to a minute later. */
  override async alarm(): Promise<void> {
    await this.tick();
  }

  async #tick(): Promise<void> {
    try {
      const { level, paused } = this.settings();
      const hub = await this.github(paused ? 0 : level);
      const main = await this.#refresh(hub);
      const touched = await this.#ingest(hub);
      if (paused) await this.#withdraw(hub);
      else await this.#act(hub);
      await this.#expire();
      if (main.config && !this.settings().paused) {
        await this.#advance(hub, main, main.config, touched);
        await this.#recurring(main, main.config);
      }
      if (!paused) await this.#publish(hub);
      this.#kv.put("problem", main.problem);
      this.#prune();
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      console.error(JSON.stringify({ repo: this.#name, tick: "failed", error: text }));
      this.#kv.put("problem", `The last pass failed: ${text.slice(0, 500)}`);
    }
  }

  /** Reads the default branch, and its configuration when it moved. */
  async #refresh(hub: Hub): Promise<Main> {
    const { name: branch, sha } = await hub.defaultBranch();
    const old = this.#kv.get<Main>("main");
    if (old?.sha === sha) return old;
    const [text, goals] = await Promise.all([
      hub.file(CONFIG_PATH, sha),
      hub.file(GOALS_PATH, sha),
    ]);
    let config: RepoConfig | null = null;
    let problem = "";
    try {
      if (text === null) problem = `The default branch has no ${CONFIG_PATH}.`;
      else config = parseConfig(text);
    } catch (error) {
      problem = `${CONFIG_PATH} is invalid: ${(error as Error).message.slice(0, 500)}`;
    }
    const blobs = config ? await hub.blobIds(config.cacheKeyFiles, sha) : [];
    const key = await digest(JSON.stringify([config?.setup, config?.cacheKeyFiles, blobs]));
    const main: Main = { branch, sha, config, problem, goals: goals ?? "", key };
    this.#kv.put("main", main);
    return main;
  }

  /** Reads issues, pull requests and comments that changed. Returns the numbers it saw. */
  async #ingest(hub: Hub): Promise<Set<number>> {
    const touched = new Set<number>();
    const now = this.now();
    let since = this.#kv.get<number>("cursor");
    if (since === undefined) {
      // The backlog stays alone until someone writes `/triage` on an issue.
      this.#kv.put("cursor", now);
      this.#kv.put("joined", now);
      this.#kv.put("scoutedDaily", now);
      this.#kv.put("scoutedWeekly", now);
      return touched;
    }
    since -= OVERLAP;
    const from = new Date(since).toISOString();
    const [changed, comments] = await Promise.all([hub.changed(from), hub.comments(from)]);
    const joined = this.#kv.get<number>("joined") ?? now;
    for (const issue of changed) {
      touched.add(issue.number);
      const isPull = issue.pull_request !== undefined;
      const author = issue.user?.login ?? "ghost";
      const item = this.#byNumber(issue.number);
      if (issue.state === "closed") {
        // A closed task pull request is read with its state, so a merge is not taken for a close.
        if (item && item.kind === "issue" && item.state !== "done")
          await this.#close(item, "Closed.");
        continue;
      }
      if (item) {
        if (item.kind === "issue") {
          this.#update(item, { title: issue.title, data: { body: issue.body ?? "" } });
        }
        continue;
      }
      if (Date.parse(issue.created_at) < joined) continue;
      const own = author === hub.login;
      if (isPull) {
        const skip = own || (issue.user?.type === "Bot" && !this.settings().reviewBots);
        if (!skip) await this.#addPull(hub, issue.number).catch(gone);
      } else if (own ? (issue.body ?? "").startsWith(OWN) : issue.user?.type !== "Bot") {
        this.#addIssue(issue.number, issue.title, author, issue.body ?? "", own);
      }
    }
    for (const comment of comments) {
      const number = Number(comment.issue_url.split("/").at(-1));
      touched.add(number);
      if (this.#sql.exec("SELECT 1 FROM seen WHERE id = ?", comment.id).toArray().length > 0)
        continue;
      if (Date.parse(comment.created_at) >= joined && comment.user?.type !== "Bot") {
        const author = comment.user?.login ?? "ghost";
        const at = Date.parse(comment.created_at);
        // One deleted issue must not keep every later comment from being read.
        await this.#comment(hub, number, author, comment.body ?? "", at).catch(gone);
      }
      this.#sql.exec("INSERT OR IGNORE INTO seen VALUES (?, ?)", comment.id, now);
    }
    this.#kv.put("cursor", now);
    return touched;
  }

  async #comment(
    hub: Hub,
    number: number,
    author: string,
    body: string,
    at: number,
  ): Promise<void> {
    const command = parseCommand(body, hub.slug);
    const item = this.#byNumber(number);
    if (!command && item?.kind !== "issue") return;
    const writer = await hub.canPush(author);
    if (command) {
      if (writer) await this.#command(hub, command, number, author, at);
      else
        this.#log(item?.id ?? null, `Ignored /${command.action} from ${author}, who cannot push.`);
      return;
    }
    if (!item || (!writer && author !== item.author)) return;
    const comments = [...(item.data.comments ?? []), { author, writer, text: body.slice(0, 8000) }];
    const data: Partial<ItemData> = { comments: comments.slice(-20) };
    const answers = item.data.retriages ?? 0;
    if (item.state === "waiting" && answers < 3) {
      const state = item.data.plan ? "planning" : "new";
      this.#update(item, { state, note: "", data: { ...data, retriages: answers + 1 } });
    } else {
      this.#update(item, { data });
    }
  }

  // --- Commands ---

  /** What the captain was asked to do. The maintainer who asked is checked again here. */
  async #act(hub: Hub): Promise<void> {
    const rows = this.#sql.exec<{ id: number; action: string }>("SELECT * FROM actions").toArray();
    for (const row of rows) {
      this.#sql.exec("DELETE FROM actions WHERE id = ?", row.id);
      const { action, number, title, text, by } = JSON.parse(row.action) as CaptainAction;
      try {
        if (!(await hub.canPush(by))) continue;
        if (action !== "open-issue") await this.#command(hub, { action, text }, number, by);
        // It is triaged like any other: a request that passed through a model is no approval.
        else
          await hub.openIssue(
            safeTitle(title),
            ownIssue(`${text}\n\nAsked for by ${by}.`),
            crypto.randomUUID(),
          );
      } catch (error) {
        this.#log(null, `Could not ${action} for ${by}: ${(error as Error).message.slice(0, 300)}`);
      }
    }
  }

  async #command(
    hub: Hub,
    { action, text }: Command,
    number: number,
    by: string,
    at = 0,
  ): Promise<void> {
    let item = this.#byNumber(number);
    this.#log(
      item?.id ?? null,
      `${by}: ${action === "ask" ? "asked the captain" : `/${action}`} on #${number}`,
    );
    if (action === "ask") {
      const main = this.#kv.get<Main>("main");
      if (main?.config && !this.settings().paused) {
        await this.#start(main, main.config, "captain", "", item, { number, by, text });
      }
      return;
    }
    if (!item) {
      const issue = await hub.issue(number);
      if (issue.state !== "open") return;
      item = issue.pull_request
        ? await this.#addPull(hub, number)
        : this.#addIssue(
            number,
            issue.title,
            issue.user?.login ?? "ghost",
            issue.body ?? "",
            false,
          );
      if (action === "triage") return;
    }
    const children = this.#children(item.id);
    const { data } = item;
    switch (action) {
      case "triage": {
        if (item.kind !== "issue") return;
        for (const child of children)
          if (child.state !== "done") await this.#close(child, "Triaged again.");
        await this.#cancel(item);
        this.#update(item, {
          state: "new",
          note: "",
          attempts: 0,
          data: { triage: undefined, plan: undefined, retriages: 0 },
        });
        return;
      }
      case "approve": {
        if (item.kind !== "issue") return;
        this.#update(item, { data: { approvedBy: by } });
        if (item.state !== "waiting" || !data.triage) return;
        this.#apply(item, data.plan ? { state: "planning", note: "" } : start(data.triage));
        return;
      }
      case "stop":
        for (const each of [item, ...children]) {
          if (each.state === "done") continue;
          await this.#cancel(each);
          await this.#dequeue(hub, each);
          this.#update(each, { state: "needs-human", note: `Stopped by ${by}.` });
        }
        return;
      case "retry":
        for (const each of [item, ...children]) {
          if (each.state !== "needs-human") continue;
          // A revert is never built anew: watch the branch again, or look at its checks again.
          const { reverts, mergeSha, closed, broke } = each.data;
          // A change that broke the branch or was closed cannot be resumed: the task starts over.
          const over = !reverts && (broke === true || closed === true);
          const fresh = over
            ? {
                pr: undefined,
                branch: undefined,
                head: undefined,
                mergeSha: undefined,
                closed: undefined,
                broke: undefined,
                foreign: false,
              }
            : {};
          this.#update(each, {
            state: over ? "ready" : mergeSha ? "watching" : resume(each, children.length > 0),
            note: "",
            attempts: 0,
            data: { round: 0, queued: false, mergedAt: this.now(), ...fresh },
          });
        }
        return;
      case "review":
        if (item.kind === "issue") return;
        await this.#cancel(item);
        this.#update(item, {
          state: item.kind === "task" ? "verifying" : "reviewing",
          note: "",
          attempts: 0,
          data: { reviewed: undefined, approved: undefined },
        });
        return;
      case "fix":
        if (!data.task || data.pr === undefined || !text) return;
        await this.#cancel(item);
        await this.#dequeue(hub, item);
        this.#update(item, {
          state: "building",
          note: "Changing what a maintainer asked for.",
          attempts: 0,
          data: {
            round: 1,
            feedback: [`Maintainer ${by} asks for this change:\n${text}`],
            queued: false,
          },
        });
        return;
      case "merge": {
        if (item.kind === "issue") return;
        const { head } = await hub.pull(number);
        if (!this.#meant(item, head, text, at)) {
          this.#say(
            number,
            `The head is now ${head}, which may be newer than what you looked at. To merge it, write \`/merge ${head.slice(0, 12)}\`.`,
          );
          return;
        }
        const state =
          data.approved === head ? "merging" : item.kind === "task" ? "verifying" : "reviewing";
        this.#update(item, { state, note: "", attempts: 0, data: { mergeRequest: { by, head } } });
        return;
      }
    }
  }

  /** A pause also takes back what waits in the merge queue. */
  async #withdraw(hub: Hub): Promise<void> {
    for (const item of this.#items("json_extract(data, '$.queued')"))
      await this.#dequeue(hub, item);
  }
  async #dequeue(hub: Hub, item: Item): Promise<void> {
    if (!item.data.queued) return;
    await hub.dequeue(item.data.pr!);
    this.#update(item, { data: { queued: false } });
  }

  /**
   * The commit `/merge` is about: the one named, or the one the factory had already seen when the
   * comment was written. A push in between must not ride along on a maintainer's word.
   */
  #meant(item: Item, head: string, text: string, at: number): boolean {
    const [named = ""] = text.split(/\s/);
    if (named) return named.length >= 7 && head.startsWith(named.toLowerCase());
    return item.data.head === head && (item.data.headAt ?? Infinity) <= at;
  }

  // --- Advancing items ---

  async #advance(hub: Hub, main: Main, config: RepoConfig, touched: Set<number>): Promise<void> {
    const slow = Math.floor(this.now() / MINUTE) % 10 === 0;
    for (const { id } of this.#items("state != 'done'")) {
      const item = this.#item(id)!;
      if (this.#running(id)) continue;
      const pr = item.kind === "issue" ? null : (item.data.pr ?? null);
      // Reading a pull request costs several calls, so one that waits for a person is read less.
      const { reviewed, mergeRequest } = item.data;
      const busy = item.kind === "pr" ? !reviewed || !!mergeRequest : BUSY.includes(item.state);
      const due = slow || pr === null || touched.has(pr) || busy;
      if (!due) continue;
      try {
        await this.#step(hub, main, config, id);
      } catch (error) {
        this.#log(id, `Could not advance: ${(error as Error).message.slice(0, 300)}`);
      }
    }
  }

  /** Follows one item until it waits, starts a run, or has taken a few steps. */
  async #step(hub: Hub, main: Main, config: RepoConfig, id: string): Promise<void> {
    const first = this.#item(id)!;
    const facts = {
      now: this.now(),
      settings: this.settings(),
      config,
      branch: main.branch,
      pull: await this.#pull(hub, first),
      mainCi: first.state === "watching" ? await this.#mainCi(hub, first) : ("none" as Ci),
    };
    if (first.data.queued && facts.pull?.state === "open" && !(await hub.inQueue(first.data.pr!))) {
      const note = "The merge queue dropped it.";
      this.#update(first, { note, attempts: first.attempts + 1, data: { queued: false } });
    }
    for (let i = 0; i < 5; i++) {
      const item = this.#item(id)!;
      const step = nextStep(item, {
        ...facts,
        children: this.#children(id),
        dependencies: (item.data.dependsOn ?? []).flatMap((on) => this.#item(on) ?? []),
      });
      switch (step.do) {
        case "wait":
          if (step.why && step.why !== item.note) this.#update(item, { note: step.why });
          return;
        case "set":
          this.#update(item, step);
          break;
        case "run":
          await this.#start(main, config, step.agent, step.mode, item);
          return;
        case "merge": {
          let result: Awaited<ReturnType<Hub["merge"]>>;
          try {
            result = await hub.merge(item.data.pr!, step.head, main.branch);
          } catch (error) {
            // For example a rule that wants an approval. A person must hear about it.
            const note = `GitHub refused the merge: ${(error as Error).message.slice(0, 300)}`;
            this.#update(item, { attempts: item.attempts + 1, note });
            return;
          }
          if (result === null) return;
          const autoMerged = item.data.mergeRequest?.head !== step.head;
          this.#log(
            id,
            `${result === "queued" ? "Queued" : "Merged"} #${item.data.pr} at ${step.head.slice(0, 9)}`,
          );
          this.#update(item, {
            note: "Merging.",
            data: { autoMerged, queued: result === "queued" },
          });
          return;
        }
        case "revert":
          await this.#revert(hub, item);
          return;
        case "close-issue":
          await hub.closeIssue(item.number, "completed");
          this.#update(item, { state: "done", note: "All its work is merged." });
          return;
      }
    }
  }

  async #pull(hub: Hub, item: Item): Promise<Pull | null> {
    if (item.kind === "issue" || item.data.pr === undefined) return null;
    const pull = await hub.pull(item.data.pr);
    const wanted = ["verifying", "reviewing", "merging"].includes(item.state);
    const { ci, log } =
      wanted && pull.state === "open" ? await hub.ci(pull.head) : { ci: "none" as Ci, log: "" };
    return { ...pull, ci, ciLog: log };
  }

  /** The default branch's result on a merge. Red only counts if the commit before it was not. */
  async #mainCi(hub: Hub, item: Item): Promise<Ci | "unclear"> {
    const sha = item.data.mergeSha;
    if (!sha) return "none";
    const { ci } = await hub.ci(sha);
    if (ci !== "failed") return ci;
    const parent = await hub.parent(sha);
    const before = parent ? (await hub.ci(parent)).ci : "none";
    if (before === "passed") return "failed";
    if (before === "failed") return "none";
    return before === "pending" ? "pending" : "unclear";
  }

  async #revert(hub: Hub, item: Item): Promise<void> {
    const pr = item.data.pr!;
    const made = await hub.revert(pr, revertBody(pr));
    this.#brake(`#${pr} broke the default branch`);
    this.#update(item, {
      state: "needs-human",
      note: made
        ? `It broke the default branch. #${made.number} reverts it.`
        : "It broke the default branch, and the level does not allow a revert.",
      data: { broke: true },
    });
    if (!made) return;
    this.#insert({
      id: `revert-${pr}`,
      kind: "task",
      number: item.number,
      title: `Revert #${pr}`,
      state: "verifying",
      parent: item.parent,
      data: {
        own: true,
        reverts: item.id,
        pr: made.number,
        branch: made.branch,
        head: made.head,
        since: this.now(),
      },
    });
  }

  // --- Runs ---

  async #start(
    main: Main,
    config: RepoConfig,
    agent: AgentName,
    mode: string,
    item: Item | null,
    request: Request | null = null,
    room = 0,
  ): Promise<void> {
    const settings = this.settings();
    const snapshot = this.#kv.get<Snapshot>("snapshot") ?? null;
    if (agent !== "environment") {
      if (snapshot === null) return;
      const active = this.#one<{ n: number }>(
        "SELECT count(*) n FROM runs WHERE status = 'running' AND agent != 'environment'",
      ).n;
      // A maintainer who asks something does not wait for a free slot.
      if (request === null && active >= settings.maxRuns) return;
      if (this.#spentToday() >= settings.dailyBudgetUsd) {
        if (item) this.#update(item, { note: "Today's budget is spent." });
        return;
      }
    }
    const onPull = item !== null && item.data.pr !== undefined && item.data.head !== undefined;
    const now = this.now();
    // Runs of every repository share one namespace, so the name must be unique across them.
    const id = [agent, item?.id ?? "repo", crypto.randomUUID().slice(0, 13)].join("-");
    const params: RunParams = {
      id,
      repo: this.#name,
      agent,
      mode,
      item,
      request,
      branch: main.branch,
      base: main.sha,
      head: onPull ? item.data.head! : main.sha,
      pull: onPull ? item.data.pr! : null,
      goals: main.goals,
      settings,
      config,
      snapshot: agent === "environment" ? null : (snapshot?.id ?? null),
      room,
    };
    this.#sql.exec(
      "INSERT INTO runs VALUES (?, ?, ?, 'running', ?, ?, NULL, 0, 0, '')",
      id,
      agent,
      item?.id ?? null,
      mode,
      now,
    );
    this.#log(item?.id ?? null, `Started ${agent}${mode ? ` (${mode})` : ""}`);
    if (item && agent === "verify" && mode === "write") {
      this.#update(item, { note: "Writing the acceptance checks." });
    }
    try {
      const runner = await runnerStub(this.env, id);
      await runner.begin(params);
    } catch (error) {
      await this.finished(id, null, `It did not start: ${(error as Error).message}`, {
        costUsd: 0,
        tokens: 0,
      });
    }
  }

  /** A run's end. A run that was cancelled changes nothing. */
  async finished(
    id: string,
    outcome: Outcome | null,
    problem: string,
    used: { costUsd: number; tokens: number },
  ): Promise<void> {
    const run = this.#sql
      .exec<Run & Record<string, SqlStorageValue>>("SELECT * FROM runs WHERE id = ?", id)
      .toArray()[0];
    if (!run) return;
    this.#sql.exec(
      "UPDATE runs SET costUsd = ?, tokens = ?, endedAt = ? WHERE id = ?",
      used.costUsd,
      used.tokens,
      this.now(),
      id,
    );
    if (run.status !== "running") return;
    const failed = outcome === null;
    this.#sql.exec(
      "UPDATE runs SET status = ?, outcome = ? WHERE id = ?",
      failed ? "failed" : "done",
      failed ? problem : JSON.stringify(outcome).slice(0, 100_000),
      id,
    );
    this.#log(
      run.item,
      failed ? `${run.agent} failed: ${problem.slice(0, 500)}` : `${run.agent} finished`,
    );
    const item = run.item ? this.#item(run.item) : null;
    if (failed) {
      const failures = (this.#kv.get<number>("failures") ?? 0) + 1;
      this.#kv.put("failures", failures);
      if (failures >= MAX_FAILURES) this.#brake(`${failures} runs in a row failed`);
      if (item && run.agent !== "captain") {
        this.#update(item, {
          attempts: item.attempts + 1,
          note: `${run.agent} failed: ${problem.slice(0, 300)}`,
        });
      }
    } else {
      this.#kv.put("failures", 0);
      if (outcome.agent === "environment") {
        const { key } = this.#kv.get<{ key: string }>("building") ?? { key: "" };
        this.#kv.put("snapshot", { id: outcome.snapshot, key, at: this.now() } satisfies Snapshot);
      } else if (outcome.agent === "captain") {
        for (const action of outcome.actions) {
          this.#sql.exec("INSERT INTO actions (action) VALUES (?)", JSON.stringify(action));
        }
      } else if (item) {
        this.#update(item, { attempts: 0 });
        this.#apply(this.#item(item.id)!, applyReport(item, outcome, this.now()));
      }
    }
    await this.ctx.storage.setAlarm(this.now() + 1000);
  }

  /** What a run has cost so far, so one that is cancelled still counts against the budget. */
  spent(id: string, used: { costUsd: number; tokens: number }): void {
    this.#sql.exec(
      "UPDATE runs SET costUsd = ?, tokens = ? WHERE id = ?",
      used.costUsd,
      used.tokens,
      id,
    );
  }

  /** The level a run may write at now: none for one that was stopped, or while paused. */
  levelFor(run: string): number {
    const { level, paused } = this.settings();
    const row = this.#sql
      .exec("SELECT 1 FROM runs WHERE id = ? AND status = 'running'", run)
      .toArray();
    return row.length > 0 && !paused ? level : 0;
  }

  async #cancel(item: Item): Promise<void> {
    const rows = this.#sql
      .exec<{ id: string }>(
        "SELECT id FROM runs WHERE item = ? AND status = 'running' AND agent != 'captain'",
        item.id,
      )
      .toArray();
    for (const { id } of rows) await this.#abort(id, "cancelled", "");
  }

  async #abort(id: string, status: "cancelled" | "failed", outcome: string): Promise<void> {
    this.#sql.exec(
      "UPDATE runs SET status = ?, endedAt = ?, outcome = ? WHERE id = ?",
      status,
      this.now(),
      outcome,
      id,
    );
    const runner = await runnerStub(this.env, id);
    await runner.abort().catch(() => {});
  }

  /** A run that outlived every limit is lost, whatever happened to it. */
  async #expire(): Promise<void> {
    for (const run of this.#runs("status = 'running'")) {
      // Three turns, the repository's check after each, and half an hour for the rest.
      const minutes = agentFor(run.agent).minutes * 3 + 3 * 90 + 30;
      if (this.now() - run.startedAt < minutes * MINUTE) continue;
      await this.finished(run.id, null, "The run was lost.", {
        costUsd: run.costUsd,
        tokens: run.tokens,
      });
      await this.#abort(run.id, "failed", "The run was lost.");
    }
  }

  /** The runs no item asks for: the snapshot, and the scout. */
  async #recurring(main: Main, config: RepoConfig): Promise<void> {
    const now = this.now();
    const snapshot = this.#kv.get<Snapshot>("snapshot");
    const stale = !snapshot || snapshot.key !== main.key || now - snapshot.at > SNAPSHOT_AGE;
    const building = this.#kv.get<{ key: string; at: number }>("building");
    // A setup that fails is tried again after half an hour, or as soon as it changes.
    const recent = building && building.key === main.key && now - building.at < 30 * MINUTE;
    if (
      stale &&
      !recent &&
      this.#runs("status = 'running' AND agent = 'environment'").length === 0
    ) {
      this.#kv.put("building", { key: main.key, at: now });
      await this.#start(main, config, "environment", "", null);
    }
    if (!snapshot || !this.settings().scout) return;
    if (this.#runs("status = 'running' AND agent = 'scout'").length > 0) return;
    const open = this.#items("kind = 'issue' AND state != 'done'").filter((item) => item.data.own);
    if (open.length > 0) return;
    for (const [key, mode, every] of [
      ["scoutedWeekly", "weekly", 7 * DAY],
      ["scoutedDaily", "daily", DAY],
    ] as const) {
      if (now - (this.#kv.get<number>(key) ?? 0) < every) continue;
      this.#kv.put(key, now);
      await this.#start(main, config, "scout", mode, null, null, MAX_SCOUT_ISSUES);
      return;
    }
  }

  /** Something went wrong with nobody watching: from now on a person merges. */
  #brake(why: string): void {
    const settings = this.settings();
    if (settings.level <= 2) return;
    this.#kv.put("settings", { ...settings, level: 2 });
    this.#log(null, `Level lowered from ${settings.level} to 2: ${why}.`);
  }

  // --- Publishing ---

  async #publish(hub: Hub): Promise<void> {
    const rows = this.#sql
      .exec<{ id: number; number: number; body: string }>("SELECT * FROM outbox")
      .toArray();
    for (const row of rows) {
      try {
        await hub.comment(row.number, row.body).catch(gone);
        this.#sql.exec("DELETE FROM outbox WHERE id = ?", row.id);
      } catch (error) {
        this.#log(
          null,
          `Could not comment on #${row.number}: ${(error as Error).message.slice(0, 300)}`,
        );
      }
    }
    // At level 0 nothing was posted, so a later rise must still find these to post.
    if (!mayWrite(hub.level, "comment")) return;
    for (const id of this.#dirty()) {
      // Taken off first: a run that ends while this one is posted must put it back.
      this.#kv.put(
        "dirty",
        this.#dirty().filter((other) => other !== id),
      );
      const item = this.#item(id);
      if (!item) continue;
      try {
        const text = issueStatus(item, this.#children(id));
        await hub.upsertComment(item.number, "status", text).catch(gone);
      } catch (error) {
        this.#touch(item);
        this.#log(id, `Could not update its comment: ${(error as Error).message.slice(0, 300)}`);
      }
    }
  }

  #dirty(): string[] {
    return this.#kv.get<string[]>("dirty") ?? [];
  }
  #say(number: number, body: string): void {
    this.#sql.exec("INSERT INTO outbox (number, body) VALUES (?, ?)", number, body);
  }

  // --- Items ---

  #apply(item: Item, change: Change): void {
    this.#update(item, change);
    if (change.ask?.length) {
      this.#say(item.number, questions(change.ask));
    }
    // A second plan for the same issue must not reuse the first one's names.
    const taken = this.#children(item.id).length;
    const id = (i: number) => `task-${item.number}-${taken + i + 1}`;
    change.tasks?.forEach((task: Task, i) => {
      this.#insert({
        id: id(i),
        kind: "task",
        number: item.number,
        title: task.title,
        state: "ready",
        parent: item.id,
        data: { task, dependsOn: task.dependsOn.map(id), triage: item.data.triage },
      });
    });
  }

  #addIssue(number: number, title: string, author: string, body: string, own: boolean): Item {
    const data: ItemData = {
      body: body.slice(0, 60_000),
      own,
    };
    return this.#insert({
      id: `issue-${number}`,
      kind: "issue",
      number,
      title,
      author,
      state: "new",
      parent: null,
      data,
    });
  }

  async #addPull(hub: Hub, number: number): Promise<Item> {
    const { title, author, body, fork, head } = await hub.pull(number);
    const data: ItemData = {
      body: body.slice(0, 20_000),
      pr: number,
      fork,
      head,
      headAt: this.now(),
    };
    return this.#insert({
      id: `pr-${number}`,
      kind: "pr",
      number,
      title,
      author,
      state: "reviewing",
      parent: null,
      data,
    });
  }

  #insert(
    item: Pick<Item, "id" | "kind" | "number" | "title" | "state" | "parent" | "data"> & {
      author?: string;
    },
  ): Item {
    const now = this.now();
    this.#sql.exec(
      "INSERT OR IGNORE INTO items VALUES (?, ?, ?, ?, ?, ?, ?, '', 0, ?, ?, ?)",
      item.id,
      item.kind,
      item.number,
      item.title,
      item.author ?? "",
      item.state,
      item.parent,
      now,
      now,
      JSON.stringify(item.data),
    );
    this.#log(item.id, `New: ${item.title}`);
    this.#touch(this.#item(item.id)!);
    return this.#item(item.id)!;
  }

  /** Merges a change into an item. An `undefined` value in `data` removes it. */
  #update(
    item: Item,
    change: {
      state?: State;
      note?: string;
      attempts?: number;
      title?: string;
      data?: Partial<ItemData>;
    },
  ): void {
    const old = this.#item(item.id)!;
    const next = { ...old, ...change, data: { ...old.data, ...change.data } };
    if (next.data.head !== old.data.head) next.data.headAt = this.now();
    if (JSON.stringify(next) === JSON.stringify(old)) return;
    this.#sql.exec(
      "UPDATE items SET state = ?, note = ?, attempts = ?, title = ?, data = ?, updatedAt = ? WHERE id = ?",
      next.state,
      next.note.slice(0, 2000),
      next.attempts,
      next.title,
      JSON.stringify(next.data),
      this.now(),
      item.id,
    );
    if (next.state !== old.state)
      this.#log(
        item.id,
        `${old.state} → ${next.state}${next.note ? `: ${next.note.slice(0, 300)}` : ""}`,
      );
    this.#touch(next);
  }

  /** Marks the issue whose status comment shows this item. */
  #touch(item: Item): void {
    const id = item.kind === "issue" ? item.id : item.parent;
    if (id) this.#kv.put("dirty", [...new Set([...this.#dirty(), id])]);
  }

  async #close(item: Item, note: string): Promise<void> {
    for (const each of [item, ...this.#children(item.id)]) {
      // A pull request that is already open is a person's to close.
      if (each.state === "done" || (each !== item && each.data.pr !== undefined)) continue;
      await this.#cancel(each);
      this.#update(each, { state: "done", note });
    }
  }

  #items(where: string, ...values: SqlStorageValue[]): Item[] {
    return this.#sql
      .exec(`SELECT * FROM items WHERE ${where} ORDER BY createdAt, id`, ...values)
      .toArray()
      .map((row) => ({ ...row, data: JSON.parse(row.data as string) }) as unknown as Item);
  }
  #item(id: string): Item | null {
    return this.#items("id = ?", id)[0] ?? null;
  }
  #children(id: string): Item[] {
    return this.#items("parent = ?", id);
  }
  /** The item a comment on `number` is about: a pull request's own item before its issue's. */
  #byNumber(number: number): Item | null {
    return (
      this.#items("kind != 'issue' AND json_extract(data, '$.pr') = ?", number)[0] ??
      this.#items("kind = 'issue' AND number = ?", number)[0] ??
      null
    );
  }
  #runs(where: string, ...values: SqlStorageValue[]): Run[] {
    return this.#sql
      .exec(`SELECT * FROM runs WHERE ${where} ORDER BY startedAt DESC`, ...values)
      .toArray() as unknown as Run[];
  }
  #running(item: string): boolean {
    return this.#runs("item = ? AND status = 'running' AND agent != 'captain'", item).length > 0;
  }
  #one<T extends Record<string, SqlStorageValue>>(query: string, ...values: SqlStorageValue[]): T {
    return this.#sql.exec<T>(query, ...values).one();
  }
  #spentToday(): number {
    const today = new Date(this.now()).setUTCHours(0, 0, 0, 0);
    return this.#one<{ sum: number }>(
      "SELECT coalesce(sum(costUsd), 0) sum FROM runs WHERE startedAt >= ?",
      today,
    ).sum;
  }

  #log(item: string | null, text: string): void {
    this.#sql.exec("INSERT INTO events VALUES (?, ?, ?)", this.now(), item, text);
    console.log(JSON.stringify({ repo: this.#name, item, event: text }));
  }
  #prune(): void {
    const old = this.now() - 90 * DAY;
    this.#sql.exec("DELETE FROM events WHERE at < ?", old);
    this.#sql.exec("DELETE FROM seen WHERE at < ?", old);
    this.#sql.exec("DELETE FROM runs WHERE startedAt < ? AND status != 'running'", old);
  }

  // --- The website ---

  settings(): Settings {
    return readSettings(this.#kv.get("settings"));
  }

  saveSettings(input: unknown, by: string): string | null {
    const parsed = settingsSchema.safeParse(input);
    if (!parsed.success) return parsed.error.issues.map((issue) => issue.message).join(". ");
    this.#kv.put("settings", parsed.data);
    this.#log(null, `Settings saved by ${by}: ${JSON.stringify(parsed.data)}`);
    return null;
  }

  overview(): Overview {
    return {
      repo: this.#name,
      settings: this.settings(),
      items: this.#items("state != 'done' OR updatedAt > ?", this.now() - 7 * DAY).reverse(),
      runs: this.#runs("startedAt > ?", this.now() - 7 * DAY)
        .slice(0, 50)
        .map((run) => ({ ...run, outcome: "" })),
      events: this.#sql
        .exec<{ at: number; item: string | null; text: string }>(
          "SELECT * FROM events ORDER BY at DESC, rowid DESC LIMIT 50",
        )
        .toArray(),
      spentToday: this.#spentToday(),
      problem: this.#kv.get<string>("problem") ?? "",
      snapshotAt: this.#kv.get<Snapshot>("snapshot")?.at ?? null,
      score: this.#score(),
    };
  }

  #score(): Score {
    const since = this.now() - 30 * DAY;
    const tasks = this.#items("kind = 'task' AND updatedAt > ?", since).filter(
      (item) => !item.data.reverts,
    );
    const merged = tasks.filter((item) => item.data.mergeSha !== undefined);
    const reverted = this.#items("id LIKE 'revert-%' AND createdAt > ?", since).length;
    const cost = this.#one<{ sum: number }>(
      "SELECT coalesce(sum(costUsd), 0) sum FROM runs WHERE startedAt > ?",
      since,
    ).sum;
    return {
      merged: merged.length,
      alone: merged.filter((item) => item.data.autoMerged && !item.data.foreign).length,
      reverted,
      sent: tasks.filter((item) => item.state === "needs-human").length,
      costPerMerge: merged.length > 0 ? cost / merged.length : null,
    };
  }

  detail(
    id: string,
  ): { item: Item; children: Item[]; runs: Run[]; events: Overview["events"] } | null {
    const item = this.#item(id);
    if (!item) return null;
    const events = this.#sql
      .exec<{ at: number; item: string | null; text: string }>(
        "SELECT * FROM events WHERE item = ? ORDER BY at DESC, rowid DESC LIMIT 200",
        id,
      )
      .toArray();
    return { item, children: this.#children(id), runs: this.#runs("item = ?", id), events };
  }

  run(id: string): Run | null {
    return this.#runs("id = ?", id)[0] ?? null;
  }
}

/** Ignores what was deleted since it was read. Anything else is tried again. */
function gone(error: unknown): void {
  if (![404, 410].includes((error as { status?: number }).status ?? 0)) throw error;
}

/** Where `/retry` picks a stopped item up. */
export function resume(item: Item, started: boolean): State {
  const { data } = item;
  if (item.kind === "pr") return "reviewing";
  if (item.kind === "task") return data.pr !== undefined ? "verifying" : "ready";
  if (started) return "tracking";
  return data.triage?.size === "several-tasks" ? "planning" : "new";
}

async function digest(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
