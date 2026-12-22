import { defineWorkflowEntrypoint } from "void/workflows";
import { TriageWorkflow } from "../src/factory.ts";
import { indexed } from "../src/runs.ts";

/** The factory's `triage` Workflow, bound as `WORKFLOW_TRIAGE`, its runs indexed for the website. */
export default defineWorkflowEntrypoint({ class: indexed("triage", TriageWorkflow) });
