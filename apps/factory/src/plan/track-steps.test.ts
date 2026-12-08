import { describe, expect, test } from "vite-plus/test";
import type { ThinkWorkflowStep } from "@cloudflare/think/workflows";
import { rejectedStep, trackSteps } from "./track-steps.ts";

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
    const failed: [string, unknown][] = [];
    const tracked = trackSteps(
      stubStep(calls),
      (name, error) => failed.push([name, error]),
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
    expect(failed).toEqual([]);
  });

  test("reports the step in flight and its callback's own error", async () => {
    const thrown: [string, unknown][] = [];
    const failed: [string, unknown][] = [];
    const tracked = trackSteps(
      stubStep([]),
      (name, error) => failed.push([name, error]),
      (name, error) => thrown.push([name, error]),
    );
    const error = Object.assign(new Error("Not Found"), { status: 404 });
    await expect(
      tracked.do("load-direction", async () => {
        throw error;
      }),
    ).rejects.toBe(error);
    expect(failed).toEqual([["load-direction", error]]);
    expect(thrown).toEqual([
      ["load-direction", null],
      ["load-direction", error],
    ]);
  });

  test("names no step for an error thrown after a caught step failure", async () => {
    const rejections = new Map<unknown, string>();
    const tracked = trackSteps(
      stubStep([]),
      (step, error) => rejections.set(error, step),
      () => {},
    );
    const caught = new Error("label failed");
    await tracked
      .do("planning-label-on", async () => {
        throw caught;
      })
      .catch(() => {});
    const later = new Error("between steps");
    expect(rejectedStep(rejections, later)).toBe(null);
    expect(rejectedStep(rejections, caught)).toBe("planning-label-on");
    // A step that fails after it, such as a clean-up, leaves the caught error's step named.
    await tracked
      .do("remove-approved-label", async () => {
        throw new Error("clean-up failed");
      })
      .catch(() => {});
    expect(rejectedStep(rejections, caught)).toBe("planning-label-on");
  });
});
