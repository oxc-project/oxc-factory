import { Agent } from "agents";
import { createAI } from "agents/models/ai-sdk";
import { generateText, stepCountIs, tool } from "ai";
import { defineDurableObject } from "void/durable";
import { getSandbox } from "void/sandbox";
import { z } from "zod";

/** The bindings the spike reads, beside the ones Void declares. */
export type SpikeEnv = Cloudflare.Env & {
  AI: Ai;
  SPIKE_AGENT: DurableObjectNamespace<SpikeAgent>;
};

/**
 * The spike's agent: checks, from inside an Agents SDK Durable Object as the factory's agents run,
 * that the Void platform gives it a sandbox, its models with tool calls, and a Workflow.
 */
export class SpikeAgent extends Agent<SpikeEnv> {
  /** Starts a sandbox, runs what a build runs first, and returns what it printed. */
  async probeSandbox(): Promise<unknown> {
    const started = Date.now();
    const sandbox = await getSandbox(`spike-${this.name}`, {
      enableInternet: true,
      inactivityTimeoutMs: 120_000,
    });
    const process = await sandbox.exec(
      [
        "sh",
        "-c",
        "uname -a; id; nproc; free -m | head -2; df -h / | tail -1; git --version; node --version;" +
          " curl -sS -o /dev/null -w 'npm registry: %{http_code}\\n' https://registry.npmjs.org/;" +
          " git ls-remote https://github.com/oxc-project/oxc-factory HEAD",
      ],
      { cwd: "/", env: { SPIKE: "1" } },
    );
    const output = await process.output();
    const decoder = new TextDecoder();
    return {
      ms: Date.now() - started,
      exitCode: output.exitCode,
      stdout: decoder.decode(output.stdout),
      stderr: decoder.decode(output.stderr),
      constructorName: this.constructor.name,
    };
  }

  /** One model turn that must call a tool, through the `AI` binding the factory's turns use. */
  async probeModel(model: string): Promise<unknown> {
    const started = Date.now();
    let called: unknown;
    const result = await generateText({
      model: createAI({ binding: this.env.AI })(model as never),
      prompt: "Call the report tool with the number 42. Do not answer in text.",
      tools: {
        report: tool({
          description: "Report a number.",
          inputSchema: z.object({ value: z.number() }),
          execute: async (input) => {
            called = input;
            return "ok";
          },
        }),
      },
      toolChoice: "required",
      stopWhen: stepCountIs(1),
    });
    return {
      ms: Date.now() - started,
      model,
      called,
      finishReason: result.finishReason,
      usage: result.usage,
    };
  }

  /** Starts the spike Workflow, which calls back into this agent. */
  async probeWorkflow(): Promise<unknown> {
    const id = await this.runWorkflow("WORKFLOW_SPIKE", { at: Date.now() });
    return { id };
  }

  /** What the Workflow calls back with `this.agent`. */
  async pong(at: number): Promise<number> {
    await this.ctx.storage.put("pong", { at, back: Date.now() });
    return Date.now() - at;
  }

  async lastPong(): Promise<unknown> {
    return (await this.ctx.storage.get("pong")) ?? null;
  }
}

export const Spike = defineDurableObject({ name: "spike-agent", class: SpikeAgent });
export default Spike;
