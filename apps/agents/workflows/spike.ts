import { AgentWorkflow } from "agents/workflows";
import type { AgentWorkflowEvent, AgentWorkflowStep } from "agents/workflows";
import { defineWorkflowEntrypoint } from "void/workflows";

/** The spike's Workflow: one durable step that calls its agent back over RPC. */
class SpikeWorkflow extends AgentWorkflow<never, { at: number }> {
  async run(event: AgentWorkflowEvent<{ at: number }>, step: AgentWorkflowStep) {
    const at = event.payload.at;
    return await step.do("pong", async () => {
      // oxlint-disable-next-line typescript/no-explicit-any -- the spike's agent type is not exported
      return await (this.agent as any).pong(at);
    });
  }
}

export default defineWorkflowEntrypoint({ class: SpikeWorkflow });
