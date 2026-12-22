import { env as workerEnv } from "cloudflare:workers";
import {
  type LiveStatus,
  type RunIndex,
  type RunLog,
  type WorkflowName,
  workflowBinding,
} from "../../../src/runs.ts";

interface Bindings {
  RUN_INDEX: DurableObjectNamespace<RunIndex>;
  RUN_LOG: DurableObjectNamespace<RunLog>;
  [binding: string]: unknown;
}

export function bindings(): Bindings {
  return workerEnv as unknown as Bindings;
}

/** A run's status from its Workflow binding, or null when the platform has none for it. */
export async function liveStatus(workflow: WorkflowName, id: string): Promise<LiveStatus | null> {
  const binding = bindings()[workflowBinding(workflow)] as Workflow | undefined;
  try {
    const instance = await binding?.get(id);
    return ((await instance?.status()) as LiveStatus | undefined) ?? null;
  } catch {
    return null;
  }
}
