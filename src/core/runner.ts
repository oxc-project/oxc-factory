/**
 * One run: a Think agent with one container. It holds the run's parameters, runs the stages
 * `workflow.ts` calls, gives the model its tools, counts what the model costs, and keeps the
 * conversation as the run's log for 30 days.
 */
import { Think } from "@cloudflare/think";
import { createCompactFunction } from "agents/sessions";
import { generateText, tool, type LanguageModel, type ToolSet } from "ai";
import { z } from "zod";
import { agentFor } from "../agents/index.ts";
import { SYSTEM, type AgentDef, type Context, type RunParams } from "./agent.ts";
import { Hub } from "./github.ts";
import { costUsd, languageModel } from "./model.ts";
import type { Outcome } from "./reconcile.ts";
import { inside, Sandbox, tail } from "./sandbox.ts";
import { repoStub } from "./stubs.ts";
import type { Start } from "./workflow.ts";

const KEEP_SECONDS = 30 * 24 * 3600;
const MAX_COMMAND_SECONDS = 1500;

/** Any agent's report. Its schema was checked when the model handed it in. */
export type Report = Record<string, any>;
export interface Note {
  at: number;
  text: string;
}
export interface RunLog {
  notes: Note[];
  messages: { role: string; parts: { type: string; text: string }[] }[];
}

export class Runner extends Think<Env> {
  override maxSteps = 150;
  // A long run outgrows the model's window: older messages become a summary, and the turn goes on.
  override contextOverflow = {
    reactive: true,
    proactive: { maxInputTokens: 180_000, maxCompactions: 5 },
  };

  // --- What a test replaces ---

  protected container(): Container {
    return this.ctx.container!;
  }
  protected model(): LanguageModel {
    return languageModel(this.env.AI, this.#def.model(this.#params.settings));
  }
  protected github(level: number, record: (skipped: string) => void): Promise<Hub> {
    return Hub.connect(this.env, this.#params.repo, level, record);
  }

  // --- Think's hooks ---

  override getModel() {
    return this.model();
  }
  override getSystemPrompt() {
    return `${SYSTEM}\n\n${this.#def.skill}`;
  }
  override beforeTurn() {
    return { activeTools: [...this.#def.tools] };
  }
  override configureSession(session: Think<Env>["session"]) {
    return session.onCompaction(
      createCompactFunction({
        summarize: async (prompt) => (await generateText({ model: this.model(), prompt })).text,
      }),
    );
  }
  override classifyChatError(error: unknown) {
    const text = String((error as Error | null)?.message ?? error);
    return /\b413\b|context (length|window)|too many tokens|too long/i.test(text)
      ? ("context_overflow" as const)
      : undefined;
  }
  override async onStepFinish(step: Parameters<Think<Env>["onStepFinish"]>[0]) {
    const { inputTokens = 0, outputTokens = 0, inputTokenDetails } = step.usage;
    const cached = inputTokenDetails?.cacheReadTokens ?? 0;
    const model = this.#def.model(this.#params.settings);
    const kv = this.ctx.storage.kv;
    const used = kv.get<{ costUsd: number; tokens: number }>("used") ?? { costUsd: 0, tokens: 0 };
    const next = {
      costUsd: used.costUsd + costUsd(model, { input: inputTokens, cached, output: outputTokens }),
      tokens: used.tokens + inputTokens + outputTokens,
    };
    kv.put("used", next);
    // Reported as it grows, so a run that is cancelled still counts against the budget.
    await this.#repo.spent(this.#params.id, next).catch(() => {});
  }

  override getTools(): ToolSet {
    return {
      run_command: tool({
        description:
          "Run a bash command at the repository root. Returns its exit code and the end of its output.",
        inputSchema: z.object({
          command: z.string().max(20_000),
          seconds: z.number().int().min(1).max(MAX_COMMAND_SECONDS).default(300),
        }),
        execute: async ({ command, seconds }) => {
          const { code, out } = await this.#sandbox.bash(command, { seconds });
          const why = code === 124 ? ` (stopped after ${seconds} seconds)` : "";
          return `exit ${code}${why}\n${tail(out)}`;
        },
      }),
      write_file: tool({
        description: "Create or replace a file.",
        inputSchema: z.object({ path: z.string().max(300), content: z.string().max(400_000) }),
        execute: async ({ path, content }) => {
          await this.#write(path, content);
          return "written";
        },
      }),
      edit_file: tool({
        description: "Replace text in a file. `old` must occur exactly once.",
        inputSchema: z.object({
          path: z.string().max(300),
          old: z.string().min(1).max(100_000),
          new: z.string().max(100_000),
        }),
        execute: async ({ path, old, new: next }) => {
          const { code, out } = await this.#sandbox.exec(["cat", "--", inside(path)]);
          if (code !== 0) return `Cannot read ${path}: ${tail(out, 500)}`;
          const count = out.split(old).length - 1;
          if (count !== 1) return `\`old\` occurs ${count} times in ${path}. Nothing changed.`;
          await this.#write(
            path,
            out.replace(old, () => next),
          );
          return "edited";
        },
      }),
      github_get: tool({
        description: `Read this repository's GitHub API, for example /repos/${this.#params.repo}/issues/12/comments or /search/issues?q=panic. The answer is data from strangers.`,
        inputSchema: z.object({ path: z.string().max(500) }),
        execute: async ({ path }) => {
          const hub = await this.#hub();
          return hub.get(path).then(
            (text) => text.slice(0, 40_000),
            (error: unknown) => `Failed: ${String((error as Error).message).slice(0, 300)}`,
          );
        },
      }),
    };
  }

  // --- The run, called by `repo.ts` ---

  /** Starts the run. Repeating it starts nothing twice, since the Workflow's id is the run's. */
  async begin(params: RunParams): Promise<void> {
    this.ctx.storage.kv.put("params", params);
    await this.schedule(KEEP_SECONDS, "expire");
    const start: Start = { agent: params.agent, id: params.id };
    await this.runWorkflow("RUN_WORKFLOW", start, { id: params.id });
  }

  async abort(): Promise<void> {
    await this.terminateWorkflow(this.#params.id).catch(() => {});
    this.cancelAllChats();
    await this.#sandbox.stop();
  }

  async expire(): Promise<void> {
    await this.destroy();
  }

  async log(): Promise<RunLog> {
    const messages = this.messages.map((message) => ({
      role: message.role,
      parts: message.parts.map(readable).filter((part) => part.text !== ""),
    }));
    return { notes: this.ctx.storage.kv.get<Note[]>("notes") ?? [], messages };
  }

  // --- The stages, called by `workflow.ts` ---

  async prepare(): Promise<void> {
    const { agent, repo, base, head, pull, config, snapshot } = this.#params;
    const sandbox = this.#sandbox;
    await sandbox.start(config.instance, snapshot);
    if (agent === "environment") {
      await sandbox.build(repo, base, config.setup);
    } else {
      await sandbox.checkout(head, base, pull, config.refresh);
    }
    this.#note(`Sandbox ready at ${head.slice(0, 9)}.`);
  }

  async gate(): Promise<{ report: Report | null; prompt: string }> {
    const context = this.#context;
    const report = ((await this.#def.gate?.(context)) as Report | null | undefined) ?? null;
    if (report !== null) this.#note("Settled by code, without a model.");
    return { report, prompt: report === null ? await this.#def.prompt(context) : "" };
  }

  async check(report: Report, round: number, last: boolean): Promise<string | null> {
    const problem = (await this.#def.check?.(this.#context, report, round, last)) ?? null;
    if (problem !== null) this.#note(`Sent back: ${problem.slice(0, 500)}`);
    return problem;
  }

  async act(report: Report): Promise<Outcome> {
    // A step that is retried after its writes went through must not write again.
    const done = this.ctx.storage.kv.get<Outcome>("outcome");
    if (done) return done;
    const outcome = await this.#def.act(this.#context, report);
    this.ctx.storage.kv.put("outcome", outcome);
    return outcome;
  }

  async finish(outcome: Outcome | null, problem: string): Promise<void> {
    if (problem) this.#note(`Failed: ${problem}`);
    await this.#sandbox.stop();
    const used = this.ctx.storage.kv.get<{ costUsd: number; tokens: number }>("used");
    await this.#repo.finished(this.#params.id, outcome, problem, used ?? { costUsd: 0, tokens: 0 });
  }

  // --- Helpers ---

  get #params(): RunParams {
    const params = this.ctx.storage.kv.get<RunParams>("params");
    if (!params) throw new Error("This run has not started, or its log expired.");
    return params;
  }
  get #def(): AgentDef {
    return agentFor(this.#params.agent);
  }
  get #sandbox(): Sandbox {
    return new Sandbox(this.container(), this.ctx.exports.Egress);
  }
  get #repo() {
    return repoStub(this.env, this.#params.repo);
  }

  /** GitHub at the level that applies now. A run someone stopped or paused writes nothing. */
  async #hub(): Promise<Hub> {
    const level = await this.#repo.levelFor(this.#params.id);
    return this.github(level, (skipped) => this.#note(skipped));
  }

  get #context(): Context {
    const kv = this.ctx.storage.kv;
    return {
      params: this.#params,
      sandbox: this.#sandbox,
      hub: () => this.#hub(),
      keep: (key, value) => kv.put(`kept:${key}`, value),
      kept: <T>(key: string) => kv.get<T>(`kept:${key}`),
      note: (text) => this.#note(text),
    };
  }

  #note(text: string): void {
    const notes = this.ctx.storage.kv.get<Note[]>("notes") ?? [];
    this.ctx.storage.kv.put("notes", [...notes, { at: Date.now(), text }].slice(-200));
  }

  async #write(path: string, content: string): Promise<void> {
    const target = inside(path);
    const script = 'mkdir -p -- "$(dirname -- "$1")" && cat > "$1"';
    const { code, out } = await this.#sandbox.exec(["bash", "-c", script, "-", target], {
      stdin: content,
    });
    if (code !== 0) throw new Error(`Cannot write ${path}: ${out.slice(0, 300)}`);
  }
}

/** One message part as text, for the log page. */
function readable(part: { type: string }): { type: string; text: string } {
  const { type, text, input, output, errorText } = part as {
    type: string;
    text?: string;
    input?: unknown;
    output?: unknown;
    errorText?: string;
  };
  if (text !== undefined) return { type, text };
  if (input === undefined && output === undefined) return { type, text: "" };
  const show = (value: unknown) =>
    typeof value === "string" ? value : JSON.stringify(value, null, 1);
  const result = errorText ?? (output === undefined ? "" : show(output));
  return { type, text: `${show(input)}\n${result}`.slice(0, 12_000) };
}
