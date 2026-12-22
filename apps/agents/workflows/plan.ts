import { defineWorkflowEntrypoint } from "void/workflows";
import { PlanWorkflow } from "../src/factory.ts";

/** The factory's `plan` Workflow, bound as `WORKFLOW_PLAN`. */
export default defineWorkflowEntrypoint({ class: PlanWorkflow });
