/**
 * The fake model's self-check: the real model path (`SandboxAgent.getModel()`, which builds its
 * model with `createAI` from the Worker's AI Gateway account and token) streams a scripted answer
 * out of the fake, from inside the agent's Durable Object.
 */
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { generateText, streamText } from "ai";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { DEEPSEEK_V4_1_FLASH, GLM_5_3 } from "../../model.ts";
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

  it("answers with the HTTP error it was scripted with", async () => {
    // Workers AI's 413 for a prompt past the model's window, for the primary and the fallback.
    fakeModel().answer(
      { errorStatus: 413, errorMessage: "Prompt is too long" },
      { errorStatus: 413 },
    );

    const failure = await runInDurableObject(planAgent("fake-model-error"), async (instance) => {
      try {
        await generateText({ model: instance.getModel(), prompt: "a huge prompt" });
        return null;
      } catch (error) {
        const { name, status } = error as { name?: string; status?: number };
        return { name, status };
      }
    });

    // The provider's fallback chain reports the status it last saw, which is what
    // `classifyTurnError()` reads as a context overflow.
    expect(failure).toEqual({ name: "CloudflareAIError", status: 413 });
    expect(fakeModel().models).toEqual([GLM_5_3, DEEPSEEK_V4_1_FLASH]);
  });
});
