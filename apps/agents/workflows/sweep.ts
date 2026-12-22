import { defineWorkflowEntrypoint } from "void/workflows";
import { SweepWorkflow } from "../src/factory.ts";

/** The factory's `sweep` Workflow, bound as `WORKFLOW_SWEEP`. */
export default defineWorkflowEntrypoint({ class: SweepWorkflow });
