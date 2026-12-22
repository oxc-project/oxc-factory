import { defineWorkflowEntrypoint } from "void/workflows";
import { CaptainWorkflow } from "../src/factory.ts";

/** The factory's `captain` Workflow, bound as `WORKFLOW_CAPTAIN`. */
export default defineWorkflowEntrypoint({ class: CaptainWorkflow });
