import { defineWorkflowEntrypoint } from "void/workflows";
import { PlanWorkflow } from "../src/factory.ts";
import { indexed } from "../src/runs.ts";

/** The factory's `plan` Workflow, bound as `WORKFLOW_PLAN`, its runs indexed for the website. */
export default defineWorkflowEntrypoint({ class: indexed("plan", PlanWorkflow) });
