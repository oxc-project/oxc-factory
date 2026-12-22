import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { ThinkPromptOptions, ThinkWorkflowStep } from "@cloudflare/think/workflows";
import { z } from "zod";
import { rejectedStep, trackSteps } from "./plan/track-steps.ts";
import { promptTurn } from "./turn-prompt.ts";

const reportSchema = z.object({ ok: z.boolean() });

/** One turn's options: the helper passes everything but `cancelOnTimeout` on unchanged. */
const OPTIONS: ThinkPromptOptions<typeof reportSchema> = {
  prompt: "do the turn",
  output: reportSchema,
  timeout: "60 minutes",
};

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** The clock the helper reads, moved by a test instead of waiting. */
const clock = { now: 1_000_000 };

beforeEach(() => {
  clock.now = 1_000_000;
  vi.spyOn(Date, "now").mockImplementation(() => clock.now);
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** The error Think's prompt throws for any failed wait, named as `_waitForPromptEvent()` names it. */
function timeoutError(submissionId = "sub-1") {
  return Object.assign(new Error("Timed out waiting for Think prompt"), {
    name: "ThinkPromptTimeoutError",
    submissionId,
  });
}

/** One `do` the fake step ran: a replay's cached one is not here. */
interface RanStep {
  name: string;
  config: unknown;
}

/** One `prompt` call: its name, its options, and the step it was called on. */
interface PromptCall {
  name: string;
  options: Record<string, unknown>;
  self: unknown;
}

interface Harness {
  step: ThinkWorkflowStep;
  ran: RanStep[];
  prompts: PromptCall[];
}

/**
 * A step as a Workflow gives the helper: `do` caches its result by name, as the engine does, so a
 * replay reads the cached one and never runs the callback again; `prompt` answers with the test's
 * own turn. `fails` names the steps whose `do` throws, as a step that gave up does.
 */
function harness(options: {
  prompt: (name: string, promptOptions: Record<string, unknown>) => Promise<unknown>;
  fails?: (name: string) => boolean;
}): Harness {
  const cached = new Map<string, unknown>();
  const ran: RanStep[] = [];
  const prompts: PromptCall[] = [];
  const step = {
    async do(name: string, ...rest: unknown[]): Promise<unknown> {
      if (cached.has(name)) return cached.get(name);
      const config = rest.length > 1 ? rest[0] : undefined;
      const callback = rest.at(-1) as () => Promise<unknown>;
      ran.push({ name, config });
      if (options.fails?.(name)) throw new Error(`${name} failed`);
      const value = await callback();
      cached.set(name, value);
      return value;
    },
    async prompt(name: string, promptOptions: Record<string, unknown>): Promise<unknown> {
      prompts.push({ name, options: promptOptions, self: this });
      return options.prompt(name, promptOptions);
    },
  };
  return { step: step as unknown as ThinkWorkflowStep, ran, prompts };
}

/** The agent the helper stops a turn through, recording every cancel. */
function fakeAgent() {
  const cancelled: { submissionId: string; reason: unknown }[] = [];
  return {
    cancelled,
    cancelSubmission: async (submissionId: string, reason?: unknown) => {
      cancelled.push({ submissionId, reason });
      return {};
    },
  };
}

describe("promptTurn", () => {
  it("leaves a turn alone when its wait fails early, even with every later step broken", async () => {
    const error = timeoutError();
    const fake = harness({
      prompt: async () => {
        throw error;
      },
      fails: (name) => name !== "plan-turn-start",
    });
    const agent = fakeAgent();
    await expect(promptTurn(fake.step, agent, "plan", OPTIONS)).rejects.toBe(error);
    expect(fake.ran.map((call) => call.name)).toEqual(["plan-turn-start"]);
    expect(agent.cancelled).toEqual([]);
  });

  it("runs no cancel step and passes the turn's options on when the wait fails early", async () => {
    const error = timeoutError();
    const fake = harness({
      prompt: async () => {
        throw error;
      },
    });
    const agent = fakeAgent();
    await expect(promptTurn(fake.step, agent, "plan", OPTIONS)).rejects.toBe(error);
    expect(fake.prompts.map((call) => call.name)).toEqual(["plan"]);
    expect(fake.prompts[0]?.options).toMatchObject({
      prompt: "do the turn",
      output: reportSchema,
      timeout: "60 minutes",
      cancelOnTimeout: false,
    });
    // The prompt is called on the step it was given, never as a function taken from it.
    expect(fake.prompts[0]?.self).toBe(fake.step);
    expect(fake.ran.map((call) => call.name)).toEqual(["plan-turn-start"]);
    expect(agent.cancelled).toEqual([]);
  });

  it("cancels the turn once at its limit, in its own step, and rethrows the same error", async () => {
    const error = timeoutError();
    const fake = harness({
      prompt: async () => {
        clock.now += HOUR_MS;
        throw error;
      },
    });
    const agent = fakeAgent();
    await expect(promptTurn(fake.step, agent, "plan", OPTIONS)).rejects.toBe(error);
    expect(fake.ran).toEqual([
      { name: "plan-turn-start", config: undefined },
      {
        name: "plan-turn-cancel",
        config: {
          retries: { limit: 2, delay: "5 seconds", backoff: "constant" },
          timeout: "2 minutes",
        },
      },
    ]);
    expect(agent.cancelled).toEqual([
      { submissionId: "sub-1", reason: "Workflow prompt wait timed out" },
    ]);
  });

  it("reads the start from the step's cache, so a replay past the limit still cancels", async () => {
    const error = timeoutError();
    const fake = harness({
      prompt: async () => {
        throw error;
      },
    });
    const agent = fakeAgent();
    // A wait that fails at once, while the turn is working normally: the turn keeps going.
    await expect(promptTurn(fake.step, agent, "plan", OPTIONS)).rejects.toBe(error);
    expect(agent.cancelled).toEqual([]);
    // The engine restarted after the turn's limit and replayed the helper: the cached start is
    // still the turn's own, so this wait is the real timeout. A plain `Date.now()` read at the
    // top of the replay would hold the restart's time, and no cancel would ever come.
    clock.now += HOUR_MS;
    await expect(promptTurn(fake.step, agent, "plan", OPTIONS)).rejects.toBe(error);
    expect(fake.ran.map((call) => call.name)).toEqual(["plan-turn-start", "plan-turn-cancel"]);
    expect(agent.cancelled).toEqual([
      { submissionId: "sub-1", reason: "Workflow prompt wait timed out" },
    ]);
  });

  it("throws the turn's own error when the cancel step itself fails", async () => {
    const error = timeoutError();
    const fake = harness({
      prompt: async () => {
        clock.now += HOUR_MS;
        throw error;
      },
      fails: (name) => name === "plan-turn-cancel",
    });
    const agent = fakeAgent();
    await expect(promptTurn(fake.step, agent, "plan", OPTIONS)).rejects.toBe(error);
    expect(fake.ran.map((call) => call.name)).toEqual(["plan-turn-start", "plan-turn-cancel"]);
    expect(agent.cancelled).toEqual([]);
  });

  it("cancels only a prompt's timeout, not another failure past the limit", async () => {
    const error = Object.assign(new Error("Think prompt returned invalid structured output"), {
      name: "ThinkPromptValidationError",
      submissionId: "sub-1",
    });
    const fake = harness({
      prompt: async () => {
        clock.now += HOUR_MS;
        throw error;
      },
    });
    const agent = fakeAgent();
    await expect(promptTurn(fake.step, agent, "plan", OPTIONS)).rejects.toBe(error);
    expect(fake.ran.map((call) => call.name)).toEqual(["plan-turn-start"]);
    expect(agent.cancelled).toEqual([]);
  });

  it("reads both timeout forms", async () => {
    for (const timeout of ["60 minutes", 3_600_000]) {
      clock.now = 1_000_000;
      const error = timeoutError();
      const fake = harness({
        prompt: async () => {
          clock.now += HOUR_MS;
          throw error;
        },
      });
      const agent = fakeAgent();
      const options = { ...OPTIONS, timeout } as ThinkPromptOptions<typeof reportSchema>;
      await expect(promptTurn(fake.step, agent, "plan", options)).rejects.toBe(error);
      expect(fake.ran.map((call) => call.name)).toEqual(["plan-turn-start", "plan-turn-cancel"]);
      expect(agent.cancelled).toHaveLength(1);
    }
  });

  it("throws before the prompt on a timeout form it does not read", async () => {
    // A form the type allows and the helper does not: it could not compare the wait with it.
    for (const timeout of ["1 week", "2 years", "1 month", "60 minutes 30 seconds", undefined]) {
      const fake = harness({ prompt: async () => ({ ok: true }) });
      const agent = fakeAgent();
      const options = { ...OPTIONS, timeout } as unknown as ThinkPromptOptions<typeof reportSchema>;
      await expect(promptTurn(fake.step, agent, "plan", options)).rejects.toThrow(
        /is not a number of milliseconds/,
      );
      // The turn's start is recorded first, and the prompt never runs.
      expect(fake.ran.map((call) => call.name)).toEqual(["plan-turn-start"]);
      expect(fake.prompts).toEqual([]);
      expect(agent.cancelled).toEqual([]);
    }
  });

  it("calls the prompt on the step it is given, so a tracked step sees the turn fail", async () => {
    const error = timeoutError();
    const fake = harness({
      prompt: async () => {
        clock.now += HOUR_MS;
        throw error;
      },
    });
    const rejections = new Map<unknown, string>();
    const tracked = trackSteps(
      fake.step,
      (name, thrown) => rejections.set(thrown, name),
      () => {},
    );
    const agent = fakeAgent();
    await expect(promptTurn(tracked, agent, "plan", OPTIONS)).rejects.toBe(error);
    expect(rejectedStep(rejections, error)).toBe("plan");
    expect(agent.cancelled).toHaveLength(1);
  });
});
