import { describe, expect, test } from "vite-plus/test";
import type { ThinkWorkflowStep } from "@cloudflare/think/workflows";
import { trackSteps } from "./track-steps.ts";

/**
 * A method of a JS RPC stub, as workerd makes it: callable, but reading any property of it
 * (`apply` and `bind` included) names a remote method, which the receiver does not implement.
 */
function rpcMethod(path: string, impl: (...args: unknown[]) => unknown): unknown {
  return new Proxy(function () {}, {
    apply: (_target, _this, args) => impl(...args),
    get: (_target, property) =>
      rpcMethod(`${path}.${String(property)}`, () => {
        throw new TypeError(
          `The RPC receiver does not implement the method "${String(property)}".`,
        );
      }),
  });
}

function stubStep(calls: unknown[][]): ThinkWorkflowStep {
  return {
    do: rpcMethod("do", async (...args: unknown[]) => {
      calls.push(["do", ...args]);
      const callback = args.at(-1) as () => Promise<unknown>;
      return callback();
    }),
    sleep: rpcMethod("sleep", async (...args: unknown[]) => {
      calls.push(["sleep", ...args]);
    }),
  } as unknown as ThinkWorkflowStep;
}

describe("trackSteps", () => {
  test("calls the methods of an RPC stub step", async () => {
    const calls: unknown[][] = [];
    const inFlight: (string | null)[] = [];
    const tracked = trackSteps(
      stubStep(calls),
      (name) => inFlight.push(name),
      () => {},
    );
    const config = { retries: { limit: 1, delay: "1 second" as const } };
    await expect(tracked.do("load-direction", config, async () => ({ ok: 1 }))).resolves.toEqual({
      ok: 1,
    });
    await tracked.sleep("wait", 1);
    expect(calls.map((call) => call.slice(0, 3))).toEqual([
      ["do", "load-direction", config],
      ["sleep", "wait", 1],
    ]);
    expect(inFlight).toEqual(["load-direction", null]);
  });

  test("reports the step in flight and its callback's own error", async () => {
    const thrown: [string, unknown][] = [];
    const inFlight: (string | null)[] = [];
    const tracked = trackSteps(
      stubStep([]),
      (name) => inFlight.push(name),
      (name, error) => thrown.push([name, error]),
    );
    const error = Object.assign(new Error("Not Found"), { status: 404 });
    await expect(
      tracked.do("load-direction", async () => {
        throw error;
      }),
    ).rejects.toBe(error);
    expect(inFlight).toEqual(["load-direction"]);
    expect(thrown).toEqual([
      ["load-direction", null],
      ["load-direction", error],
    ]);
  });
});
