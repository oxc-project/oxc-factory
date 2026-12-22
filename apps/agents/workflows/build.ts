import { defineWorkflowEntrypoint } from "void/workflows";
import { BuildWorkflow } from "../src/factory.ts";

/** The factory's `build` Workflow, bound as `WORKFLOW_BUILD`. */
export default defineWorkflowEntrypoint({ class: BuildWorkflow });
