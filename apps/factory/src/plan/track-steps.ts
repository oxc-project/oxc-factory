import type { ThinkWorkflowStep } from "@cloudflare/think/workflows";

/**
 * `step`, reporting the step in flight (`do`, `prompt`) to `inFlight`: its name when it starts,
 * null once it settles successfully, so a failed run can say where it failed, and an error
 * thrown between steps names none. Steps start in the same order on every replay, so the name
 * recorded when the run throws is the same on every replay too.
 *
 * It also reports to `threw` what the newest attempt of a `do` callback did: null when the
 * attempt starts, then its error if it throws (an older attempt still running after a timeout
 * reports nothing). It sees only callbacks that run in this invocation, so a replay that gets a
 * step's failure from the cache sees none: the run persists what it reads from it in a step.
 *
 * The Workflows `step` is a JS RPC stub: reading any property of one of its methods, `apply`
 * and `bind` included, names a remote method instead, so it calls each method as
 * `target[property](...)` and never through `Function.prototype`.
 */
export function trackSteps(
  step: ThinkWorkflowStep,
  inFlight: (name: string | null) => void,
  threw: (name: string, error: unknown) => void,
  attempt: { latest: number } = { latest: 0 },
): ThinkWorkflowStep {
  return new Proxy(step, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      const call = (...args: unknown[]): unknown =>
        (target as unknown as Record<PropertyKey, (...args: unknown[]) => unknown>)[property](
          ...args,
        );
      if (property === "do" || property === "prompt") {
        return async (name: string, ...rest: unknown[]) => {
          inFlight(name);
          // A `do` callback's own error, as its code threw it: the error the step rethrows
          // once its retries are spent may have lost fields such as a GitHub error's status.
          const last = rest.at(-1);
          if (property === "do" && typeof last === "function") {
            const callback = last as (...args: unknown[]) => Promise<unknown>;
            rest[rest.length - 1] = async (...args: unknown[]) => {
              const id = ++attempt.latest;
              threw(name, null);
              try {
                return await callback(...args);
              } catch (error) {
                if (id === attempt.latest) threw(name, error);
                throw error;
              }
            };
          }
          const result = await call(name, ...rest);
          inFlight(null);
          return result;
        };
      }
      return call;
    },
  });
}
