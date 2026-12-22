import { defineWorkflowEntrypoint } from "void/workflows";
import { WeeklyWorkflow } from "../src/factory.ts";

/** The factory's `weekly` Workflow, bound as `WORKFLOW_WEEKLY`. */
export default defineWorkflowEntrypoint({ class: WeeklyWorkflow });
