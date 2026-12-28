/** The one Workflow: every agent's run, stage by stage. See `agent.ts`. */
import { ThinkWorkflow, type ThinkWorkflowStep } from "@cloudflare/think/workflows";
import type { AgentWorkflowEvent } from "agents/workflows";
import { agentFor } from "../agents/index.ts";
import { TURNS, type RunParams } from "./agent.ts";
import type { Outcome } from "./reconcile.ts";
import type { Runner } from "./runner.ts";
import type { StageStub } from "./stubs.ts";
import { interrupted, turn } from "./turn.ts";

export type Start = Pick<RunParams, "agent" | "id">;

/** A stage may run a repository's whole check, so its limit is generous and its retries few. */
const STAGE = { retries: { limit: 1, delay: "20 seconds" }, timeout: "3 hours" } as const;
const FINISH = {
  retries: { limit: 8, delay: "10 seconds", backoff: "exponential" },
  timeout: "5 minutes",
} as const;

export class RunWorkflow extends ThinkWorkflow<Runner, Start, unknown, Env> {
  override async run(event: AgentWorkflowEvent<Start>, step: ThinkWorkflowStep): Promise<void> {
    const agent = this.agent as unknown as StageStub;
    let outcome: Outcome | null = null;
    let problem = "";
    try {
      outcome = await this.#stages(event.payload, step);
    } catch (error) {
      if (interrupted(error)) throw error;
      problem = error instanceof Error ? error.message : String(error);
    }
    await step.do("finish", FINISH, async () => {
      await agent.finish(outcome, problem.slice(0, 2000));
    });
  }

  async #stages({ agent: name }: Start, step: ThinkWorkflowStep): Promise<Outcome> {
    const agent = this.agent as unknown as StageStub;
    const def = agentFor(name);
    await step.do("prepare", STAGE, async () => {
      await agent.prepare();
    });
    const gate = await step.do("gate", STAGE, () => agent.gate());
    let report = gate.report;
    if (report === null) {
      let prompt = gate.prompt;
      for (let round = 0; ; round++) {
        report = await turn(step, agent, `think-${round}`, {
          prompt,
          output: def.output,
          minutes: def.minutes,
        });
        const last = round === TURNS - 1;
        const found = report;
        const problem = await step.do(`check-${round}`, STAGE, () =>
          agent.check(found, round, last),
        );
        if (problem === null) break;
        if (last) {
          if (def.giveUp) return def.giveUp(problem);
          throw new Error(`The report still failed its check: ${problem}`);
        }
        prompt = problem;
      }
    }
    const final = report;
    return await step.do("act", STAGE, () => agent.act(final));
  }
}
