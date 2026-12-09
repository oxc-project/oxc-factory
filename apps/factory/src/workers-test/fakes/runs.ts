/**
 * The driver the Workers-runtime tests share: the fakes' lifecycle, and starting a run of a real
 * Workflow and waiting for it.
 *
 * A test file calls `setupFakes()` once (before its tests), `reset()` before each test, and
 * `teardownFakes()` after the last. `startRun()` opens a Workflow instance through its real
 * binding, with sleeps and retry delays disabled, so a run that would wait minutes completes in
 * the test.
 */
import { introspectWorkflowInstance } from "cloudflare:test";
import type { WorkflowInstanceIntrospector } from "cloudflare:test";
import { fakeSandbox } from "./container.ts";
import { fakeGitHub } from "./github.ts";
import { fakeModel } from "./model.ts";
import { network } from "./network.ts";

/** The modifications `startRun()` applies to a run before it starts. */
export type RunModifier = Parameters<Parameters<WorkflowInstanceIntrospector["modify"]>[0]>[0];

/** A run of a Workflow, as the test drives it. */
export interface RunHandle {
  /** The instance's id, as the Workflow stores it. */
  id: string;
  /** The introspector, for what the helpers below do not cover. */
  instance: WorkflowInstanceIntrospector;
  /** Waits for the step `name` (the `index`th of that name, 1-based) and returns its result. */
  step(name: string, index?: number): Promise<unknown>;
  /** Waits for the run to reach `status`. */
  waitForStatus(
    status:
      | "queued"
      | "running"
      | "paused"
      | "errored"
      | "terminated"
      | "complete"
      | "waiting"
      | "waitingForPause",
  ): Promise<void>;
  /** The run's output, once it completed. */
  output<T = unknown>(): Promise<T>;
  /** The error the run ended with. */
  error(): Promise<{ name: string; message: string }>;
  /** Releases the introspector; a test may also call it through `using`. */
  dispose(): Promise<void>;
}

/** Starts the fakes: the network, the handlers, and the throwaway App key. */
export async function setupFakes(): Promise<void> {
  network.enable();
  network.use(...fakeGitHub().handlers(), ...fakeModel().handlers());
}

/** Forgets everything the fakes hold: the repository, the answers and the sandbox. */
export function reset(): void {
  fakeGitHub().reset();
  fakeModel().reset();
  fakeSandbox().reset();
}

/** Stops answering the network, after the last test of a file. */
export function teardownFakes(): void {
  network.disable();
}

/**
 * Starts a run of `workflow` with id `id` and `params`, after disabling its sleeps and retry
 * delays and applying `modify` (which scripts steps, events and results). Returns the handle the
 * test waits on.
 */
export async function startRun<Params>(
  workflow: Workflow<Params>,
  id: string,
  params: Params,
  modify?: (m: RunModifier) => Promise<void>,
): Promise<RunHandle> {
  const instance = await introspectWorkflowInstance(workflow, id);
  await instance.modify(async (m) => {
    await m.disableSleeps();
    await m.disableRetryDelays();
    if (modify) await modify(m);
  });
  await workflow.create({ id, params });
  return {
    id,
    instance,
    step: (name, index = 1) => instance.waitForStepResult({ name, index }),
    waitForStatus: (status) => instance.waitForStatus(status),
    output: async <T = unknown>() => (await instance.getOutput()) as T,
    error: () => instance.getError(),
    dispose: () => instance.dispose(),
  };
}
