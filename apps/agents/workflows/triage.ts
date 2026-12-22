import { defineWorkflowEntrypoint } from "void/workflows";
import { TriageWorkflow } from "../src/factory.ts";

/** The factory's `triage` Workflow, bound as `WORKFLOW_TRIAGE`. */
export default defineWorkflowEntrypoint({ class: TriageWorkflow });
