import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { ThinkPromptOptions, ThinkWorkflowStep } from "@cloudflare/think/workflows";
import { z } from "zod";
import { promptReportAgain, REPORT_ASKS, type ReportAsks } from "./report-again.ts";
import type { TurnFailure } from "./turn-error.ts";

const reportSchema = z.object({
  status: z.enum(["draft", "done"]),
  summary: z.string(),
});

type Report = z.infer<typeof reportSchema>;

/** A report the schema takes. */
const GOOD: Report = { status: "done", summary: "it works" };

/** One turn's options: the base turn's limit is the caller's, an ask's is the helper's. */
const OPTIONS: ThinkPromptOptions<typeof reportSchema> = {
  prompt: "write the report",
  output: reportSchema,
  timeout: "60 minutes",
};

/** The run the turns belong to, which the warning names. */
const RUN_ID = "run-1";

/** The entries `console.warn` got, as the factory logs them. */
let warnings: Record<string, unknown>[] = [];

beforeEach(() => {
  warnings = [];
  vi.spyOn(console, "warn").mockImplementation((entry?: unknown) => {
    warnings.push(entry as Record<string, unknown>);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * The error Think's prompt throws for a report its schema refuses: its `cause` is the Zod error,
 * and the refused report holds a value the schema does not allow (`status: "later"`).
 */
function invalidReport(submissionId = "sub-1") {
  const parsed = reportSchema.safeParse({ status: "later", summary: "it works" });
  if (parsed.success) throw new Error("the sample report must not parse");
  return Object.assign(new Error("Think prompt returned invalid structured output"), {
    name: "ThinkPromptValidationError",
    submissionId,
    cause: parsed.error,
  });
}

/** The error Think's prompt throws for a turn that ended without calling the report tool. */
function noReport(submissionId = "sub-1") {
  return Object.assign(new Error("Model ended the turn without calling the report tool"), {
    name: "ThinkPromptError",
    submissionId,
  });
}

/** One `prompt` call: its name, its options. */
interface PromptCall {
  name: string;
  options: Record<string, unknown>;
}

interface Harness {
  step: ThinkWorkflowStep;
  /** Every step that ran, by name, and each step's start and end in `events`. */
  ran: string[];
  /** The order of steps and the marks the test adds to it. */
  events: string[];
  prompts: PromptCall[];
}

/**
 * A step as a Workflow gives the helper: `do` caches its result by name, as the engine does, so a
 * replay reads the cached one and never runs the callback again; `prompt` answers with the test's
 * own turn, and throws the error the answer throws.
 */
function harness(answer: (name: string) => unknown, events: string[] = []): Harness {
  const cached = new Map<string, unknown>();
  const ran: string[] = [];
  const prompts: PromptCall[] = [];
  const step = {
    async do(name: string, ...rest: unknown[]): Promise<unknown> {
      if (cached.has(name)) return cached.get(name);
      ran.push(name);
      events.push(`step ${name} start`);
      const callback = rest.at(-1) as () => Promise<unknown>;
      const value = await callback();
      cached.set(name, value);
      events.push(`step ${name} end`);
      return value;
    },
    async prompt(name: string, options: Record<string, unknown>): Promise<unknown> {
      prompts.push({ name, options });
      return answer(name);
    },
  };
  return { step: step as unknown as ThinkWorkflowStep, ran, events, prompts };
}

/** A recorded failure, or a record the agent cannot read. */
type Recorded = TurnFailure | null | "unreadable";

/**
 * The agent the helper reads its turns back from, recording every submission it read; a record of
 * `"unreadable"` makes the read fail, as a storage error does.
 */
function fakeAgent(records: Record<string, Recorded> = {}, events: string[] = []) {
  const read: string[] = [];
  return {
    read,
    cancelSubmission: async () => ({}),
    turnFailure: async (submissionId: string): Promise<TurnFailure | null> => {
      read.push(submissionId);
      events.push("turnFailure");
      const record = records[submissionId] ?? null;
      if (record === "unreadable") throw new Error("the record could not be read");
      return record;
    },
  };
}

/** Whether `run` appears in `events` in order and one after another. */
function hasRun(events: string[], run: string[]): boolean {
  return events.some((_, index) => run.every((event, offset) => events[index + offset] === event));
}

/** The turns the helper ran, by their `prompt` step names: a base turn's, then its asks'. */
function turnNames(fake: Harness): string[] {
  return fake.prompts.map((call) => call.name);
}

describe("promptReportAgain", () => {
  it("asks again in the same conversation when the schema refuses the report", async () => {
    const error = invalidReport();
    const fake = harness((name) => {
      if (name === "plan") throw error;
      return GOOD;
    });
    const agent = fakeAgent();
    const asks: ReportAsks = { asked: 0 };
    await expect(
      promptReportAgain(fake.step, agent, RUN_ID, "plan", OPTIONS, asks),
    ).resolves.toEqual(GOOD);
    // The base turn, then one ask of its own, through `promptTurn()`.
    expect(turnNames(fake)).toEqual(["plan", "plan-ask-1"]);
    expect(fake.ran).toEqual(["plan-turn-start", "plan-invalid", "plan-ask-1-turn-start"]);
    expect(asks.asked).toBe(1);
    // The base turn keeps the caller's limit and prompt.
    expect(fake.prompts[0]?.options).toMatchObject({
      prompt: "write the report",
      output: reportSchema,
      timeout: "60 minutes",
      cancelOnTimeout: false,
    });
  });

  it("names a wrong enum's allowed values in the ask, and no value from the report", async () => {
    const fake = harness((name) => {
      if (name === "plan") throw invalidReport();
      return GOOD;
    });
    await promptReportAgain(fake.step, fakeAgent(), RUN_ID, "plan", OPTIONS, { asked: 0 });
    const ask = String(fake.prompts[1]?.options.prompt);
    // The schema's own words: the field and the values it allows.
    expect(ask).toContain("status: one of draft, done");
    // Never the report's: neither the refused value nor a value the schema took.
    expect(ask).not.toContain("later");
    expect(ask).not.toContain("it works");
    expect(ask).toContain("Send the whole report again");
    // The warning names the same fields the ask does.
    const entry = warnings.find((logged) => logged.event === "report-invalid");
    // The run page shows only entries that carry its run's id.
    expect(entry?.runId).toBe(RUN_ID);
    expect(entry?.step).toBe("plan");
    expect(entry?.fields).toBe("status: one of draft, done");
    expect(ask).toContain(String(entry?.fields));
  });

  it("asks with a 20-minute limit and the caller's schema, not the caller's limit", async () => {
    const fake = harness((name) => {
      if (name === "plan") throw invalidReport();
      return GOOD;
    });
    await promptReportAgain(fake.step, fakeAgent(), RUN_ID, "plan", OPTIONS, { asked: 0 });
    expect(fake.prompts[1]?.options).toMatchObject({
      output: reportSchema,
      timeout: "20 minutes",
      cancelOnTimeout: false,
    });
  });

  it("throws the last error once both asks are spent", async () => {
    const errors = [invalidReport("sub-1"), invalidReport("sub-2"), invalidReport("sub-3")];
    let turn = 0;
    const fake = harness(() => {
      throw errors[turn++];
    });
    await expect(
      promptReportAgain(fake.step, fakeAgent(), RUN_ID, "plan", OPTIONS, { asked: 0 }),
    ).rejects.toBe(errors[2]);
    expect(REPORT_ASKS).toBe(2);
    expect(turnNames(fake)).toEqual(["plan", "plan-ask-1", "plan-ask-2"]);
    expect(fake.ran).toEqual([
      "plan-turn-start",
      "plan-invalid",
      "plan-ask-1-turn-start",
      "plan-ask-1-invalid",
      "plan-ask-2-turn-start",
      "plan-ask-2-invalid",
    ]);
  });

  it("asks again when the turn sent no report", async () => {
    const error = noReport();
    const fake = harness((name) => {
      if (name === "plan") throw error;
      return GOOD;
    });
    const agent = fakeAgent({ "sub-1": { kind: "no-output" } });
    const asks: ReportAsks = { asked: 0 };
    await expect(
      promptReportAgain(fake.step, agent, RUN_ID, "plan", OPTIONS, asks),
    ).resolves.toEqual(GOOD);
    expect(turnNames(fake)).toEqual(["plan", "plan-ask-1"]);
    expect(fake.ran).toEqual(["plan-turn-start", "plan-ended", "plan-ask-1-turn-start"]);
    expect(agent.read).toEqual(["sub-1"]);
    expect(asks.asked).toBe(1);
    const ask = String(fake.prompts[1]?.options.prompt);
    expect(ask).toContain("You ended the turn without sending your report.");
    expect(ask).toContain("Finish what is left of the work");
  });

  it("throws the last error when three turns in a row send no report", async () => {
    const errors = [noReport("sub-1"), noReport("sub-2"), noReport("sub-3")];
    let turn = 0;
    const fake = harness(() => {
      throw errors[turn++];
    });
    const agent = fakeAgent({
      "sub-1": { kind: "no-output" },
      "sub-2": { kind: "no-output" },
      "sub-3": { kind: "no-output" },
    });
    await expect(
      promptReportAgain(fake.step, agent, RUN_ID, "plan", OPTIONS, { asked: 0 }),
    ).rejects.toBe(errors[2]);
    expect(turnNames(fake)).toEqual(["plan", "plan-ask-1", "plan-ask-2"]);
    expect(fake.ran).toEqual([
      "plan-turn-start",
      "plan-ended",
      "plan-ask-1-turn-start",
      "plan-ask-1-ended",
      "plan-ask-2-turn-start",
      "plan-ask-2-ended",
    ]);
  });

  it("logs the warning inside the invalid step and reads the record inside the ended step", async () => {
    const events: string[] = [];
    const invalid = invalidReport("sub-plan");
    const firstEnded = noReport("sub-plan-ask-1");
    const secondEnded = noReport("sub-plan-ask-2");
    const fake = harness((name) => {
      if (name === "plan") throw invalid;
      throw name === "plan-ask-1" ? firstEnded : secondEnded;
    }, events);
    const agent = fakeAgent(
      { "sub-plan-ask-1": { kind: "no-output" }, "sub-plan-ask-2": { kind: "no-output" } },
      events,
    );
    vi.mocked(console.warn).mockImplementation(() => events.push("warning"));
    await expect(
      promptReportAgain(fake.step, agent, RUN_ID, "plan", OPTIONS, { asked: 0 }),
    ).rejects.toBe(secondEnded);
    // The warning is one step's own work, so a replay logs it once and shows the same fields.
    expect(hasRun(events, ["step plan-invalid start", "warning", "step plan-invalid end"])).toBe(
      true,
    );
    // The record is read in the step named for the turn that ended, an ask's own name included.
    expect(
      hasRun(events, ["step plan-ask-1-ended start", "turnFailure", "step plan-ask-1-ended end"]),
    ).toBe(true);
    expect(
      hasRun(events, ["step plan-ask-2-ended start", "turnFailure", "step plan-ask-2-ended end"]),
    ).toBe(true);
    expect(agent.read).toEqual(["sub-plan-ask-1", "sub-plan-ask-2"]);
  });

  it("treats a record it cannot read as no report, and throws the turn's error", async () => {
    const error = noReport();
    const fake = harness(() => {
      throw error;
    });
    const agent = fakeAgent({ "sub-1": "unreadable" });
    const asks: ReportAsks = { asked: 0 };
    await expect(promptReportAgain(fake.step, agent, RUN_ID, "plan", OPTIONS, asks)).rejects.toBe(
      error,
    );
    expect(turnNames(fake)).toEqual(["plan"]);
    expect(fake.ran).toEqual(["plan-turn-start", "plan-ended"]);
    expect(agent.read).toEqual(["sub-1"]);
    expect(asks.asked).toBe(0);
  });

  it("throws a failure that is not one of the two endings untouched, with no step", async () => {
    const failures = [
      Object.assign(new Error("Timed out waiting for Think prompt"), {
        name: "ThinkPromptTimeoutError",
        submissionId: "sub-1",
      }),
      Object.assign(new Error("Think prompt was aborted"), {
        name: "ThinkPromptAbortedError",
        submissionId: "sub-1",
      }),
      Object.assign(new Error("Workers AI is unavailable"), {
        name: "CloudflareAIError",
        statusCode: 503,
      }),
    ];
    for (const error of failures) {
      const fake = harness(() => {
        throw error;
      });
      const agent = fakeAgent({ "sub-1": { kind: "no-output" } });
      const asks: ReportAsks = { asked: 0 };
      await expect(promptReportAgain(fake.step, agent, RUN_ID, "plan", OPTIONS, asks)).rejects.toBe(
        error,
      );
      expect(turnNames(fake)).toEqual(["plan"]);
      expect(fake.ran).toEqual(["plan-turn-start"]);
      expect(agent.read).toEqual([]);
      expect(asks.asked).toBe(0);
    }
  });

  it("lets the before-ask hook stop an ask, and the turn's error stands", async () => {
    const error = invalidReport();
    const fake = harness(() => {
      throw error;
    });
    const asks: ReportAsks = { asked: 0 };
    const hook = vi.fn(async () => true);
    await expect(
      promptReportAgain(fake.step, fakeAgent(), RUN_ID, "plan", OPTIONS, asks, hook),
    ).rejects.toBe(error);
    expect(hook).toHaveBeenCalledTimes(1);
    expect(turnNames(fake)).toEqual(["plan"]);
    expect(asks.asked).toBe(0);
  });

  it("asks when the hook lets it, and shares one phase's counter with its fix turn", async () => {
    const planError = invalidReport("sub-1");
    const fixError = invalidReport("sub-2");
    const fake = harness((name) => {
      if (name === "plan") throw planError;
      if (name === "fix-plan") throw fixError;
      return GOOD;
    });
    const asks: ReportAsks = { asked: 0 };
    const hook = vi.fn(async () => false);
    await promptReportAgain(fake.step, fakeAgent(), RUN_ID, "plan", OPTIONS, asks, hook);
    // The fix turn's first ask is the phase's second, and named for the turn the caller passed.
    await promptReportAgain(fake.step, fakeAgent(), RUN_ID, "fix-plan", OPTIONS, asks, hook);
    expect(turnNames(fake)).toEqual(["plan", "plan-ask-1", "fix-plan", "fix-plan-ask-2"]);
    expect(asks.asked).toBe(2);
    expect(hook).toHaveBeenCalledTimes(2);
  });

  it("spends the phase's asks across its turns, so a later turn has none", async () => {
    const first = invalidReport("sub-1");
    const second = invalidReport("sub-2");
    const fixError = invalidReport("sub-3");
    const fake = harness((name) => {
      if (name === "plan") throw first;
      if (name === "plan-ask-1") throw second;
      if (name === "plan-ask-2") return GOOD;
      throw fixError;
    });
    const asks: ReportAsks = { asked: 0 };
    await promptReportAgain(fake.step, fakeAgent(), RUN_ID, "plan", OPTIONS, asks);
    expect(asks.asked).toBe(2);
    // Both asks are spent, so the fix turn's own error stands.
    await expect(
      promptReportAgain(fake.step, fakeAgent(), RUN_ID, "fix-plan", OPTIONS, asks),
    ).rejects.toBe(fixError);
    expect(turnNames(fake)).toEqual(["plan", "plan-ask-1", "plan-ask-2", "fix-plan"]);
    expect(asks.asked).toBe(2);
  });
});
