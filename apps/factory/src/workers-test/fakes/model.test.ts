/**
 * The fake model's self-check: the real model path (`SandboxAgent.getModel()`, which builds its
 * model with `createAI` from the Worker's AI Gateway account and token) streams a scripted answer
 * out of the fake, from inside the agent's Durable Object.
 */
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { streamText } from "ai";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { GLM_5_3 } from "../../model.ts";
import type { PlanAgent } from "../../plan/agent.ts";
import { fakeModel } from "./model.ts";
import { reset, setupFakes, teardownFakes } from "./runs.ts";

function planAgent(name: string): DurableObjectStub<PlanAgent> {
  const namespace = env.PLAN_AGENT as DurableObjectNamespace<PlanAgent>;
  return namespace.getByName(name);
}

describe("the fake model", () => {
  beforeAll(setupFakes);
  afterAll(teardownFakes);
  beforeEach(() => {
    reset();
  });

  it("streams a scripted answer through getModel() from a Durable Object", async () => {
    fakeModel().answer({ text: "Hello from the fake model." });

    const text = await runInDurableObject(planAgent("fake-model"), async (instance) => {
      const result = streamText({ model: instance.getModel(), prompt: "Say hello" });
      return await result.text;
    });

    expect(text).toBe("Hello from the fake model.");
    const call = fakeModel().requests[0];
    expect(call?.model).toBe(GLM_5_3);
    expect(call?.url).toBe(
      "https://api.cloudflare.com/client/v4/accounts/test-ai-gateway-account-id/ai/run/" + GLM_5_3,
    );
    expect(call?.lastUserText).toBe("Say hello");
  });
});

describe("the fake model, scripted per turn", () => {
  beforeAll(setupFakes);
  afterAll(teardownFakes);
  beforeEach(() => {
    reset();
  });

  it("answers by what the turn asks, and calls the tool it was told to", async () => {
    fakeModel().answer(
      { when: "first", text: "The first answer." },
      { when: "second", toolCalls: [{ name: "report", args: { ok: true } }] },
    );

    const turns = await runInDurableObject(planAgent("fake-model-turns"), async (instance) => {
      const model = instance.getModel();
      const first = streamText({ model, prompt: "the first question" });
      const second = streamText({ model, prompt: "the second question" });
      return {
        first: await first.text,
        toolCalls: (await second.toolCalls).map((call) => call.toolName),
      };
    });

    expect(turns.first).toBe("The first answer.");
    expect(turns.toolCalls).toEqual(["report"]);
    expect(fakeModel().models).toEqual([GLM_5_3, GLM_5_3]);
  });
});
