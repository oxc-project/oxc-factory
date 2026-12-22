import { defineWorkflowEntrypoint } from "void/workflows";
import { SweepWorkflow } from "../src/factory.ts";
import { indexed } from "../src/runs.ts";

/** The factory's `sweep` Workflow, bound as `WORKFLOW_SWEEP`, its runs indexed for the website. */
export default defineWorkflowEntrypoint({ class: indexed("sweep", SweepWorkflow) });
