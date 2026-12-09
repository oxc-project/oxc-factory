/**
 * The driver the Workers-runtime tests share: the fakes' lifecycle, and running a real Workflow.
 *
 * A test file calls `setupFakes()` once (before its tests), `reset()` before each test, and
 * `teardownFakes()` after the last.
 *
 * `startRun()` starts a run the way production does — through the Agent's `runWorkflow()`
 * (`src/run-queue.ts`), never through the Workflow binding's own `create()`: every factory
 * Workflow is an `AgentWorkflow`, which only runs with `__agentName`, `__agentBinding` and
 * `__workflowName` in its params, and which reports back to the Agent under that name. Going
 * through the Agent also tracks the run in its queue, as production does. `trackRun()` opens the
 * same introspection for a run that production code starts itself (a webhook, a queue's start).
 *
 * Both disable the run's sleeps and retry delays, so a run that would wait minutes completes in
 * the test, and both are given the instance's id, which production derives from the trigger.
 */
import { env } from "cloudflare:workers";
import { introspectWorkflow, introspectWorkflowInstance } from "cloudflare:test";
import type { WorkflowInstanceIntrospector, WorkflowIntrospector } from "cloudflare:test";
import { type Agent, getAgentByName } from "agents";
import { fakeSandbox } from "./container.ts";
import { fakeGitHub } from "./github.ts";
import { fakeModel } from "./model.ts";
import { network } from "./network.ts";

/** The modifications `startRun()` and `trackRun()` apply to a run before it starts. */
export type RunModifier = Parameters<Parameters<WorkflowInstanceIntrospector["modify"]>[0]>[0];

/** The statuses `RunHandle.waitForStatus()` takes, as the runtime names them. */
export type RunStatus = Parameters<WorkflowInstanceIntrospector["waitForStatus"]>[0];

/** A run of a Workflow, as the test drives it. */
export interface RunHandle {
  /** The instance's id, as the Workflow stores it. */
  id: string;
  /** The introspector, for what the helpers below do not cover. */
  instance: WorkflowInstanceIntrospector;
  /** Waits for the step `name` (the `index`th of that name, 1-based) and returns its result. */
  step(name: string, index?: number): Promise<unknown>;
  /** Waits for the run to reach `status`. */
  waitForStatus(status: RunStatus): Promise<void>;
  /** The run's output, once it completed. */
  output<T = unknown>(): Promise<T>;
  /** The error the run ended with. */
  error(): Promise<{ name: string; message: string }>;
  /** Stops the run, unless it already ended. */
  terminate(): Promise<void>;
  /** Releases the introspector: call it at the end of every test that opened a run. */
  dispose(): Promise<void>;
}

/** The Agent a run belongs to. */
export interface RunAgent {
  /** The Agent's Durable Object binding, e.g. "PLAN_AGENT". */
  binding: string;
  /** The Agent instance's name, e.g. `oxc-project/oxc-factory#7`. */
  name: string;
}

/** What `startRun()` starts: a run of `workflow` for `params`, as `agent` starts it. */
export interface RunOptions<Params> {
  /**
   * The Workflow binding's name, e.g. "PLAN_WORKFLOW": the Agent starts a run by binding name, and
   * the run reports back under it (`onWorkflowComplete(workflowName, ...)`, `src/run-queue.ts`).
   */
  workflow: string;
  /** The Agent that starts the run: production's queue, or a webhook's agent. */
  agent: RunAgent;
  /** The instance's id; production derives it from the trigger, so one trigger gets one run. */
  id: string;
  /** The trigger, which is also the Workflow's params. */
  params: Params;
  /** Scripts the run before it starts: steps, events and results. */
  modify?: (m: RunModifier) => Promise<void>;
}

/** Starts the fakes: the network, the handlers, and the throwaway App key. */
export async function setupFakes(): Promise<void> {
  network.enable();
  network.use(...fakeGitHub().handlers(), ...fakeModel().handlers());
  await fakeGitHub().installAppKey();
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
 * Starts a run of `options.workflow` through its Agent, with sleeps and retry delays disabled and
 * `options.modify` applied. Returns the handle the test waits on.
 */
export async function startRun<Params>(options: RunOptions<Params>): Promise<RunHandle> {
  const run = await trackRun<Params>(options.workflow, options.id, options.modify);
  try {
    const agent = await agentStub(options.agent);
    await agent.runWorkflow(options.workflow, options.params, { id: options.id });
  } catch (error) {
    // Nothing started, so nothing must keep the introspector (and its mocks) behind.
    await run.dispose();
    throw error;
  }
  return run;
}

/**
 * Opens the introspection of instance `id` of `workflow` before it starts, with sleeps and retry
 * delays disabled and `modify` applied: for a run that production code starts itself, such as a
 * webhook's or a queue's.
 */
export async function trackRun<Params>(
  workflow: string,
  id: string,
  modify?: (m: RunModifier) => Promise<void>,
): Promise<RunHandle> {
  const binding = workflowBinding<Params>(workflow);
  const instance = await introspectWorkflowInstance(binding, id);
  await instance.modify(async (m) => {
    await m.disableSleeps();
    await m.disableRetryDelays();
    if (modify) await modify(m);
  });
  return {
    id,
    instance,
    step: (name, index = 1) => instance.waitForStepResult({ name, index }),
    waitForStatus: (status) => instance.waitForStatus(status),
    output: async <T = unknown>() => (await instance.getOutput()) as T,
    error: () => instance.getError(),
    terminate: async () => {
      const created = await binding.get(id);
      const { status } = await created.status();
      if (status === "errored" || status === "terminated" || status === "complete") return;
      await created.terminate();
    },
    dispose: () => instance.dispose(),
  };
}

/**
 * Opens the introspection of every instance `workflow` creates from now on, with sleeps and retry
 * delays disabled and `modify` applied: for a run whose id the test cannot know first.
 */
export async function trackAll(
  workflow: string,
  modify?: (m: RunModifier) => Promise<void>,
): Promise<WorkflowIntrospector> {
  const introspector = await introspectWorkflow(workflowBinding(workflow));
  await introspector.modifyAll(async (m) => {
    await m.disableSleeps();
    await m.disableRetryDelays();
    if (modify) await modify(m);
  });
  return introspector;
}

/** The Workflow binding named `name`, which the Worker's env has under that name. */
function workflowBinding<Params>(name: string): Workflow<Params> {
  const binding = (env as unknown as Record<string, Workflow<Params> | undefined>)[name];
  if (binding === undefined) throw new Error(`The Worker has no Workflow binding named ${name}.`);
  return binding;
}

/** The Agent instance a run belongs to, initialised as production's `getAgentByName()` does. */
async function agentStub(agent: RunAgent): Promise<DurableObjectStub<Agent>> {
  const namespace = (env as unknown as Record<string, DurableObjectNamespace<Agent> | undefined>)[
    agent.binding
  ];
  if (namespace === undefined)
    throw new Error(`The Worker has no Agent binding named ${agent.binding}.`);
  return await getAgentByName(namespace, agent.name);
}
