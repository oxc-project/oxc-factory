import { defineWorkflowEntrypoint } from "void/workflows";
import { WeeklyWorkflow } from "../src/factory.ts";
import { indexed } from "../src/runs.ts";

/** The factory's `weekly` Workflow, bound as `WORKFLOW_WEEKLY`, its runs indexed for the website. */
export default defineWorkflowEntrypoint({ class: indexed("weekly", WeeklyWorkflow) });
